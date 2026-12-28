import { AthenaClient, StartQueryExecutionCommand, GetQueryExecutionCommand, GetQueryResultsCommand, GetWorkGroupCommand, StopQueryExecutionCommand, type ColumnInfo, type QueryExecution, type WorkGroup } from '@aws-sdk/client-athena';
import { setTimeout as sleep } from 'node:timers/promises';
import { validateConnectorConfig, ConnectorError } from './connectors.js';
import { planVisual } from './planner.js';
import { evaluateSqlPlan } from './evaluate.js';
import { ExecutionCancelledError } from './prep-stream.js';
import { athenaExecutionParameter, athenaResultValue, athenaType } from './athena-sql.js';
import { fail, QueryEngineError } from './validation.js';
import type { PlanRequest, QueryPlan, QueryResult, ResultRow, ResultValue } from './types.js';

export type AthenaQueryClient = Pick<AthenaClient, 'send' | 'destroy'>;
export interface AthenaExecuteOptions {
  config: unknown;
  /** Trusted server configuration only, never request-supplied values. */
  environment?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
  /** Hard deadline across SDK requests, polling sleeps and result retrieval. Default 60 seconds. */
  timeoutMs?: number;
  /** May lower the hard result limits (100,000 rows, 1,000 pages). Never truncate results. */
  maxRows?: number;
  maxPages?: number;
  /** SDK boundary and time injection for offline tests. The executor owns the returned client. */
  clientFactory?: (config: { region: string }) => AthenaQueryClient;
  now?: () => number;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}
function limit(value: number, maximum: number, path: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) fail('INVALID_INPUT', path, 'Expected a positive integer within the execution limit');
  return value;
}
const executionError = (message: string) => new QueryEngineError('EXECUTION_ERROR', '$.athena', message);
const scanLimitError = () => executionError('Athena query exceeded the workgroup scanned-byte limit');
const sourceEngine = 'Athena engine version 3';
/** Apply the same execution and spend controls to setup checks and actual reads. */
export function athenaScanLimit(group: WorkGroup | undefined, name: string, output: string, source: boolean): number {
  const settings = group?.Configuration, cutoff = settings?.BytesScannedCutoffPerQuery;
  if (typeof cutoff !== 'number' || !Number.isSafeInteger(cutoff) || cutoff < (source ? 10_000_000 : 1)) {
    throw new ConnectorError('INVALID_CONNECTOR_CONFIG', '$.config.workGroupEnv', 'Athena workgroup must enforce a per-query scanned-byte cutoff');
  }
  if (source && (group?.Name !== name || group.State !== 'ENABLED'
      || settings?.EngineVersion?.EffectiveEngineVersion !== sourceEngine
      || settings.RequesterPaysEnabled || settings.ManagedQueryResultsConfiguration?.Enabled
      || settings.EnforceWorkGroupConfiguration && settings.ResultConfiguration?.OutputLocation !== output)) {
    throw new ConnectorError('INVALID_CONNECTOR_CONFIG', '$.config.workGroupEnv', 'Athena workgroup or result destination is unavailable');
  }
  return cutoff;
}
/** Pending polls can omit fields. Before retrieving rows, require evidence for the exact hosted read. */
function verifySourceExecution(execution: QueryExecution, id: string, env: Readonly<Record<string, string>>): void {
  const complete = execution.Status?.State === 'SUCCEEDED';
  const matches = (actual: string | undefined, expected: string) => actual === expected || !complete && actual === undefined;
  const context = execution.QueryExecutionContext, catalog = context?.Catalog;
  // AWS reports the built-in catalog as either AwsDataCatalog or awsdatacatalog.
  // A specifically requested catalog must be echoed. No fallback to the default.
  const catalogMatches = catalog === undefined
    ? !complete || env.catalogEnv === undefined
    : (env.catalogEnv ?? 'AwsDataCatalog').toLowerCase() === 'awsdatacatalog'
      ? catalog.toLowerCase() === 'awsdatacatalog' : catalog === env.catalogEnv;
  const output = execution.ResultConfiguration?.OutputLocation;
  const prefix = env.outputLocationEnv!.replace(/\/$/, '') + '/';
  const outputMatches = !complete && (output === undefined || output === env.outputLocationEnv) ||
    output !== undefined && output.startsWith(prefix) && output.length > prefix.length;
  if (!matches(execution.QueryExecutionId, id) || !matches(execution.WorkGroup, env.workGroupEnv!) ||
      !matches(execution.EngineVersion?.EffectiveEngineVersion, sourceEngine) || !matches(context?.Database, env.databaseEnv!) ||
      !catalogMatches || execution.ManagedQueryResultsConfiguration?.Enabled || !outputMatches) {
    throw executionError('Athena execution context changed or is incomplete');
  }
}
/** Generated Athena SELECT only. Security, SQL and config validation precede client creation. */
export async function executeAthena(request: PlanRequest, options: AthenaExecuteOptions): Promise<QueryResult> {
  const plan = planVisual(request, { dialect: 'athena' });
  const rows: ResultRow[] = [];
  return runAthena(plan, options, {
    row(values, columns) { rows.push(Object.fromEntries(columns.map((column, i) => [column.Name!, values[i]!]))); },
    finish: () => ({ plan, rows: plan.postProcess ? evaluateSqlPlan(plan, rows) : rows, provenance: { source: 'live' as const } }),
  });
}

