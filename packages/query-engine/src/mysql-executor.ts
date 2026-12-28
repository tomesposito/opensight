import { executeAthena } from './athena-executor.js';
import { executeRedshift } from './redshift-executor.js';
import { createConnection, type Connection, type FieldPacket } from 'mysql2';
import type { Readable } from 'node:stream';
import { validateConnectorConfig, ConnectorError, connectorDefinition, type ConnectorConfig } from './connectors.js';
import { planVisual } from './planner.js';
import { executePostgres } from './postgres-executor.js';
import { evaluateSqlPlan } from './evaluate.js';
import { fail, QueryEngineError } from './validation.js';
import type { PlanRequest, QueryResult, ResultRow, ResultValue } from './types.js';
import { mysqlSessionSql, mysqlVariantSql, type MySqlVariant } from './mysql-session.js';
import { validMySqlHost } from './source-mysql.js';
import { boundResultCells, rejectCellOverflow, resultBudget, type ResultBudgetOptions } from './result-budget.js';

export interface MySqlExecuteOptions extends ResultBudgetOptions {
  config: unknown;
  connectorId?: MySqlVariant;
  /** Trusted server environment injection; defaults to process.env. Never accept from HTTP. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Tests/local loopback only; other addresses always require verified TLS. */
  allowInsecureLoopback?: boolean;
}
function resolveEnvironment(config: ConnectorConfig, environment: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(Object.entries(config).map(([key, name]) => {
    const value = environment[name];
    if (!value || value.includes('\0')) throw new ConnectorError('CONNECTOR_NOT_CONFIGURED', `$.config.${key}`, 'Environment value is missing or invalid');
    return [key, value];
  }));
}
function value(raw: unknown, numeric: boolean): ResultValue {
  if (raw === null || typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    if (!numeric) return raw;
    if (/^[+-]?\d+$/.test(raw)) {
      const n = BigInt(raw); if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < BigInt(Number.MIN_SAFE_INTEGER)) return raw;
    }
    const n = Number(raw); if (Number.isFinite(n)) return n;
  }
  return fail('EXECUTION_ERROR', '$.mysql.result', 'Unsupported or nonfinite MySQL result');
}
/** MySQL 8.0.22+: generated SELECT only, UTC, prepared parameters, verified TLS. */
export async function executeMySql(request: PlanRequest, options: MySqlExecuteOptions): Promise<QueryResult> {
  const variant = options.connectorId ?? 'mysql';
  const planned = planVisual(request, { dialect: 'mysql' }); // Security and SQL validation precede any socket.
  const config = validateConnectorConfig(variant, options?.config);
  const env = resolveEnvironment(config, options.environment ?? process.env);
  const port = Number(env.portEnv);
  if (!/^\d+$/.test(env.portEnv!) || !Number.isInteger(port) || port < 1 || port > 65535) throw new ConnectorError('INVALID_CONNECTOR_CONFIG', '$.config.portEnv', 'Expected port 1–65535');
  if (planned.tableSchema !== env.databaseEnv) throw new ConnectorError('INVALID_CONNECTOR_CONFIG', '$.config.databaseEnv', 'Planned database must match configured database');
  const insecure = options.allowInsecureLoopback === true;
  if (!validMySqlHost(env.hostEnv!, !insecure)) throw new ConnectorError('INVALID_CONNECTOR_CONFIG', '$.config.hostEnv', 'Remote MySQL and MariaDB require verified TLS and a DNS hostname');
  const intake = resultBudget(options, 'mysql');
  const plan = boundResultCells({ ...planned, sql: mysqlVariantSql(planned.sql, variant) }, options);
  let client: Connection | undefined;
  let stream: Readable | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    client = createConnection({ host: env.hostEnv, port, database: env.databaseEnv, user: env.userEnv, password: env.passwordEnv,
      ...(insecure ? {} : { ssl: { rejectUnauthorized: true, verifyIdentity: true, ...(env.caEnv ? { ca: env.caEnv } : {}) } }),
      connectTimeout: 3000, timezone: 'Z', dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, rowsAsArray: true,
      multipleStatements: false, enableKeepAlive: false,
    });
    let stopped = false;
    const failure = () => new QueryEngineError('EXECUTION_ERROR', '$.mysql', 'MySQL connection or query failed');
    const check = () => { if (stopped) throw failure(); };
    const interrupted = new Promise<never>((_resolve, reject) => {
      // Callback-free mysql2 commands can report fatal socket errors on the connection.
      client!.on('error', error => { stopped = true; reject(error); });
      // An executor-owned deadline also covers prepare/setup and is cleared on teardown;
      // mysql2's per-query timer can otherwise outlive destroy().
      timer = setTimeout(() => { stopped = true; reject(failure()); client!.destroy(); }, 10000);
    });
    const converted: ResultRow[] = [];
    await Promise.race([interrupted, (async () => {
      await client!.promise().connect(); check();
      await client!.promise().query({ sql: mysqlSessionSql(variant) }); check();
      await new Promise<void>((resolve, reject) => {
        const numericTypes = new Set([0, 1, 2, 3, 4, 5, 8, 9, 13, 246]);
        let fields: FieldPacket[] = [];
        // The callback-free prepared query exposes mysql2's .stream() API without
        // collecting _rows. Keep binary wire binding: text escaping is incompatible
        // with our NO_BACKSLASH_ESCAPES session, especially for quotes/backslashes.
        const query = client!.execute({ sql: plan.sql, values: [...plan.parameters] });
        stream = query.stream({ highWaterMark: 1 });
        const stop = (error: unknown) => {
          if (stopped) return;
          stopped = true; reject(error); client!.destroy(); stream!.destroy();
        };
        query.on('error', stop); // Remain subscribed after stream.destroy() removes its listener.
        stream.on('error', stop).on('fields', (metadata: FieldPacket[]) => { fields = metadata; }).on('data', (raw: unknown[]) => {
          if (stopped) return;
          try {
            // On post-processing plans the bounded SQL appends the cell-overflow
            // flag as the last field: consume it by position (a real column may
            // share its name), keep it out of the intake byte charge, and reject
            // on it before shared evaluation ever sees the row.
            const flag = plan.postProcess ? fields.length - 1 : -1;
            intake(flag >= 0 ? raw.filter((_, i) => i !== flag) : raw);
            if (flag >= 0) rejectCellOverflow(raw[flag], 'mysql');
            converted.push(Object.fromEntries(fields.flatMap((f, i): [string, ResultValue][] =>
              i === flag ? [] : [[f.name, value(raw[i], numericTypes.has(f.type ?? -1))]])));
          } catch (error) { stop(error); }
        }).on('end', resolve);
      });
      check();
    })()]);
    return { plan, rows: plan.postProcess ? evaluateSqlPlan(plan, converted) : converted, provenance: { source: 'live' } };
  } catch (error) {
    if (error instanceof QueryEngineError) throw error;
    throw new QueryEngineError('EXECUTION_ERROR', '$.mysql', 'MySQL connection or query failed');
  } finally { clearTimeout(timer); client?.destroy(); stream?.destroy(); }
}
/** Trusted server-side entry point; stub connectors never open connections. */
export async function executeConnector(id: string, config: unknown, request: PlanRequest, environment: Readonly<Record<string, string | undefined>> = process.env): Promise<QueryResult> {
  const c = connectorDefinition(id), validated = validateConnectorConfig(id, config);
  if (id === 'mysql' || id === 'mariadb') return executeMySql(request, { config: validated, environment, connectorId: id });
  if (id === 'athena') return executeAthena(request, { config: validated, environment });
  if (id === 'redshift-manual') return executeRedshift(request, { config: validated, environment });
  if (id === 'postgresql') return executePostgres(request, { connectionString: resolveEnvironment(validated, environment).connectionEnv! });
  if (id === 'snowflake' || c.implementation === 'discovery') throw new ConnectorError('CONNECTOR_NOT_IMPLEMENTED', '$.connector',
    id === 'snowflake' ? 'Use a governed Snowflake source read' : 'Discovery does not execute visual queries');
  throw new ConnectorError(c.implementation === 'hosted' ? 'CONNECTOR_NOT_CONFIGURED' : 'CONNECTOR_NOT_IMPLEMENTED', '$.connector', c.implementation === 'hosted' ? 'Needs hosted API / not configured' : 'Query connection is not yet implemented; file uploads use DuckDB staging');
}
