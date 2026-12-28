import { runAthena, type AthenaExecuteOptions } from './athena-executor.js';
import { athenaBindings, athenaType } from './athena-sql.js';
import { ConnectorError, validateConnectorConfig } from './connectors.js';
import { boundedPrepSql, ExecutionCancelledError, type ExecutionControl, type PrepReadLimits, type PrepSink } from './prep-stream.js';
import { planSourceRead, type SourceRead } from './source-read.js';
import { normalizePrepScalar } from './prep-executor.js';
import { validDateTime } from './parameters.js';
import { fail } from './validation.js';

export type AthenaSourceConnection = Pick<AthenaExecuteOptions, 'config' | 'environment' | 'clientFactory'>;
interface Target { schema: string; table: string; columns: readonly { name: string }[] }
export const athenaRouting = {
  region: /^[a-z]{2}(?:-[a-z]+)+-\d+$/,
  workGroup: /^[a-zA-Z0-9._-]{1,128}$/,
  outputLocation: /^s3:\/\/(?![0-9.]+(?:\/|$))(?![^/]*(?:\.\.|\.-|-\.))[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](?:\/[^\x00-\x20\x7f?#]{0,1024})?$/,
  catalog: /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,255}$/,
};

// https://docs.aws.amazon.com/athena/latest/ug/reserved-words.html
// Athena federated SELECTs cannot use delimited identifiers. Reject syntax and
// reserved expressions (e.g. CURRENT_USER) before removing any identifier quotes.
const reserved = new Set((
  'alter and as between by case cast constraint create cross cube current_catalog current_date current_path current_schema ' +
  'current_time current_timestamp current_user deallocate delete describe distinct drop else end escape except execute exists ' +
  'extract false first for from full group grouping having in inner insert intersect into is join json_array json_exists ' +
  'json_object json_query json_table json_value last left like listagg localtime localtimestamp natural normalize not null of ' +
  'on or order outer prepare recursive right rollup select skip table then trim true uescape union unnest using values when where with'
).split(' '));
function bare(name: string): string {
  if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name) || reserved.has(name.toLowerCase())) {
    fail('UNSUPPORTED_FEATURE', '$.athena.identifier', 'Federated reads require simple non-reserved identifiers');
  }
  return name;
}
function settings(raw: unknown, environment: AthenaSourceConnection['environment'] = process.env, target?: Target) {
  const config = validateConnectorConfig('athena', raw);
  const values: Record<string, string> = Object.create(null);
  function value(key: string, pattern: RegExp): string {
    const name = config[key]!, v = environment[name];
    if (typeof v !== 'string' || !pattern.test(v)) {
      throw new ConnectorError('CONNECTOR_NOT_CONFIGURED', `$.config.${key}`, 'Missing or invalid Athena setting');
    }
    values[name] = v;
    return v;
  }
  value('regionEnv', athenaRouting.region);
  value('workGroupEnv', athenaRouting.workGroup);
  value('outputLocationEnv', athenaRouting.outputLocation);
  const database = value('databaseEnv', /^[a-zA-Z0-9_-]{1,255}$/);
  if (target && target.schema !== database) throw new ConnectorError('INVALID_CONNECTOR_CONFIG', '$.config.databaseEnv', 'Source must match the configured Athena database');
  if (target) {
    const validName = (name: string) => typeof name === 'string' && name.trim() && Buffer.byteLength(name) <= 255 && !/[\x00-\x1f\x7f]/.test(name);
    if (!validName(target.table)) fail('INVALID_INPUT', '$.source.table', 'Invalid Athena table name');
    if (target.columns.some(column => !validName(column.name))) fail('INVALID_INPUT', '$.source.columns', 'Invalid Athena column name');
  }
  const federated = !!config.catalogEnv && value('catalogEnv', athenaRouting.catalog).toLowerCase() !== 'awsdatacatalog';
  if (federated) {
    bare(database);
    if (target) { bare(target.table); for (const column of target.columns) bare(column.name); }
  }
  return { config, environment: values, federated };
}

