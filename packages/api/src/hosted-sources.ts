import { WarehouseSources } from './source-warehouse.js';
import type { DashboardUse } from './dashboard-inputs.js';
import { PREP_JOIN_SAMPLE_LIMIT } from '@opensight/query-engine';
import { prepFail } from '@opensight/bundle-parser/prep';
import { randomUUID } from 'node:crypto';
import { parseUpload, readS3Upload, listS3Objects, type UploadColumn, type UploadRequest } from '@opensight/query-engine';
import { TenantMetadata, type TenantContext, type MetadataEdit, type Revisions } from './metadata.js';
import { MetadataError } from './metadata-db.js';
import { isEmbedContext } from './embed-sessions.js';
import { bindingTarget, connectionSettings, PersonalSources, replacementSettings, type Probe } from './personal-sources.js';
import { object, identifier, type MetadataResource, type Scope } from './metadata-resources.js';
import { encryptMetadataSecret, decryptMetadataSecret } from './metadata-secrets.js';
import { sourceBody, isPersonalVersion, isQueryConnectorId, isWarehouse, sourceCredentials, sourcePolicy, sourceError, type SourceBody, type SourceEndpoint } from './source-schema.js';
import { hostedS3Settings, permittedS3Config, type HostedS3Settings, type S3GrantScope } from './source-s3-config.js';
import type { JsonObject } from './mapping.js';
import type { RetryCommit } from './retry-store.js';

export interface HostedSource extends SourceBody { id: string; version: number }
export type SourceArtifactReader = ((context: TenantContext, source: MetadataResource, verify: () => Promise<void>) => Promise<unknown>) & {
  boundedSample?: (context: TenantContext, source: MetadataResource, verify: () => Promise<void>) => Promise<unknown>;
};
export type UploadParser = (request: UploadRequest) => ReturnType<typeof parseUpload> | Promise<ReturnType<typeof parseUpload>>;
const json = (value: unknown): JsonObject => object(value);
/** Compose a file and its two owner-scoped payloads for one atomic write.
 * Provisioning can seed an empty schema without opening the template's payload. */
export function fileUploadResources(scope: Scope & { userId: string }, encryptionKey: string,
  parsed: ReturnType<typeof parseUpload>, expiresAt: unknown, policy: unknown, name?: unknown) {
  const id = `upload_${randomUUID().replaceAll('-', '')}`, secretId = randomUUID();
  const { columns, rows } = parsed, rowCount = rows.length;
  const body = sourceBody({ binding: { version: 3, connectorId: 'file', state: 'active', columns, rowCount, expiresAt,
    ...(name === undefined ? {} : { name }) }, secretId, policy });
  const payload = (id: string, value: JsonObject) => {
    const key = { kind: 'secret' as const, id, ownerId: scope.userId };
    return { key, body: encryptMetadataSecret(JSON.stringify(value), encryptionKey, scope, key), expectedVersion: 0 };
  };
  const edits = [
    payload(secretId, { rows }),
    payload(secretId + '_sample', { sourceId: id, secretId, columns, rowCount, rows: rows.slice(0, PREP_JOIN_SAMPLE_LIMIT + 1) }),
    { key: { kind: 'source' as const, id, ownerId: scope.userId }, body: json(body), expectedVersion: 0 },
  ];
  return { source: { ...body, id, version: 1 }, edits };
}

