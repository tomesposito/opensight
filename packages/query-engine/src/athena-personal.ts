import { AthenaClient, GetTableMetadataCommand, GetWorkGroupCommand, ListDatabasesCommand, ListTableMetadataCommand,
  type AthenaClientConfig, type TableMetadata } from '@aws-sdk/client-athena';
import type { PrepColumn } from '@opensight/bundle-parser/prep';
import { athenaScanLimit, type AthenaQueryClient } from './athena-executor.js';
import { athenaType } from './athena-sql.js';
import { catalogLimit, personalFields, type CatalogPhase, type CatalogResult } from './cloud-catalog.js';
import { prepColumns } from './prep.js';
import { ExecutionCancelledError, type ExecutionControl, type PrepReadLimits, type PrepSink } from './prep-stream.js';
import { athenaRouting, streamSourceAthena, validateAthenaConnection } from './source-athena.js';
import type { SourceRead } from './source-read.js';

type Failure = 'ATHENA_SETTINGS_INVALID' | 'ATHENA_AUTH_FAILED' | 'ATHENA_WORKGROUP_INVALID'
  | 'ATHENA_CONNECTION_FAILED' | 'ATHENA_UNSUPPORTED_COLUMNS' | 'ATHENA_TABLE_UNAVAILABLE';
export class PersonalAthenaError extends Error {
  constructor(readonly code: Failure) { super(code); this.name = 'PersonalAthenaError'; }
}
const invalid = (): never => { throw new PersonalAthenaError('ATHENA_SETTINGS_INVALID'); };
const failed = (): never => { throw new PersonalAthenaError('ATHENA_CONNECTION_FAILED'); };
type Factory = (config: AthenaClientConfig) => AthenaQueryClient;
const databaseName = /^[A-Za-z0-9_-]{1,128}$/;
const tableName = /^[^\x00-\x1f\x7f]{1,128}$/;
const config = { regionEnv: 'REGION', catalogEnv: 'CATALOG', workGroupEnv: 'GROUP', outputLocationEnv: 'OUTPUT', databaseEnv: 'DATABASE' };

/** A client is created for one operation with explicit personal credentials, including for actual reads. */
function connection(input: unknown, phase: CatalogPhase | 'source', factory?: Factory) {
  if (!['test', 'databases', 'tables', 'source'].includes(phase)) return invalid();
  const path = phase === 'source' ? ['database', 'table'] : phase === 'tables' ? ['database'] : [];
  const fields = personalFields(input, ['region', 'catalog', 'workGroup', 'outputLocation', 'accessKeyId', 'secretAccessKey', ...path], invalid, ['sessionToken']);
  const region = fields.region!, workGroup = fields.workGroup!, output = fields.outputLocation!, catalog = fields.catalog!;
  const database = fields.database, table = fields.table;
  const { accessKeyId, secretAccessKey, sessionToken } = fields;
  if (region.length > 63 || !athenaRouting.region.test(region) || !athenaRouting.workGroup.test(workGroup)
      || !athenaRouting.catalog.test(catalog) || !athenaRouting.outputLocation.test(output)
      || !accessKeyId || !/^[A-Za-z0-9]{16,128}$/.test(accessKeyId)
      || !secretAccessKey || !/^[A-Za-z0-9+/=]{16,128}$/.test(secretAccessKey)
      || sessionToken !== undefined && !/^[\x21-\x7e]+$/.test(sessionToken)
      || database && !databaseName.test(database) || table && (!tableName.test(table) || Buffer.byteLength(table) > 255)) return invalid();
  const environment = { REGION: region, CATALOG: catalog, GROUP: workGroup, OUTPUT: output, DATABASE: database };
  if (database) {
    try { validateAthenaConnection(config, environment, table ? { schema: database, table, columns: [] } : undefined); }
    catch { return invalid(); }
  }
  const clientFactory = () => {
    const options: AthenaClientConfig = {
      region, credentials: { accessKeyId, secretAccessKey, ...(sessionToken && { sessionToken }) },
      maxAttempts: 1, ignoreConfiguredEndpointUrls: true, useDualstackEndpoint: true, useFipsEndpoint: false,
    };
    return factory ? factory(options) : new AthenaClient(options);
  };
  return { config, environment, clientFactory, workGroup, output, catalog, database, table };
}
type Connection = ReturnType<typeof connection>;

