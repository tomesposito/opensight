import { setTimeout as sleep } from 'node:timers/promises';
import { PrepError, prepFail, type PrepColumn } from '@opensight/bundle-parser/prep';
import { ConnectorError, validateConnectorConfig } from './connectors.js';
import { catalogLimit, personalFields, type CatalogPhase, type CatalogResult } from './cloud-catalog.js';
import { ExecutionCancelledError, type ExecutionControl, type PrepReadLimits, type PrepSink } from './prep-stream.js';
import { snowflakeDiscoveryColumns, snowflakeDiscoveryStatement, snowflakeParameters, snowflakeScalar, snowflakeSourcePlan,
  snowflakeTypes, validateSnowflakeTarget, type SnowflakeTarget } from './snowflake-sql.js';
import type { SourceRead } from './source-read.js';
import { fail } from './validation.js';

export interface SnowflakeSourceConnection {
  config: unknown;
  environment?: Readonly<Record<string, string | undefined>>;
  tokenType?: 'OAUTH' | 'PROGRAMMATIC_ACCESS_TOKEN';
  /** Server-only injection for testing the HTTP boundary without a warehouse. */
  request?: typeof fetch;
}
export type SnowflakeDiscoveryErrorCode = 'SNOWFLAKE_SETTINGS_INVALID' | 'SNOWFLAKE_AUTH_FAILED' | 'SNOWFLAKE_STATEMENT_FAILED'
  | 'SNOWFLAKE_CONNECTION_FAILED' | 'SNOWFLAKE_UNSUPPORTED_COLUMNS';
export class SnowflakeDiscoveryError extends Error {
  constructor(readonly code: SnowflakeDiscoveryErrorCode) { super(code); this.name = 'SnowflakeDiscoveryError'; }
}
function settings(raw: unknown, environment: SnowflakeSourceConnection['environment'] = process.env, omitDatabase = false) {
  const config = validateConnectorConfig('snowflake', raw);
  const value = (key: string, rule: RegExp, max = 255): string => {
    const v = environment[config[key]!];
    if (!v || typeof v !== 'string' || v.length > max || /[\x00-\x1f\x7f]/.test(v) || !rule.test(v))
      throw new ConnectorError('CONNECTOR_NOT_CONFIGURED', '$.config.' + key, 'Required server environment value is missing or invalid');
    return v;
  };
  const account = value('accountEnv', /^[a-z0-9]+-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i, 63);
  const identifier = /^[A-Za-z_][A-Za-z0-9_$]*$/;
  return {
    url: 'https://' + account.toLowerCase() + '.snowflakecomputing.com/api/v2/statements',
    token: value('tokenEnv', /^[A-Za-z0-9._~+/-]+=*$/, 8192),
    database: omitDatabase ? undefined : value('databaseEnv', identifier), warehouse: value('warehouseEnv', identifier), role: value('roleEnv', identifier),
  };
}
/** No I/O, no secret-bearing return object. This does not authenticate the operator. */
export function validateSnowflakeConnection(config: unknown, environment?: SnowflakeSourceConnection['environment'], target?: SnowflakeTarget): void {
  settings(config, environment);
  if (target) validateSnowflakeTarget(target);
}
const failed = (): never => prepFail('PREP_EXECUTION_FAILED', '$.source', 'Snowflake request failed or returned invalid results');
function object(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return failed();
  return raw as Record<string, unknown>;
}
function count(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) return failed();
  return raw;
}
const handlePattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
type SnowflakeStatement = { schema: string } & (
  | { kind: 'discover'; statement: string }
  | ({ kind: 'read'; sink: PrepSink; limits: PrepReadLimits } & ReturnType<typeof snowflakeSourcePlan>)
);
interface BrowseStatement { kind: 'catalog'; phase: CatalogPhase; statement: string; schema?: string }