/** Tenant/owner-scoped records and encrypted payloads share H1's atomic durable store. */
export class HostedSources {
  readonly endpoints: readonly SourceEndpoint[];
  constructor(readonly metadata: TenantMetadata, protected readonly encryptionKey: string, endpoints: readonly SourceEndpoint[], readonly clock = Date.now,
    protected readonly artifacts?: SourceArtifactReader, private readonly s3: HostedS3Settings = hostedS3Settings(),
    readonly warehouses = new WarehouseSources(), readonly personal = new PersonalSources()) {
    this.endpoints = structuredClone(endpoints);
  }
  capability(context: TenantContext, capability: 'build' | 'view' | 'ai') {
    return this.metadata.sourceCapability(context, capability);
  }
  personalCapability(context: TenantContext) {
    if (isEmbedContext(context) || context.delegated) sourceError('SOURCE_ACCESS_DENIED', 403);
    return this.capability(context, 'build');
  }
  key(context: TenantContext, kind: 'source' | 'secret', id: string) { return { kind, id: identifier(id), ownerId: context.userId }; }
  endpoint(id: string, connectorId?: string): SourceEndpoint {
    const endpoint = this.endpoints.find(e => e.id === id) ?? sourceError('SOURCE_ENDPOINT_DENIED', 403);
    if (connectorId !== undefined && connectorId !== (endpoint.connectorId ?? 'postgresql')) sourceError('SOURCE_ENDPOINT_DENIED', 403);
    return endpoint;
  }
  stored(context: TenantContext, id: string): Promise<HostedSource> {
    return this.readStored(context, id);
  }
  /** Only a tenant-checked owner listing may supply a row for reuse. Keep
   * lookup on the adapter so embedded reads still require a dataset binding. */
  async catalog(context: TenantContext) {
    const rows = await this.metadata.list(context, 'source');
    let build: Promise<Revisions> | undefined;
    const checkBuild = () => build ??= this.capability(context, 'build');
    return rows.filter(r => r.ownerId === context.userId).map(record => ({
      id: record.id, personal: isPersonalVersion(object(record.body.binding).version),
      load: () => this.readStored(context, record.id, { record, checkBuild }),
    }));
  }
  protected async readStored(context: TenantContext, id: string, listed?: { record: MetadataResource; checkBuild: () => Promise<Revisions> }): Promise<HostedSource> {
    const key = this.key(context, 'source', id);
    const r = listed?.record ?? await this.metadata.get(context, key);
    const body = sourceBody(r.body);
    if (isPersonalVersion(body.binding.version)) {
      if (isEmbedContext(context) || context.delegated) sourceError('SOURCE_ENDPOINT_DENIED', 403);
      await (listed ? listed.checkBuild() : this.capability(context, 'build'));
    }
    return { ...body, id: r.id, version: r.version };
  }
  active(source: HostedSource, context: S3GrantScope): void {
    if (source.binding.state === 'expired') sourceError('UPLOAD_EXPIRED', 403);
    if (source.binding.state !== 'active') sourceError('SOURCE_RETIRED', 403);
    if (source.binding.expiresAt && Date.parse(source.binding.expiresAt) <= this.clock()) sourceError('UPLOAD_EXPIRED', 403);
    if (source.binding.version === 5) this.warehouses.check(context, source.binding);
    if (source.binding.connectorId === 's3') permittedS3Config(source.binding.s3Config, this.s3, context);
    if (source.binding.endpointId) this.endpoint(source.binding.endpointId, source.binding.connectorId);
  }
  async get(context: TenantContext, id: string): Promise<HostedSource> {
    const source = await this.stored(context, id); this.active(source, context); return source;
  }
  summary(source: HostedSource) {
    const { columns, connectorId, state, name, expiresAt, rowCount } = source.binding;
    return { id: source.id, version: source.version, connectorId, state, columns, ...(name ? { name } : {}), ...(expiresAt ? { expiresAt, rowCount } : {}) };
  }
  private seal(context: TenantContext, secretId: string, payload: unknown) {
    return encryptMetadataSecret(JSON.stringify(payload), this.encryptionKey, context, this.key(context, 'secret', secretId));
  }
  async payload(context: TenantContext, source: HostedSource): Promise<unknown> {
    return this.readPayload(context, source);
  }
  /** Use the real owner's encrypted key or artifact identity, always inside
   * the reader's request, budgets and revision checks. File inputs only. */
  async dashboardPayload(context: TenantContext, source: HostedSource, use: DashboardUse, revisions: Revisions) {
    const current = await this.metadata.dashboardInput(context, use, source.id, revisions) ?? sourceError('SOURCE_ACCESS_DENIED', 403);
    const verify = async () => {
      await this.metadata.assertRevisions(context, revisions);
      const actual = sourceBody(current.source.body);
      if (current.source.version !== source.version || actual.binding.objectId !== source.binding.objectId
        || actual.secretId !== source.secretId) sourceError('METADATA_REVISED', 403);
      this.active(source, context);
    };
    await verify();
    if (source.binding.version === 4) {
      if (!this.artifacts) sourceError('SOURCE_ARTIFACT_READER_REQUIRED', 503);
      const result = await this.artifacts(context, current.source, verify);
      await verify(); return result;
    }
    const secret = current.secret ?? sourceError('SOURCE_SECRET_REQUIRED', 403);
    try { return JSON.parse(decryptMetadataSecret(String(secret.body.ciphertext), this.encryptionKey, context, secret)) as unknown; }
    catch { return sourceError('SOURCE_SECRET_UNAVAILABLE', 503); }
  }
  async boundedSample(context: TenantContext, source: HostedSource): Promise<unknown> {
    const revisions = await this.metadata.revisions(context);
    const verify = async () => {
      await this.metadata.assertRevisions(context, revisions);
      const current = await this.get(context, source.id);
      if (current.version !== source.version) sourceError('METADATA_REVISED', 403);
    };
    await verify(); const sample = await this.readPayload(context, source, true); await verify(); return sample;
  }
  private async readPayload(context: TenantContext, source: HostedSource, bounded = false): Promise<unknown> {
    this.active(source, context);
    if (source.binding.version === 4) {
      if (!this.artifacts) sourceError('SOURCE_ARTIFACT_READER_REQUIRED', 503);
      const revisions = await this.metadata.revisions(context), key = this.key(context, 'source', source.id);
      const current = await this.metadata.get(context, key);
      const verify = async () => {
        await this.metadata.assertRevisions(context, revisions);
        const actual = await this.metadata.get(context, key), body = sourceBody(actual.body);
        if (actual.version !== source.version || body.binding.objectId !== source.binding.objectId) sourceError('METADATA_REVISED', 403);
        this.active({ ...body, id: source.id, version: actual.version }, context);
      };
      const reader = bounded ? this.artifacts.boundedSample : this.artifacts;
      if (!reader) prepFail('UNSUPPORTED_PREP_STEP', '$.joinDiagnostics', 'Source artifact adapter has no bounded reader');
      await verify(); const result = await reader(context, current, verify); await verify(); return result;
    }
    if (!source.secretId) sourceError('SOURCE_SECRET_REQUIRED', 403);
    const key = this.key(context, 'secret', source.secretId + (bounded ? '_sample' : ''));
    let r: MetadataResource;
    try { r = await this.metadata.get(context, key); }
    catch (error) {
      if (bounded && error instanceof Error && 'code' in error && error.code === 'RESOURCE_NOT_FOUND') prepFail('UNSUPPORTED_PREP_STEP', '$.joinDiagnostics', 'Upload has no bounded sample; upload it again');
      throw error;
    }
    if (bounded) {
      let sample: Record<string, unknown>;
      try { sample = object(JSON.parse(decryptMetadataSecret(String(r.body.ciphertext), this.encryptionKey, context, key))); }
      catch { return sourceError('SOURCE_SECRET_UNAVAILABLE', 503); }
      if (sample.sourceId !== source.id || sample.secretId !== source.secretId || sample.rowCount !== source.binding.rowCount
        || JSON.stringify(sample.columns) !== JSON.stringify(source.binding.columns) || !Array.isArray(sample.rows)
        || sample.rows.length !== Math.min(source.binding.rowCount!, PREP_JOIN_SAMPLE_LIMIT + 1)) sourceError('SOURCE_SECRET_UNAVAILABLE', 503);
      return { rows: sample.rows };
    }
    try { return JSON.parse(decryptMetadataSecret(String(r.body.ciphertext), this.encryptionKey, context, key)) as unknown; }
    catch { return sourceError('SOURCE_SECRET_UNAVAILABLE', 503); }
  }
  async connectPersonal(context: TenantContext, id: string, raw: unknown, probe: Probe, signal?: AbortSignal) {
    const revisions = await this.personalCapability(context);
    const settings = connectionSettings(raw);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) sourceError('PERSONAL_SETTINGS_INVALID');
    const key = this.key(context, 'source', id);
    // Refuse known collisions before even a zero-row statement can start compute.
    try {
      await this.metadata.get(context, key);
      sourceError('METADATA_CONFLICT', 409);
    } catch (error) {
      if (!(error instanceof MetadataError && error.code === 'RESOURCE_NOT_FOUND')) throw error;
    }
    const columns = await probe(settings, revisions);
    const secretId = randomUUID(), target = bindingTarget(context, id, secretId, settings, columns);
    const { connectorId } = settings;
    const body = sourceBody({ binding: { version: connectorId === 'snowflake' ? 6 : 7, connectorId, state: 'active', columns, target },
      secretId, policy: { rowLevel: false, rowRules: [] } });
    await this.capability(context, 'build');
    if (signal?.aborted) sourceError('EXECUTION_CANCELLED', 409);
    await this.metadata.batch(context, [
      { key: this.key(context, 'secret', secretId), body: this.seal(context, secretId, settings), expectedVersion: 0 },
      { key, body: json(body), expectedVersion: 0 },
    ], revisions);
    return this.summary({ ...body, id, version: 1 });
  }
  async create(context: TenantContext, id: string, raw: unknown, parse: UploadParser = parseUpload, signal?: AbortSignal): Promise<ReturnType<HostedSources['summary']>> {
    await this.capability(context, 'build'); identifier(id);
    const { connectorId } = object(raw);
    if (isWarehouse(connectorId)) {
      const r = object(raw, ['connectorId', 'grantId', 'policy']);
      const binding = this.warehouses.binding(context, connectorId, identifier(r.grantId));
      const body = sourceBody({ binding, policy: r.policy });
      await this.metadata.put(context, this.key(context, 'source', id), json(body), 0);
      return this.summary({ ...body, id, version: 1 });
    }
    if (connectorId === 's3') return this.createS3(context, id, raw, parse, signal);
    const r = object(structuredClone(raw), ['connectorId', 'endpointId', 'schema', 'table', 'columns', 'credentials', 'policy']);
    if (!isQueryConnectorId(r.connectorId)) sourceError('SOURCE_CONNECTOR_UNSUPPORTED');
    this.endpoint(identifier(r.endpointId), r.connectorId);
    const secretId = randomUUID();
    const body = sourceBody({ binding: { version: 3, connectorId: r.connectorId, state: 'active', endpointId: r.endpointId, schema: r.schema, table: r.table, columns: r.columns }, secretId, policy: r.policy });
    const secret = this.seal(context, secretId, sourceCredentials(r.credentials));
    await this.metadata.batch(context, [
      { key: this.key(context, 'secret', secretId), body: secret, expectedVersion: 0 },
      { key: this.key(context, 'source', id), body: json(body), expectedVersion: 0 },
    ]);
    return this.summary({ ...body, id, version: 1 });
  }
  async browseS3(context: TenantContext, raw: unknown, signal?: AbortSignal) {
    await this.capability(context, 'build');
    const r = object(raw, ['config']), config = permittedS3Config(r.config, this.s3, context);
    return listS3Objects(config, { ...this.s3, signal });
  }
  private async createS3(context: TenantContext, id: string, raw: unknown, parse: UploadParser, signal?: AbortSignal): Promise<ReturnType<HostedSources['summary']>> {
    const r = object(structuredClone(raw), ['connectorId', 'config', 'fileConfig', 'columns', 'expiresAt', 'policy']);
    const config = permittedS3Config(r.config, this.s3, context);
    if (typeof r.expiresAt !== 'string' || !Number.isFinite(Date.parse(r.expiresAt)) || new Date(r.expiresAt).toISOString() !== r.expiresAt || Date.parse(r.expiresAt) <= this.clock()) sourceError('UPLOAD_EXPIRY_REQUIRED');
    if (r.policy === undefined) sourceError('SOURCE_POLICY_REQUIRED', 403);
    object(r.policy, ['rowLevel', 'rowRules', 'columnGrants', 'protectedColumns']);
    const revisions = await this.metadata.revisions(context);
    const request = await readS3Upload(config, r.fileConfig, { ...this.s3, signal });
    const parsed = await parse({ ...request, ...(r.columns === undefined ? {} : { columns: r.columns as UploadColumn[] }) });
    await this.capability(context, 'build'); await this.metadata.assertRevisions(context, revisions);
    if (Date.parse(r.expiresAt) <= this.clock()) sourceError('UPLOAD_EXPIRED', 403);
    const secretId = randomUUID();
    const body = sourceBody({ binding: { version: 3, connectorId: 's3', s3Config: config, state: 'active', columns: parsed.columns, rowCount: parsed.rows.length, expiresAt: r.expiresAt }, secretId, policy: r.policy });
    if (signal?.aborted) sourceError('EXECUTION_CANCELLED', 409);
    await this.metadata.batch(context, [
      { key: this.key(context, 'secret', secretId), body: this.seal(context, secretId, { rows: parsed.rows }), expectedVersion: 0 },
      { key: this.key(context, 'secret', secretId + '_sample'), body: this.seal(context, secretId + '_sample', { sourceId: id, secretId, columns: parsed.columns, rowCount: parsed.rows.length, rows: parsed.rows.slice(0, PREP_JOIN_SAMPLE_LIMIT + 1) }), expectedVersion: 0 },
      { key: this.key(context, 'source', id), body: json(body), expectedVersion: 0 },
    ]);
    return this.summary({ ...body, id, version: 1 });
  }
  async upload(context: TenantContext, raw: unknown, parse: UploadParser = parseUpload): Promise<ReturnType<HostedSources['summary']>> {
    await this.capability(context, 'build');
    const r = object(structuredClone(raw), ['config', 'base64', 'columns', 'expiresAt', 'policy', 'name']);
    if (typeof r.expiresAt !== 'string' || !Number.isFinite(Date.parse(r.expiresAt)) || Date.parse(r.expiresAt) <= this.clock()) sourceError('UPLOAD_EXPIRY_REQUIRED');
    if (typeof r.base64 !== 'string' || !r.base64 || r.base64.length > 12 * 1024 * 1024 || Buffer.from(r.base64, 'base64').toString('base64') !== r.base64) sourceError('INVALID_UPLOAD');
    const parsed = await parse({ config: r.config, data: Buffer.from(r.base64, 'base64'), ...(r.columns === undefined ? {} : { columns: r.columns as UploadColumn[] }) });
    const { source, edits } = fileUploadResources(context, this.encryptionKey, parsed, r.expiresAt, r.policy, r.name);
    await this.metadata.batch(context, edits);
    return this.summary(source);
  }
  async bind(context: TenantContext, id: string, raw: unknown): Promise<void> {
    await this.capability(context, 'build');
    const r = object(structuredClone(raw), ['expectedVersion', 'endpointId', 'schema', 'table', 'columns', 'policy']), source = await this.get(context, id);
    const binding = { ...source.binding };
    for (const k of ['endpointId', 'schema', 'table', 'columns'] as const) if (r[k] !== undefined) {
      if (binding.version !== 3 || !isQueryConnectorId(binding.connectorId)) sourceError('SOURCE_BINDING_IMMUTABLE');
      Object.assign(binding, { [k]: r[k] });
    }
    if (binding.endpointId) this.endpoint(binding.endpointId, binding.connectorId);
    const body = sourceBody({ binding, secretId: source.secretId, policy: r.policy === undefined ? source.policy : sourcePolicy(r.policy, binding.columns) });
    await this.metadata.put(context, this.key(context, 'source', id), json(body), r.expectedVersion as number);
  }
  async rotate(context: TenantContext, id: string, raw: unknown, probe?: Probe, signal?: AbortSignal): Promise<number | void> {
    const revisions = await this.capability(context, 'build');
    const source = await this.get(context, id);
    if (isPersonalVersion(source.binding.version)) {
      if (!probe || !source.secretId) sourceError('SOURCE_ROTATION_UNSUPPORTED');
      const r = object(raw, ['expectedVersion', 'credentials', 'allowBillableReads']);
      if (r.allowBillableReads !== true) sourceError('PERSONAL_CONSENT_REQUIRED');
      if (r.expectedVersion !== source.version) sourceError('METADATA_CONFLICT', 409);
      const secretId = source.secretId, key = this.key(context, 'secret', secretId);
      const secret = await this.metadata.get(context, key);
      const settings = replacementSettings(context, source, await this.payload(context, source), r.credentials);
      const columns = await probe(settings, revisions);
      if (columns.length !== source.binding.columns.length || columns.some((c, i) =>
        c.name !== source.binding.columns[i]!.name || c.type !== source.binding.columns[i]!.type))
        sourceError('SOURCE_BINDING_CHANGED', 409);
      const target = bindingTarget(context, id, secretId, settings, columns);
      const body = sourceBody({ binding: { ...source.binding, target }, policy: source.policy, secretId });
      await this.personalCapability(context);
      if (signal?.aborted) sourceError('EXECUTION_CANCELLED', 409);
      await this.metadata.batch(context, [
        { key, body: this.seal(context, secretId, settings), expectedVersion: secret.version },
        { key: this.key(context, 'source', id), body: json(body), expectedVersion: source.version },
      ], revisions);
      return source.version + 1;
    }
    const r = object(structuredClone(raw), ['expectedVersion', 'credentials']);
    if (!isQueryConnectorId(source.binding.connectorId) || !source.secretId) sourceError('SOURCE_ROTATION_UNSUPPORTED');
    const key = this.key(context, 'secret', source.secretId), secret = await this.metadata.get(context, key);
    await this.metadata.batch(context, [
      { key, body: this.seal(context, source.secretId, sourceCredentials(r.credentials)), expectedVersion: secret.version },
      { key: this.key(context, 'source', id), body: json({ binding: source.binding, policy: source.policy, secretId: source.secretId }), expectedVersion: r.expectedVersion as number },
    ]);
  }
  private async secretRemovals(context: TenantContext, source: HostedSource): Promise<MetadataEdit[]> {
    if (!source.secretId) return [];
    const key = this.key(context, 'secret', source.secretId);
    const secret = await this.metadata.get(context, key);
    const edits: MetadataEdit[] = [{ key, expectedVersion: secret.version, body: null }];
    if (source.binding.connectorId === 'file' || source.binding.connectorId === 's3') {
      const sampleKey = this.key(context, 'secret', source.secretId + '_sample');
      try {
        const sample = await this.metadata.get(context, sampleKey);
        edits.push({ key: sampleKey, expectedVersion: sample.version, body: null });
      } catch (error) {
        // Older uploads have no separate sample.
        if (!(error instanceof MetadataError && error.code === 'RESOURCE_NOT_FOUND')) throw error;
      }
    }
    return edits;
  }
  async dismissExpired(context: TenantContext, id: string, expectedVersion: number): Promise<void> {
    await this.capability(context, 'build');
    const source = await this.stored(context, id);
    const { connectorId, state, expiresAt } = source.binding;
    if ((connectorId !== 'file' && connectorId !== 's3') ||
        (state !== 'expired' && !(expiresAt && Date.parse(expiresAt) <= this.clock()))) sourceError('SOURCE_NOT_EXPIRED', 409);
    if (expectedVersion !== source.version) sourceError('METADATA_CONFLICT', 409);
    await this.metadata.batch(context, [
      { key: this.key(context, 'source', id), expectedVersion, body: null },
      ...await this.secretRemovals(context, source),
    ]);
  }
  async retire(context: TenantContext, id: string, expectedVersion: number, expectedRevisions?: Revisions, receipt?: RetryCommit): Promise<void> {
    await this.capability(context, 'build');
    const source = await this.stored(context, id);
    // The caller's checked revisions and idempotency receipt ride the same
    // batch transaction (#462, following the #430 pattern): a concurrent
    // change or a receipt-capacity failure aborts the retirement instead of
    // committing a destructive write whose caller is told it failed.
    await this.metadata.batch(context, [
      { key: this.key(context, 'source', id), expectedVersion, body: json({ binding: { ...source.binding, state: 'retired' }, policy: source.policy }) },
      ...await this.secretRemovals(context, source),
    ], expectedRevisions, receipt);
  }
}