/** Grant validation is offline. Neither credentials nor an SDK client are needed. */
export function validateAthenaConnection(config: unknown, environment?: AthenaSourceConnection['environment'], target?: Target): void {
  settings(config, environment, target);
}

export async function streamSourceAthena(read: SourceRead, connection: AthenaSourceConnection, limits: PrepReadLimits, sink: PrepSink, control?: ExecutionControl): Promise<void> {
  if (read.source.connectorId !== 'athena' || !read.source.schema) fail('INVALID_INPUT', '$.source', 'Expected an Athena source');
  if (![limits.maxRows, limits.cellChars].every(n => Number.isSafeInteger(n) && n > 0)) fail('INVALID_INPUT', '$.limits', 'Invalid source limits');
  const maxRows = Math.min(100_000, limits.maxRows);
  const rowLimit = maxRows + (limits.allowProbeRow && limits.maxRows === maxRows ? 1 : 0);
  const plan = planSourceRead(read, { ...limits, maxRows }, 'athena');
  const { config, environment, federated } = settings(connection.config, connection.environment, { ...read.source, schema: read.source.schema });
  const query = athenaBindings(boundedPrepSql(plan, limits, 'athena'), plan.parameters);
  if (federated) {
    // Match whole SQL tokens. Preserve literals and validate every identifier,
    // including the guard and projection aliases generated by boundedPrepSql.
    query.sql = query.sql.replace(/'(?:''|[^'])*'|"((?:""|[^"])*)"/g, (token, name: string | undefined) => name === undefined ? token : bare(name));
  }
  const check = () => { if (control?.signal?.aborted) throw new ExecutionCancelledError(); control?.check?.(); };
  check();
  sink.start(plan.columns);
  let rows = 0, consumerError: unknown;
  try {
    await runAthena({ ...query, tableSchema: read.source.schema }, {
      config, environment, clientFactory: connection.clientFactory, maxRows,
      timeoutMs: Math.min(control?.executionMs ?? 10_000, 10_000), signal: control?.signal,
    }, {
      source: {
        pageSize: Math.max(1, Math.min(1000, Math.floor((8 * 1024 * 1024) / (4 * limits.cellChars + 32 * plan.columns.length)))),
        columns(metadata) {
          const guard = metadata.at(-1)!;
          if (metadata.length !== plan.columns.length + 1 || guard.Name !== 'oversized' || athenaType(guard.Type!) !== 'BOOLEAN' ||
              plan.columns.some((column, i) => metadata[i]!.Name !== 'v' + i || athenaType(metadata[i]!.Type!) !== (column.type === 'DATETIME' ? 'STRING' : column.type))) {
            fail('EXECUTION_ERROR', '$.athena.result', 'Unexpected Athena source schema');
          }
        },
      },
      row(raw) {
        try {
          check();
          const guard = raw.at(-1);
          if (++rows > rowLimit || guard === 1) sink.oversized();
          if (guard !== 0) fail('EXECUTION_ERROR', '$.athena.result', 'Invalid Athena row guard');
          const values = plan.columns.map((column, i) => {
            const value = raw[i]!;
            if (column.type === 'DATETIME' && value !== null) {
              if (typeof value !== 'string' || !value.includes('T') || !validDateTime(value)) fail('EXECUTION_ERROR', '$.athena.result', 'Invalid Athena timestamp');
              return new Date(value).toISOString();
            }
            return normalizePrepScalar(column.type === 'BOOLEAN' && value !== null ? value === 1 : value, column);
          });
          if (values.reduce<number>((n, value) => n + String(value ?? '').length, 0) > limits.cellChars) sink.oversized();
          sink.row(values);
        } catch (error) { consumerError = error; throw error; }
      },
      finish() {},
    });
  } catch (error) {
    // A sink may raise its own tenant budget error. Preserve only this trusted
    // error object, never the underlying SDK exception.
    throw consumerError ?? error;
  }
  check();
}