/** Only object names and kinds leave the trusted provider boundary. Never forward SHOW rows. */
function catalogRows(phase: CatalogPhase, raw: unknown, rows: unknown[], database: string | undefined, schema: string | undefined,
  warehouse: string, role: string): CatalogResult {
  if (!Array.isArray(raw) || !raw.length || raw.length > 32 || rows.length > catalogLimit + 1) return failed();
  const columns = new Map<string, number>();
  raw.forEach((field, index) => {
    if (typeof field?.name !== 'string' || typeof field.type !== 'string' || columns.has(field.name.toLowerCase())) return failed();
    columns.set(field.name.toLowerCase(), index);
  });
  const index = (key: string) => {
    const position = columns.get(key);
    if (position === undefined || raw[position].type.toLowerCase() !== 'text') return failed();
    return position;
  };
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== raw.length || row.some(v => v !== null && typeof v !== 'string')) return failed();
  }
  if (phase === 'test') {
    const row = rows[0];
    if (rows.length !== 1 || !Array.isArray(row) || row[index('role_name')] !== role || row[index('warehouse_name')] !== warehouse)
      throw new SnowflakeDiscoveryError('SNOWFLAKE_STATEMENT_FAILED');
    return { items: [], truncated: false };
  }
  const nameAt = index('name'), databaseAt = database ? index('database_name') : -1;
  const schemaAt = schema ? index('schema_name') : -1, kindAt = schema ? index('kind') : -1;
  const items: CatalogResult['items'] = [], seen = new Set<string>();
  for (const row of rows) {
    if (!Array.isArray(row) || database && row[databaseAt] !== database || schema && row[schemaAt] !== schema) return failed();
    const name = row[nameAt];
    if (typeof name !== 'string' || !name || seen.has(name)) return failed();
    seen.add(name);
    // Quoted or mixed-case names cannot be selected by a personal source.
    if (!/^[A-Z_][A-Z0-9_$]{0,254}$/.test(name)) continue;
    if (phase !== 'tables') items.push({ name });
    else if (row[kindAt] === 'TABLE' || row[kindAt] === 'VIEW') items.push({ name, kind: row[kindAt] === 'VIEW' ? 'view' : 'table' });
    else return failed();
  }
  return { items: items.slice(0, catalogLimit), truncated: rows.length > catalogLimit || items.length !== rows.length };
}

export async function browsePersonalSnowflake(input: unknown, phase: CatalogPhase, control: ExecutionControl = {},
  request?: typeof fetch): Promise<CatalogResult> {
  const invalid = (): never => { throw new SnowflakeDiscoveryError('SNOWFLAKE_SETTINGS_INVALID'); };
  const path = phase === 'schemas' ? ['database'] : phase === 'tables' ? ['database', 'schema'] : [];
  const fields = personalFields(input, ['account', 'warehouse', 'role', 'tokenType', 'token', ...path], invalid);
  const name = (value: string | undefined) => value && /^[A-Za-z_][A-Za-z0-9_$]{0,254}$/.test(value) ? value.toUpperCase() : invalid();
  const database = fields.database && name(fields.database), schema = fields.schema && name(fields.schema);
  const { tokenType } = fields;
  if (tokenType !== 'OAUTH' && tokenType !== 'PROGRAMMATIC_ACCESS_TOKEN') return invalid();
  const connection = {
    config: { accountEnv: 'ACCOUNT', databaseEnv: 'DATABASE', warehouseEnv: 'WAREHOUSE', roleEnv: 'ROLE', tokenEnv: 'TOKEN' },
    environment: { ACCOUNT: fields.account, WAREHOUSE: name(fields.warehouse), ROLE: name(fields.role), TOKEN: fields.token, DATABASE: database },
    tokenType, request,
  } satisfies SnowflakeSourceConnection;
  let statement: string;
  switch (phase) {
    case 'test': statement = 'SELECT CURRENT_ROLE() AS ROLE_NAME, CURRENT_WAREHOUSE() AS WAREHOUSE_NAME'; break;
    case 'databases': statement = 'SHOW TERSE DATABASES LIMIT ' + (catalogLimit + 1); break;
    case 'schemas': statement = 'SHOW TERSE SCHEMAS IN DATABASE "' + database + '" LIMIT ' + (catalogLimit + 1); break;
    case 'tables': statement = 'SHOW TERSE OBJECTS IN SCHEMA "' + database + '"."' + schema + '" LIMIT ' + (catalogLimit + 1); break;
    default: return invalid();
  }
  try { return await executeSnowflake({ kind: 'catalog', phase, statement, schema }, connection, control); }
  catch (error) { if (error instanceof ConnectorError) return invalid(); throw error; }
}

/** The caller must authorize a potentially billable probe and supply only this owner's settings. */
export async function discoverSnowflakeColumns(connection: SnowflakeSourceConnection,
  target: Pick<SnowflakeTarget, 'schema' | 'table'>, control: ExecutionControl = {}): Promise<PrepColumn[]> {
  if (!connection.environment) throw new ConnectorError('CONNECTOR_NOT_CONFIGURED', '$.config', 'Expected personal connection settings');
  const statement = snowflakeDiscoveryStatement(target);
  return executeSnowflake({ kind: 'discover', schema: target.schema, statement }, connection, control);
}

