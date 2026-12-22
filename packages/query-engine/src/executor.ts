import { evaluateSqlPlan } from './evaluate.js';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { bindMetadata } from './metadata.js';
import { resolveSecurity, type SecurityContext } from './security.js';
import { planSourceRead } from './source-read.js';
import { streamDuckDbPlan, type PrepReadLimits, type PrepSink } from './prep-stream.js';
import { planVisual } from './planner.js';
import { liveDatasetCachePrefix, liveProvenance, liveResultCacheKey, validateLiveCache } from './live-performance.js';
import type { ColumnType, ExecuteOptions, PlanRequest, QueryResult, ResultValue } from './types.js';
import { fail, QueryEngineError, quoteIdentifier as q, quoteLiteral, string } from './validation.js';

const sqlTypes: Record<ColumnType, string> = {
  INTEGER: 'BIGINT', DECIMAL: 'DOUBLE', STRING: 'VARCHAR', DATETIME: 'TIMESTAMP',
};

function resultValue(value: unknown): ResultValue {
  if (value === null || typeof value === 'string') return value;
  if (typeof value === 'boolean') return Number(value);
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(value) : value.toString();
  }
  return fail('EXECUTION_ERROR', '$.result', 'nonfinite or unsupported result scalar');
}

/** Plan and execute locally. Planning/security always happens before file or database access. */
export async function executeLocal(request: PlanRequest, options: ExecuteOptions): Promise<QueryResult> {
  return runLocal(request, options, false);
}

/** Reload and validate every source row through the same DuckDB/security path. */
export async function refreshLocal(request: PlanRequest, options: ExecuteOptions): Promise<number> {
  const result = await runLocal(request, options, true);
  return Number(result.rows[0]!.rows);
}

async function runLocal(request: PlanRequest, options: ExecuteOptions, refresh: boolean): Promise<QueryResult> {
  const plan = planVisual(request);
  if (refresh && (plan.securityProtected || plan.localData.security.dataset === 'protected')) fail('SECURITY_REJECTED', '$.security', 'protected dataset refresh requires a scoped materialization implementation');
  string(options?.dataRoot, '$.options.dataRoot');
  const policy = validateLiveCache(options?.liveCache);
  if (refresh) policy?.cache.invalidate(liveDatasetCachePrefix(plan.localData.dataSetArn));
  const cache = !refresh && request.security === undefined && !plan.securityProtected ? policy : undefined;
  const key = liveResultCacheKey(plan);
  const cached = cache?.cache.get(key);
  if (cached) return { plan, rows: plan.postProcess ? evaluateSqlPlan(plan, cached.rows) : cached.rows,
    provenance: { ...liveProvenance(plan), source: 'cache', cachedAt: cached.cachedAt } };
  // Capture the fill before any await: an invalidation (including refresh)
  // landing while this query runs must keep its rows out of the cache.
  const fill = cache?.cache.beginFill(key);
  try {
    return await withLocalTable(bindMetadata(request.dataSet, request.dataSource, request.localData, request.security !== undefined), options, async connection => {
        options.signal?.throwIfAborted();
        const reader = await connection.runAndReadAll(refresh ? `SELECT COUNT(*) AS rows FROM ${q(plan.tableName)}` : plan.sql, refresh ? [] : [...plan.parameters]);
        const names = reader.columnNames();
        const rows = reader.getRows().map((values) => Object.fromEntries(names.map((name, i) => [name, resultValue(values[i])])));
        const resultRows = !refresh && plan.postProcess ? evaluateSqlPlan(plan, rows) : rows;
        // Cache SQL rows: post-processing is not represented in the SQL cache key.
        cache?.cache.set(key, rows, cache.ttlMs, fill);
        return { plan, rows: resultRows, provenance: liveProvenance(plan) };
    });
  } finally {
    // A failed execution never reaches set; release the fill so its marker
    // and key are not retained. After a successful set this is a no-op.
    if (fill) cache?.cache.releaseFill(fill);
  }
}

