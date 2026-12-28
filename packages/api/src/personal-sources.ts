import { createHash } from 'node:crypto';
import type { ExecutionControl, PrepReadLimits, PrepSink, SourceRead, UploadColumn } from '@opensight/query-engine';
import { browseCloud, discoverCloud, streamCloud } from './cloud-personal.js';
import { browseRelational, discoverRelational, streamRelational } from './relational-personal.js';
import { personalReader, personalSettings, personalTarget, probeSnowflake } from './personal-snowflake.js';
import { object } from './metadata-resources.js';
import { isPersonalId, isPersonalVersion, isWarehouse, sourceError, type PersonalId } from './source-schema.js';
import type { JsonObject } from './mapping.js';
import type { HostedSource } from './hosted-sources.js';
import type { TenantContext, Revisions } from './metadata.js';

export type BrowsePhase = 'test' | 'databases' | 'schemas' | 'tables';
export interface PersonalSettings { connectorId: PersonalId; connection: JsonObject; allowBillableReads: true }
export type Probe = (settings: PersonalSettings, revisions: Revisions) => Promise<UploadColumn[]>;
interface Provider {
  browse(id: string, connection: unknown, phase: BrowsePhase, control: ExecutionControl):
    Promise<{ items: { name: string; kind?: 'table' | 'view' }[]; truncated: boolean }>;
  discover(id: string, connection: unknown, control: ExecutionControl): Promise<UploadColumn[]>;
  stream(id: string, connection: unknown, read: SourceRead, limits: PrepReadLimits, sink: PrepSink, control?: ExecutionControl): Promise<void>;
}

const credentialFields = (id: PersonalId) => id === 'athena' ? ['accessKeyId', 'secretAccessKey', 'sessionToken']
  : id === 'snowflake' ? ['tokenType', 'token'] : ['username', 'password'];

/** Provider adapters validate every connection before use, including stored
 * settings. Never accept credentials, SQL or origin overrides outside the
 * prescribed input shape. */
export function connectionSettings(input: unknown): PersonalSettings {
  const body = object(input, ['connectorId', 'connection', 'allowBillableReads']);
  if (!isPersonalId(body.connectorId)) sourceError('PERSONAL_SETTINGS_INVALID');
  if (body.connectorId === 'snowflake') return personalSettings(body);
  if (body.allowBillableReads !== true) sourceError('PERSONAL_CONSENT_REQUIRED');
  const target = body.connectorId === 'athena' ? ['region', 'workGroup', 'outputLocation', 'catalog', 'database', 'table']
    : ['host', 'port', 'database', 'schema', 'table'];
  const connection = object(body.connection, [...target, ...credentialFields(body.connectorId)]);
  return { connectorId: body.connectorId, connection: structuredClone(connection), allowBillableReads: true };
}

function destination(settings: PersonalSettings) {
  const mutable = credentialFields(settings.connectorId);
  return Object.keys(settings.connection).filter(k => !mutable.includes(k)).sort().map(k => [k, settings.connection[k]]);
}

export function bindingTarget(context: TenantContext, id: string, secretId: string, settings: PersonalSettings, columns: readonly UploadColumn[]) {
  if (settings.connectorId === 'snowflake') return personalTarget(context, id, secretId, personalSettings(settings), columns);
  return createHash('sha256').update(JSON.stringify([context.tenantId, context.namespaceId, context.userId, id,
    secretId, settings.connectorId, destination(settings), columns.map(c => [c.name, c.type])])).digest('hex');
}

function checkedSettings(context: TenantContext, source: HostedSource, payload: unknown): PersonalSettings {
  const settings = connectionSettings(payload);
  if (!isPersonalVersion(source.binding.version) || source.binding.connectorId !== settings.connectorId || !source.secretId
    || bindingTarget(context, source.id, source.secretId, settings, source.binding.columns) !== source.binding.target)
    sourceError('SOURCE_ENDPOINT_DENIED', 403);
  return settings;
}

export function replacementSettings(context: TenantContext, source: HostedSource, payload: unknown, credentials: unknown) {
  const settings = checkedSettings(context, source, payload);
  const fields = credentialFields(settings.connectorId);
  const changes = object(credentials, fields);
  // Replace the whole credential set, including removal of an old STS token.
  // Never merge a replacement with any previously supplied credential.
  const connection = { ...Object.fromEntries(destination(settings)), ...changes };
  return connectionSettings({ ...settings, connection });
}

/** Only the API constructs adapters. Tests can replace the network boundary. */
export class PersonalSources {
  constructor(
    private readonly cloud: Provider = { browse: browseCloud, discover: discoverCloud, stream: streamCloud },
    private readonly relational: Provider = { browse: browseRelational, discover: discoverRelational, stream: streamRelational },
  ) {}
  private provider(id: PersonalId) { return isWarehouse(id) ? this.cloud : this.relational; }
  browse(id: PersonalId, connection: JsonObject, phase: BrowsePhase, control: ExecutionControl) {
    return this.provider(id).browse(id, connection, phase, control);
  }
  discover(settings: PersonalSettings, control: ExecutionControl) {
    const { connectorId, connection } = settings;
    if (connectorId === 'snowflake') return probeSnowflake(personalSettings(settings), control);
    return this.provider(connectorId).discover(connectorId, connection, control);
  }
  reader(context: TenantContext, source: HostedSource, payload: unknown) {
    if (source.binding.version === 6) return personalReader(context, source, payload);
    const { connectorId, connection } = checkedSettings(context, source, payload);
    return (read: SourceRead, limits: PrepReadLimits, sink: PrepSink, control?: ExecutionControl) =>
      this.provider(connectorId).stream(connectorId, connection, read, limits, sink, control);
  }
}