export async function streamSourceSnowflake(read: SourceRead, connection: SnowflakeSourceConnection, limits: PrepReadLimits,
  sink: PrepSink, control: ExecutionControl = {}): Promise<void> {
  const plan = snowflakeSourcePlan(read, limits);
  await executeSnowflake({ kind: 'read', schema: read.source.schema!, ...plan, limits, sink }, connection, control);
}

/** A single read-only submission. All subsequent requests are pinned to its origin and handle. */
function executeSnowflake(plan: SnowflakeStatement, connection: SnowflakeSourceConnection, control: ExecutionControl): Promise<PrepColumn[]>;
function executeSnowflake(plan: BrowseStatement, connection: SnowflakeSourceConnection, control: ExecutionControl): Promise<CatalogResult>;
async function executeSnowflake(plan: SnowflakeStatement | BrowseStatement, connection: SnowflakeSourceConnection, control: ExecutionControl) {
  const omitDatabase = plan.kind === 'catalog' && (plan.phase === 'test' || plan.phase === 'databases');
  const { url, token, database, warehouse, role } = settings(connection.config, connection.environment, omitDatabase);
  const { tokenType = 'OAUTH' } = connection;
  if (tokenType !== 'OAUTH' && tokenType !== 'PROGRAMMATIC_ACCESS_TOKEN')
    throw new ConnectorError('INVALID_CONNECTOR_CONFIG', '$.tokenType', 'Unsupported Snowflake token type');
  const { schema, statement } = plan;
  const bindings = plan.kind === 'read' ? plan.bindings : {};
  const maxBytes = plan.kind === 'read' ? 64 * 1024 * 1024 : 1024 * 1024;
  const request = connection.request ?? fetch;
  const duration = Math.min(10_000, control.executionMs ?? 10_000);
  if (!Number.isSafeInteger(duration) || duration < 1) fail('INVALID_INPUT', '$.executionMs', 'Invalid Snowflake execution deadline');
  const body = JSON.stringify({ statement, database, warehouse, role, schema,
    timeout: Math.ceil(duration / 1_000), parameters: snowflakeParameters, ...(Object.keys(bindings).length ? { bindings } : {}) });
  if (Buffer.byteLength(body) > 1024 * 1024) fail('INVALID_INPUT', '$.source', 'Snowflake statement exceeds the submission limit');
  const headers = { Authorization: 'Bearer ' + token, 'X-Snowflake-Authorization-Token-Type': tokenType,
    'User-Agent': 'OpenSight/1.0', 'Content-Type': 'application/json', Accept: 'application/json' };
  const controller = new AbortController(), deadline = performance.now() + duration;
  const cancel = () => controller.abort();
  const check = () => {
    if (controller.signal.aborted || control.signal?.aborted || performance.now() >= deadline) throw new ExecutionCancelledError();
    control.check?.();
  };
  check();
  if (plan.kind === 'read') plan.sink.start(plan.columns);
  let handle: string | undefined, running = false, bytes = 0;
  const exchange = async (path: string, submit = false, partition = false) => {
    check();
    try {
      const response = await request(url + path, { method: submit ? 'POST' : 'GET', headers, signal: controller.signal,
        redirect: 'error', ...(submit ? { body } : {}) });
      if (response.redirected) return failed();
      if (plan.kind !== 'read') {
        if (response.status === 401 || response.status === 403) throw new SnowflakeDiscoveryError('SNOWFLAKE_AUTH_FAILED');
        if (response.status === 422) throw new SnowflakeDiscoveryError('SNOWFLAKE_STATEMENT_FAILED');
        if (response.status === 408) throw new ExecutionCancelledError();
      }
      const pending = !partition && (response.status === 202 || !submit && response.status === 429);
      if (!response.body || (!pending && response.status !== 200)
        || Number(response.headers.get('content-length')) > maxBytes - bytes) return failed();
      // Count decoded bytes, including transparently decompressed follow-up partitions.
      const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
      let text = '';
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (controller.signal.aborted || bytes > maxBytes) return failed();
        text += decoder.decode(chunk.value, { stream: true });
      }
      const data: unknown = JSON.parse(text + decoder.decode());
      return { status: response.status, data };
    } catch (error) {
      if (controller.signal.aborted) throw new ExecutionCancelledError();
      if (error instanceof SnowflakeDiscoveryError || error instanceof ExecutionCancelledError) throw error;
      return failed(); // Never expose provider messages, account URLs, SQL, headers or response text.
    }
  };
  const run = async () => {
    let response = await exchange('?async=true', true);
    let result: Record<string, unknown>;
    for (let interval = 100; ; interval = Math.min(1000, interval * 2)) {
      result = object(response.data);
      const id = result.statementHandle;
      if (typeof id !== 'string' || !handlePattern.test(id) || handle && handle !== id || result.statementHandles !== undefined) return failed();
      handle = id;
      running = response.status !== 200;
      check();
      if (!running) break;
      // Ignore provider-supplied statementStatusUrl and Link headers, including absolute URLs.
      await sleep(interval, undefined, { signal: controller.signal });
      response = await exchange('/' + handle);
    }
    if (result.sqlState !== '00000' || result.code !== '090001') return failed();
    const metadata = object(result.resultSetMetaData);
    if (metadata.format !== 'jsonv2') return failed();
    const parts = metadata.partitionInfo;
    if (!Array.isArray(parts) || !parts.length || parts.length > 1000) return failed();
    let declaredBytes = 0;
    const counts = parts.map(part => {
      const meta = object(part);
      if (meta.uncompressedSize !== undefined) declaredBytes += count(meta.uncompressedSize);
      return count(meta.rowCount);
    });
    const total = count(metadata.numRows);
    if (declaredBytes > maxBytes || counts.reduce((sum, n) => sum + n, 0) !== total) return failed();
    if (plan.kind !== 'read') {
      if (parts.length !== 1 || !Array.isArray(result.data) || result.data.length !== total) return failed();
      if (plan.kind === 'catalog') {
        const listing = catalogRows(plan.phase, metadata.rowType, result.data, database, schema, warehouse, role);
        check();
        return listing;
      }
      if (total !== 0) return failed();
      let columns: PrepColumn[];
      try { columns = snowflakeDiscoveryColumns(metadata.rowType); }
      catch { throw new SnowflakeDiscoveryError('SNOWFLAKE_UNSUPPORTED_COLUMNS'); }
      check();
      return columns;
    }
    const { columns, maxRows, limits, sink } = plan;
    const types = snowflakeTypes(metadata.rowType, columns);
    if (total > maxRows + (limits.allowProbeRow && limits.maxRows === maxRows ? 1 : 0)) sink.oversized();
    for (const [index, expected] of counts.entries()) {
      const partition = index ? (await exchange('/' + handle + '?partition=' + index, false, true)).data : result.data;
      let rows = partition;
      if (index && !Array.isArray(partition)) {
        const page = object(partition);
        if (page.statementHandle !== undefined && page.statementHandle !== handle || page.resultSetMetaData !== undefined ||
          page.statementHandles !== undefined || page.sqlState !== undefined && page.sqlState !== '00000' ||
          page.code !== undefined && page.code !== '090001') return failed();
        rows = page.data;
      }
      if (!Array.isArray(rows) || rows.length !== expected) return failed();
      for (const row of rows) {
        check();
        if (!Array.isArray(row) || row.length !== columns.length + 1) return failed();
        if (row[columns.length] === 'true') sink.oversized();
        if (row[columns.length] !== 'false') return failed();
        const values = columns.map((column, i) => snowflakeScalar(row[i], column, types[i]!));
        if (values.reduce<number>((sum, v) => sum + String(v ?? '').length, 0) > limits.cellChars) sink.oversized();
        sink.row(values);
      }
    }
    check();
    return columns;
  };
  const stopped = new Promise<never>((_, reject) => controller.signal.addEventListener('abort',
    () => reject(new ExecutionCancelledError()), { once: true }));
  control.signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, duration);
  try {
    return await Promise.race([stopped, run()]);
  } catch (error) {
    if (controller.signal.aborted || control.signal?.aborted) throw new ExecutionCancelledError();
    if (plan.kind !== 'read' && error instanceof PrepError) throw new SnowflakeDiscoveryError('SNOWFLAKE_CONNECTION_FAILED');
    throw error;
  } finally {
    clearTimeout(timer);
    control.signal?.removeEventListener('abort', cancel);
    cancel();
    if (handle && running) {
      // Cancellation has a separate, bounded transport. Never retry the statement submission.
      const stop = new AbortController();
      let done: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          request(url + '/' + handle + '/cancel', { method: 'POST', headers, redirect: 'error', signal: stop.signal }),
          new Promise<void>(resolve => { done = setTimeout(resolve, 1000); }),
        ]);
      } catch { /* Best effort. The server-side statement timeout is the backstop. */ }
      finally { clearTimeout(done); stop.abort(); }
    }
  }
}
