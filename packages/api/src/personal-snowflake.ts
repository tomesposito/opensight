import { createHash } from 'node:crypto';
import { discoverSnowflakeColumns, SnowflakeDiscoveryError, streamSourceSnowflake,
  type ExecutionControl, type SnowflakeSourceConnection, type UploadColumn, type SourceRead, type PrepReadLimits, type PrepSink } from '@opensight/query-engine';
import { object } from './metadata-resources.js';
import { sourceError } from './source-schema.js';
import type { TenantContext } from './metadata.js';
import type { HostedSource } from './hosted-sources.js';

/** A personal connection never references an operator grant or environment. */
export function personalSettings(input: unknown) {
  const body = object(input, ['connectorId', 'connection', 'allowBillableReads']);
  if (body.connectorId !== 'snowflake') sourceError();
  if (body.allowBillableReads !== true) sourceError('SNOWFLAKE_CONSENT_REQUIRED');
  const c = object(body.connection, ['account', 'warehouse', 'database', 'schema', 'table', 'role', 'tokenType', 'token']);
  const name = (value: unknown) => {
    if (typeof value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_$]{0,254}$/.test(value)) sourceError('SNOWFLAKE_SETTINGS_INVALID');
    return value.toUpperCase();
  };
  if (typeof c.account !== 'string' || c.account.length > 63 || !/^[a-z0-9]+-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(c.account)
    || typeof c.token !== 'string' || c.token.length > 8192 || !/^[A-Za-z0-9._~+/-]+=*$/.test(c.token)
    || c.tokenType !== 'OAUTH' && c.tokenType !== 'PROGRAMMATIC_ACCESS_TOKEN') sourceError('SNOWFLAKE_SETTINGS_INVALID');
  return { connectorId: 'snowflake', allowBillableReads: true, connection: {
    account: c.account.toLowerCase(), warehouse: name(c.warehouse), database: name(c.database),
    schema: name(c.schema), table: name(c.table), role: name(c.role), tokenType: c.tokenType, token: c.token,
  } } as const;
}
type Settings = ReturnType<typeof personalSettings>;

function transport({ connection: c }: Settings): SnowflakeSourceConnection {
  return {
    config: { accountEnv: 'ACCOUNT', warehouseEnv: 'WAREHOUSE', roleEnv: 'ROLE', databaseEnv: 'DATABASE', tokenEnv: 'TOKEN' },
    environment: { ACCOUNT: c.account, WAREHOUSE: c.warehouse, ROLE: c.role, DATABASE: c.database, TOKEN: c.token },
    tokenType: c.tokenType,
  };
}

export async function probeSnowflake(settings: Settings, control: ExecutionControl) {
  const { schema, table } = settings.connection;
  try {
    return await discoverSnowflakeColumns(transport(settings), { schema, table }, control);
  } catch (error) {
    // Provider authentication errors must not sign the user out of OpenSight.
    if (error instanceof SnowflakeDiscoveryError) sourceError(error.code, 422);
    throw error;
  }
}

export function personalTarget(context: TenantContext, id: string, secretId: string, settings: Settings, columns: readonly UploadColumn[]) {
  const { token: _token, ...target } = settings.connection;
  return createHash('sha256').update(JSON.stringify([context.tenantId, context.namespaceId, context.userId, id,
    secretId, target, columns.map(c => [c.name, c.type])])).digest('hex');
}

/** Only the provider reader sees the physical location. Plans and caches
 * use the owner's source ID and the server-discovered column list. */
export function personalReader(context: TenantContext, source: HostedSource, payload: unknown) {
  const settings = personalSettings(payload);
  if (source.binding.version !== 6 || !source.secretId
    || source.binding.target !== personalTarget(context, source.id, source.secretId, settings, source.binding.columns))
    sourceError('SOURCE_ENDPOINT_DENIED', 403);
  const { schema, table } = settings.connection;
  const connection = transport(settings);
  return (read: SourceRead, limits: PrepReadLimits, sink: PrepSink, control?: ExecutionControl) =>
    streamSourceSnowflake({ ...read, source: { ...read.source, connectorId: 'snowflake', schema, table, columns: source.binding.columns } }, connection, limits, sink, control);
}