/** Package-private transport for generated visual and source plans. Never exported by the package. */
export async function runAthena<T>(plan: Pick<QueryPlan, 'tableSchema' | 'sql' | 'parameters'>, options: AthenaExecuteOptions, consumer: {
  source?: { pageSize: number; columns(metadata: readonly ColumnInfo[]): void };
  row(values: ResultValue[], columns: readonly ColumnInfo[]): void;
  finish(): T;
}): Promise<T> {
  const config = validateConnectorConfig('athena', options?.config), environment = options.environment ?? process.env;
  if (config.catalogEnv && !consumer.source) throw new ConnectorError('INVALID_CONNECTOR_CONFIG', '$.config.catalogEnv', 'Federation requires a hosted source read');
  const env = Object.fromEntries(Object.entries(config).map(([key, name]) => {
    const value = environment[name];
    if (!value || value.includes('\0')) throw new ConnectorError('CONNECTOR_NOT_CONFIGURED', `$.config.${key}`, 'Environment value is missing or invalid');
    return [key, value];
  }));
  if (plan.tableSchema !== env.databaseEnv) throw new ConnectorError('INVALID_CONNECTOR_CONFIG', '$.config.databaseEnv', 'Planned database must match configured database');
  const parameters = plan.parameters.map(value => {
    if (value === null) return fail('UNSUPPORTED_FEATURE', '$.parameters', 'Athena null execution parameters are not supported');
    return athenaExecutionParameter(value);
  });
  if (Buffer.byteLength(plan.sql) > 262144 || parameters.some(p => p.length > 1024)) fail('INVALID_INPUT', '$.athena', 'Athena statement or parameter exceeds the service limit');
  const timeoutMs = limit(options.timeoutMs ?? 60_000, 2_147_483_647, '$.options.timeoutMs');
  const maxRows = limit(options.maxRows ?? 100_000, 100_000, '$.options.maxRows');
  const maxPages = limit(options.maxPages ?? 1_000, 1_000, '$.options.maxPages');
  const now = options.now ?? (() => performance.now()), deadline = now() + timeoutMs;
  let timedOut = false, finished = false, client: AthenaQueryClient | undefined, executionId: string | undefined;
  const timeout = (): QueryEngineError => { timedOut = true; return executionError('Athena query timed out'); };
  const check = (): void => {
    if (options.signal?.aborted) throw new ExecutionCancelledError();
    if (now() >= deadline) throw timeout();
  };
  // Race even an unresponsive SDK/fake, abort its transport, and remove all timers/listeners.
  const bounded = async <T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    check();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined, abort: (() => void) | undefined;
    try {
      const result = await new Promise<T>((resolve, reject) => {
        abort = () => { reject(new ExecutionCancelledError()); controller.abort(); };
        options.signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => { reject(timeout()); controller.abort(); }, Math.max(1, deadline - now()));
        Promise.resolve().then(() => { check(); return operation(controller.signal); }).then(resolve, reject);
      });
      check(); return result;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (abort) options.signal?.removeEventListener('abort', abort);
    }
  };
  let stoppedId: string | undefined;
  const stop = async (): Promise<void> => {
    if (!client || !executionId || stoppedId === executionId) return;
    stoppedId = executionId;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => client!.send(new StopQueryExecutionCommand({ QueryExecutionId: executionId }), { abortSignal: controller.signal })),
        new Promise<void>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(); }, 1_000); }),
      ]);
    } catch { /* Stop is best-effort; never replace the original sanitized error. */ }
    finally { if (timer !== undefined) clearTimeout(timer); }
  };
  try {
    check();
    client = (options.clientFactory ?? (configuration => new AthenaClient({ ...configuration, maxAttempts: 1, ignoreConfiguredEndpointUrls: true })))({ region: env.regionEnv! });
    // Fail closed before any query starts: the operator-selected workgroup must enforce a
    // per-query scanned-byte cutoff, otherwise one aggregate can scan without a spend bound.
    const scanCutoff = await bounded(async signal => {
      const group = await client!.send(new GetWorkGroupCommand({ WorkGroup: env.workGroupEnv! }), { abortSignal: signal });
      return athenaScanLimit(group.WorkGroup, env.workGroupEnv!, env.outputLocationEnv!, !!consumer.source);
    });
    await bounded(async signal => {
      const started = await client!.send(new StartQueryExecutionCommand({
        QueryString: plan.sql, ...(parameters.length ? { ExecutionParameters: parameters } : {}),
        QueryExecutionContext: { Database: env.databaseEnv!, ...(config.catalogEnv ? { Catalog: env.catalogEnv! } : {}) },
        WorkGroup: env.workGroupEnv!,
        ResultConfiguration: { OutputLocation: env.outputLocationEnv! },
      }), { abortSignal: signal });
      const id = started.QueryExecutionId;
      if (consumer.source && (typeof id !== 'string' || !/^\S{1,128}$/.test(id))) throw executionError('Invalid Athena query execution identifier');
      executionId = id;
      // A start response can arrive after its transport was cancelled; stop when an ID becomes available.
      if (signal.aborted) await stop();
    });
    if (!executionId) throw executionError('Athena did not return a query execution identifier');
    let interval = 100;
    for (;;) {
      const response = await bounded(signal => client!.send(new GetQueryExecutionCommand({ QueryExecutionId: executionId }), { abortSignal: signal }));
      const execution = response.QueryExecution;
      if (consumer.source && execution) verifySourceExecution(execution, executionId, env);
      // Supplement the workgroup cutoff: if reported scan statistics pass it, stop and fail
      // rather than returning results. Missing statistics are not a breach — Athena enforces
      // the verified cutoff service-side.
      const scanned = response.QueryExecution?.Statistics?.DataScannedInBytes;
      if (typeof scanned === 'number' && scanned > scanCutoff) { await stop(); throw scanLimitError(); }
      const state = execution?.Status?.State;
      finished = state === 'SUCCEEDED' || state === 'FAILED' || state === 'CANCELLED';
      if (state === 'SUCCEEDED') break;
      if (state === 'FAILED' || state === 'CANCELLED') throw executionError('Athena query failed or was cancelled');
      if (state !== 'QUEUED' && state !== 'RUNNING') throw executionError('Athena returned an invalid execution state');
      await bounded(signal => options.sleep ? options.sleep(Math.min(interval, Math.max(1, deadline - now())), signal) : sleep(Math.min(interval, Math.max(1, deadline - now())), undefined, { signal }));
      interval = Math.min(interval * 2, 1_000);
    }
    const tokens = new Set<string>();
    let columns: ColumnInfo[] | undefined, nextToken: string | undefined, bytes = 0, count = 0;
    for (let page = 0; ; page++) {
      if (page >= maxPages) throw executionError('Athena result page limit exceeded');
      const response = await bounded(signal => client!.send(new GetQueryResultsCommand({ QueryExecutionId: executionId, MaxResults: consumer.source?.pageSize ?? 1_000, ...(nextToken ? { NextToken: nextToken } : {}) }), { abortSignal: signal }));
      const metadata = response.ResultSet?.ResultSetMetadata?.ColumnInfo;
      if (!metadata?.length || metadata.some(c => !c.Name || !c.Type) || new Set(metadata.map(c => c.Name)).size !== metadata.length) throw executionError('Athena returned invalid column metadata');
      metadata.forEach(c => athenaType(c.Type!));
      if (columns && (metadata.length !== columns.length || metadata.some((c, i) => {
        const first = columns![i]!;
        return c.Name !== first.Name || c.Type !== first.Type ||
          (consumer.source && (c.Precision !== first.Precision || c.Scale !== first.Scale));
      }))) throw executionError('Athena result metadata changed between pages');
      columns ??= metadata.map(c => ({ ...c }));
      const wireRows = response.ResultSet?.Rows;
      if (!Array.isArray(wireRows)) throw executionError('Athena returned invalid result rows');
      if (page === 0) {
        const header = wireRows[0]?.Data;
        if (!header || header.length !== columns.length || header.some((cell, i) => cell.VarCharValue !== columns![i]!.Name)) throw executionError('Athena result header does not match column metadata');
        consumer.source?.columns(columns);
      }
      for (const row of page === 0 ? wireRows.slice(1) : wireRows) {
        check();
        // A source sink owns the overflow/probe row distinction.
        if (!consumer.source && ++count > maxRows) throw executionError('Athena result row limit exceeded');
        if (!row.Data || row.Data.length !== columns.length) throw executionError('Athena result row does not match column metadata');
        const values = row.Data.map((cell, i) => {
          bytes += Buffer.byteLength(cell.VarCharValue ?? '', 'utf8');
          if (bytes > 64 * 1024 * 1024) throw executionError('Athena result byte limit exceeded');
          return athenaResultValue(cell.VarCharValue ?? null, columns![i]!.Type!);
        });
        consumer.row(values, columns);
      }
      nextToken = response.NextToken;
      if (nextToken === undefined) break;
      if (typeof nextToken !== 'string' || !nextToken || nextToken.length > 1024) throw executionError('Athena returned an invalid result pagination token');
      if (tokens.has(nextToken)) throw executionError('Athena repeated a result pagination token');
      tokens.add(nextToken);
    }
    const result = consumer.finish();
    check();
    return result;
  } catch (error) {
    if (consumer.source && !finished) await stop();
    if (options.signal?.aborted || error instanceof ExecutionCancelledError || timedOut) {
      await stop();
      if (consumer.source || options.signal?.aborted || error instanceof ExecutionCancelledError) throw new ExecutionCancelledError();
      throw timeout();
    }
    if (error instanceof ConnectorError) throw error;
    if (error instanceof QueryEngineError) throw error;
    throw executionError('Athena connection or query failed');
  } finally { try { client?.destroy(); } catch { /* Cleanup must not expose SDK error details. */ } }
}
