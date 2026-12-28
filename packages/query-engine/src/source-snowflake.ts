import { setTimeout as sleep } from 'node:timers/promises';
import { prepFail } from '@opensight/bundle-parser/prep';
import { ConnectorError, validateConnectorConfig } from './connectors.js';
import { ExecutionCancelledError, type ExecutionControl, type PrepReadLimits, type PrepSink } from './prep-stream.js';
import { snowflakeParameters, snowflakeScalar, snowflakeSourcePlan, snowflakeTypes, validateSnowflakeTarget, type SnowflakeTarget } from './snowflake-sql.js';
import type { SourceRead } from './source-read.js';
import { fail } from './validation.js';

export interface SnowflakeSourceConnection {
  config: unknown;
  environment?: Readonly<Record<string, string | undefined>>;
  /** Server-only injection for testing the HTTP boundary without a warehouse. */
  request?: typeof fetch;
}
function settings(raw: unknown, environment: SnowflakeSourceConnection['environment'] = process.env) {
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
    database: value('databaseEnv', identifier), warehouse: value('warehouseEnv', identifier), role: value('roleEnv', identifier),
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
const maxBytes = 64 * 1024 * 1024;

/** A single read-only submission. All subsequent requests are pinned to its origin and handle. */
export async function streamSourceSnowflake(read: SourceRead, connection: SnowflakeSourceConnection, limits: PrepReadLimits,
  sink: PrepSink, control: ExecutionControl = {}): Promise<void> {
  const { statement, columns, bindings, maxRows } = snowflakeSourcePlan(read, limits);
  const { url, token, database, warehouse, role } = settings(connection.config, connection.environment);
  const request = connection.request ?? fetch;
  const duration = Math.min(10_000, control.executionMs ?? 10_000);
  if (!Number.isSafeInteger(duration) || duration < 1) fail('INVALID_INPUT', '$.executionMs', 'Invalid Snowflake execution deadline');
  const body = JSON.stringify({ statement, database, warehouse, role, schema: read.source.schema,
    timeout: Math.ceil(duration / 1_000), parameters: snowflakeParameters, ...(Object.keys(bindings).length ? { bindings } : {}) });
  if (Buffer.byteLength(body) > 1024 * 1024) fail('INVALID_INPUT', '$.source', 'Snowflake statement exceeds the submission limit');
  const headers = { Authorization: 'Bearer ' + token, 'X-Snowflake-Authorization-Token-Type': 'OAUTH',
    'User-Agent': 'OpenSight/1.0', 'Content-Type': 'application/json', Accept: 'application/json' };
  const controller = new AbortController(), deadline = performance.now() + duration;
  const cancel = () => controller.abort();
  const check = () => {
    if (controller.signal.aborted || control.signal?.aborted || performance.now() >= deadline) throw new ExecutionCancelledError();
    control.check?.();
  };
  check();
  sink.start(columns);
  let handle: string | undefined, running = false, bytes = 0;
  const exchange = async (path: string, submit = false, partition = false) => {
    check();
    try {
      const response = await request(url + path, { method: submit ? 'POST' : 'GET', headers, signal: controller.signal,
        redirect: 'error', ...(submit ? { body } : {}) });
      const pending = !partition && (response.status === 202 || !submit && response.status === 429);
      if (response.redirected || !response.body || (!pending && response.status !== 200)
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
    } catch {
      if (controller.signal.aborted) throw new ExecutionCancelledError();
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
    const types = snowflakeTypes(metadata.rowType, columns);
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
  };
  const stopped = new Promise<never>((_, reject) => controller.signal.addEventListener('abort',
    () => reject(new ExecutionCancelledError()), { once: true }));
  control.signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, duration);
  try {
    await Promise.race([stopped, run()]);
  } catch (error) {
    if (controller.signal.aborted || control.signal?.aborted) throw new ExecutionCancelledError();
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