/** Shared trusted CSV ingestion for visual queries and governed notebook materialization. */
async function withLocalTable<T>(metadata: ReturnType<typeof bindMetadata>, options: ExecuteOptions, run: (connection: DuckDBConnection) => Promise<T>): Promise<T> {
  const rootInput = string(options?.dataRoot, '$.options.dataRoot');
  let csvPath: string;
  try {
    const root = await realpath(rootInput);
    csvPath = await realpath(resolve(root, metadata.localData.csv));
    const child = relative(root, csvPath);
    if (!child || isAbsolute(child) || child === '..' || child.startsWith('../') || child.startsWith('..\\') || !(await stat(csvPath)).isFile()) {
      fail('LOCAL_DATA_ERROR', '$.localData.csv', 'CSV must be a regular file inside dataRoot');
    }
  } catch (error) {
    if (error instanceof QueryEngineError) throw error;
    fail('LOCAL_DATA_ERROR', '$.localData.csv', 'cannot resolve the local CSV file inside dataRoot');
  }

  // No extension download, remote source connection, or persisted database is required.
  const instance = await DuckDBInstance.create(':memory:', {
    autoinstall_known_extensions: 'false', autoload_known_extensions: 'false',
    threads: '1', memory_limit: '256MB', max_temp_directory_size: '0B',
  });
  try {
    const connection = await instance.connect();
    const interrupt = () => connection.interrupt();
    options.signal?.addEventListener('abort', interrupt, { once: true });
    try {
      options.signal?.throwIfAborted();
      // ICU settings register after instance creation, so set the session timezone here.
      await connection.run("SET TimeZone = 'UTC'");
      const header = await connection.runAndReadAll(
        "SELECT * FROM read_csv($1, header = true, delim = ',', all_varchar = true, sample_size = -1) LIMIT 0", [csvPath]);
      if (JSON.stringify(header.columnNames()) !== JSON.stringify(metadata.columns.map((c) => c.name))) {
        fail('LOCAL_DATA_ERROR', '$.localData.csv', 'CSV header must exactly match the declared column order and names');
      }
      const columns = metadata.columns.map((c) => `${quoteLiteral(c.name)}: ${quoteLiteral(sqlTypes[c.type])}`).join(', ');
      await connection.run(`CREATE TABLE ${q(metadata.tableName)} AS SELECT * FROM read_csv($1, header = true, auto_detect = false, delim = ',', columns = {${columns}}, nullstr = '', timestampformat = '%Y-%m-%d')`, [csvPath]);
      // A local DECIMAL is deliberately DOUBLE; do not let NaN/Infinity disappear into an aggregate.
      const finiteChecks = metadata.columns.filter((c) => c.type === 'DECIMAL').map((c) => `NOT isfinite(${q(c.name)})`);
      if (finiteChecks.length) {
        const invalid = await connection.runAndReadAll(`SELECT COUNT(*) AS invalid FROM ${q(metadata.tableName)} WHERE ${finiteChecks.join(' OR ')}`);
        if (invalid.getRows()[0]?.[0] !== 0n) fail('LOCAL_DATA_ERROR', '$.localData.csv', 'nonfinite numeric cells are unsupported');
      }
      // Only generated SQL runs after materialization; disable all further external reads.
      await connection.run('SET enable_external_access = false');
      return await run(connection);
    } finally {
      options.signal?.removeEventListener('abort', interrupt);
      connection.closeSync();
    }
  } catch (error) {
    if (error instanceof QueryEngineError) throw error;
    throw new QueryEngineError('EXECUTION_ERROR', '$.localData.csv', `DuckDB failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    instance.closeSync();
  }
}

/** Materialize caller-permitted columns and rows through the shared security compiler. */
export async function streamLocalSource(metadata: Pick<PlanRequest, 'dataSet' | 'dataSource' | 'localData'>, options: ExecuteOptions, security: SecurityContext | undefined, limits: PrepReadLimits, sink: PrepSink): Promise<void> {
  const bound = bindMetadata(metadata.dataSet, metadata.dataSource, metadata.localData, security !== undefined);
  const resolved = security ? resolveSecurity(security, bound.columns, bound.localData.dataSetArn) : undefined;
  if (bound.localData.security.dataset === 'protected' && !resolved?.protected) fail('SECURITY_REJECTED', '$.security', 'Protected dataset requires an active policy');
  const context: SecurityContext = security ?? { namespaceId: 'local', userId: 'local', users: [{ id: 'local', namespaceId: 'local' }], groups: [], policy: { namespaceId: 'local', dataSetArn: bound.localData.dataSetArn, rowLevel: false, rowRules: [] } };
  const source = { id: 'sales', table: bound.tableName, connectorId: 'file' as const, security: 'unrestricted' as const, columns: bound.columns.map(c => ({ name: c.name, type: c.type })) };
  const plan = planSourceRead({ source, security: context, columns: bound.columns.filter(c => !resolved?.deniedColumns.includes(c.name)).map(c => c.name) }, limits, 'duckdb');
  await withLocalTable(bound, options, connection => streamDuckDbPlan(connection, plan, limits, sink));
}