/** Bound workgroup verification and every page under one deadline, even for an unresponsive SDK. */
async function metadata<T>(c: Connection, control: ExecutionControl, run: (client: AthenaQueryClient, signal: AbortSignal,
  request: <R>(send: () => Promise<R>) => Promise<R>) => Promise<T>): Promise<T> {
  const duration = Math.min(10_000, control.executionMs ?? 10_000);
  if (!Number.isSafeInteger(duration) || duration < 1) return invalid();
  const controller = new AbortController(), signal = controller.signal, deadline = performance.now() + duration;
  const cancel = () => controller.abort();
  const check = () => {
    if (control.signal?.aborted || signal.aborted || performance.now() >= deadline) throw new ExecutionCancelledError();
    control.check?.();
  };
  const request = async <R>(send: () => Promise<R>) => {
    check();
    let result: R;
    try { result = await send(); }
    catch (error) {
      if (signal.aborted) throw new ExecutionCancelledError();
      if (error instanceof Error && /^(AccessDenied(Exception)?|UnauthorizedException|UnrecognizedClientException|ExpiredToken(Exception)?|InvalidClientTokenId|InvalidSignatureException|SignatureDoesNotMatch)$/.test(error.name))
        throw new PersonalAthenaError('ATHENA_AUTH_FAILED');
      return failed();
    }
    check();
    if (!result || typeof result !== 'object' || Array.isArray(result)) return failed();
    return result;
  };
  check();
  let client: AthenaQueryClient;
  try { client = c.clientFactory(); } catch { return failed(); }
  const stopped = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new ExecutionCancelledError()), { once: true }));
  control.signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, duration);
  const work = async () => {
    const response = await request(() => client.send(new GetWorkGroupCommand({ WorkGroup: c.workGroup }), { abortSignal: signal }));
    try { athenaScanLimit(response.WorkGroup, c.workGroup, c.output, true); }
    catch { throw new PersonalAthenaError('ATHENA_WORKGROUP_INVALID'); }
    const result = await run(client, signal, request);
    check();
    return result;
  };
  try { return await Promise.race([stopped, work()]); }
  finally {
    clearTimeout(timer);
    control.signal?.removeEventListener('abort', cancel);
    cancel();
    try { client.destroy(); } catch { /* Never leak SDK cleanup errors. */ }
  }
}

function kind(type: unknown) {
  switch (type) {
    case 'VIRTUAL_VIEW': case 'VIEW': return 'view';
    case 'EXTERNAL_TABLE': case 'MANAGED_TABLE': case 'TABLE': return 'table';
    default: return undefined;
  }
}

export async function browsePersonalAthena(input: unknown, phase: CatalogPhase, control: ExecutionControl = {}, factory?: Factory): Promise<CatalogResult> {
  const c = connection(input, phase, factory);
  return metadata(c, control, async (client, abortSignal, request) => {
    const items: CatalogResult['items'] = [];
    if (phase === 'test') return { items, truncated: false };
    const names = new Set<string>(), tokens = new Set<string>();
    let next: string | undefined;
    for (let page = 0; page < 20; page++) {
      const options = { CatalogName: c.catalog, WorkGroup: c.workGroup, MaxResults: 50, ...(next && { NextToken: next }) };
      let entries: Pick<TableMetadata, 'Name' | 'TableType'>[] | undefined;
      if (phase === 'databases') {
        const result = await request(() => client.send(new ListDatabasesCommand(options), { abortSignal }));
        entries = result.DatabaseList;
        next = result.NextToken;
      } else {
        const result = await request(() => client.send(new ListTableMetadataCommand({ ...options, DatabaseName: c.database }), { abortSignal }));
        entries = result.TableMetadataList;
        next = result.NextToken;
      }
      if (!Array.isArray(entries) || entries.length > 50) return failed();
      for (const entry of entries) {
        const name = entry?.Name;
        if (!name || typeof name !== 'string' || name.trim() !== name || !tableName.test(name) || names.has(name.toLowerCase())) return failed();
        names.add(name.toLowerCase());
        if (phase === 'databases') {
          if (databaseName.test(name)) items.push({ name });
        } else {
          const type = kind(entry.TableType);
          if (!type) throw new PersonalAthenaError('ATHENA_TABLE_UNAVAILABLE');
          items.push({ name, kind: type });
        }
      }
      if (next !== undefined) {
        if (typeof next !== 'string' || !next.trim() || next.length > 1024 || tokens.has(next)) return failed();
        tokens.add(next);
      }
      if (items.length >= catalogLimit || next === undefined)
        return { items: items.slice(0, catalogLimit), truncated: names.size > catalogLimit || next !== undefined || items.length !== names.size };
    }
    return { items, truncated: true };
  });
}

export async function discoverPersonalAthena(input: unknown, control: ExecutionControl = {}, factory?: Factory): Promise<PrepColumn[]> {
  const c = connection(input, 'source', factory);
  return metadata(c, control, async (client, abortSignal, request) => {
    const result = await request(() => client.send(new GetTableMetadataCommand({
      WorkGroup: c.workGroup, CatalogName: c.catalog, DatabaseName: c.database, TableName: c.table,
    }), { abortSignal }));
    const table = result.TableMetadata;
    if (!table || table.Name !== c.table || !kind(table.TableType)) throw new PersonalAthenaError('ATHENA_TABLE_UNAVAILABLE');
    try {
      const keys = table.PartitionKeys === undefined ? [] : table.PartitionKeys;
      if (!Array.isArray(table.Columns) || !Array.isArray(keys) || table.Columns.length + keys.length > 256) return failed();
      const columns = prepColumns([...table.Columns, ...keys].map(column => {
        const type = column.Type;
        if (typeof type !== 'string' || !column.Name) return failed();
        // The Glue metadata API uses Hive STRING for a query result of type VARCHAR.
        return { name: column.Name, type: athenaType(type.toLowerCase() === 'string' ? 'varchar' : type) };
      }), '$.columns');
      validateAthenaConnection(config, c.environment, { schema: c.database!, table: c.table!, columns });
      return columns;
    } catch { throw new PersonalAthenaError('ATHENA_UNSUPPORTED_COLUMNS'); }
  });
}

export async function streamPersonalAthena(input: unknown, read: SourceRead, limits: PrepReadLimits, sink: PrepSink,
  control?: ExecutionControl, factory?: Factory): Promise<void> {
  const c = connection(input, 'source', factory);
  const source = { ...read.source, connectorId: 'athena', schema: c.database!, table: c.table! };
  await streamSourceAthena({ ...read, source }, c, limits, sink, control);
}
