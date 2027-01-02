import { randomUUID } from 'node:crypto';
import { inputPolicy, type DashboardUse } from './dashboard-inputs.js';
import { intersectSecurity } from './digest-admission.js';
import { datasetSecurity, type DatasetSecurity } from './embed-content.js';
import { claimedAppSession, isEmbedContext } from './embed-sessions.js';
import type { PreparedTags } from './prepared-tags.js';
import { artifactScalar } from '@opensight/query-engine';
import { PREP_JOIN_SAMPLE_LIMIT, PrepJoinBudget } from '@opensight/query-engine';
import { prepFail } from '@opensight/bundle-parser/prep';
import { StoredTableFiles } from './stored-tables.js';
import { disabledAnalytics, rowCountBucket } from './analytics.js';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { TenantBudgets, type WorkScope } from './budgets.js';
import { HostedCache, type HostedCacheAdapter } from './hosted-cache.js';
import { containedWork, wireTable, type TableResult, type QueryResult } from './contained-work.js';
import { resolveSecurity, resolveSourceRead, planSourceRead, planPreparedQuery, streamSourcePostgres, streamSourceMySql, streamSourceRedshift,
  type SecurityContext, type RowPredicate, type SourceRead, type PrepReadLimits, type PrepSink, type ExecutionControl, type PrepSource, type InteractiveQuery } from '@opensight/query-engine';
import { HostedSources, type HostedSource, type UploadParser } from './hosted-sources.js';
import type { Probe } from './personal-sources.js';
import { sourceBody, boundColumns, isPersonalId, isPersonalVersion, isQueryConnectorId, isWarehouse, sourceCredentials, sourceError } from './source-schema.js';
import { type TenantContext, type Revisions } from './metadata.js';
import { object } from './metadata-resources.js';
import { BlazeTable } from './blaze.js';
import { validateQuery } from './query.js';
import { MetadataError } from './metadata-db.js';
import type { ManifestDefinition } from './manifests.js';

export type DataPath = 'discovery' | 'query' | 'preview' | 'output' | 'ai' | 'prep';
type SourcePrincipals = Awaited<ReturnType<HostedSources['metadata']['sourcePrincipals']>>;
function catalogFields({ version, binding: { connectorId, name, expiresAt } }: HostedSource) {
  return { version, connectorId, ...(name ? { name } : {}), ...(expiresAt ? { expiresAt } : {}) };
}
export interface Admission {
  promoted?: { use: DashboardUse; stamp: string };
  source: HostedSource; security: SecurityContext; physical: PrepSource;
  tenantPredicate?: RowPredicate; deniedColumns: string[]; revisions: Revisions;
}
export interface HostedWorkRequest { claim: ManifestDefinition; definitions: ManifestDefinition[] }
export interface HostedWorkAdapter {
  run<T>(context: TenantContext, refresh: boolean, revisions: Revisions, admissions: readonly Admission[], request: HostedWorkRequest | undefined, work: () => Promise<T>, operationId?: string): Promise<T>;
}
/** Every hosted data path enters here, before payload/connector/cache I/O. */
export class HostedData {
  readonly cache?: HostedCacheAdapter;
  storedFiles = new StoredTableFiles();
  // Only the request/job owner supplies an identity. Independent work without a
  // request scope gets a fresh admission, even when the caller reuses a context.
  private readonly computeOperations = new WeakMap<TenantContext, string>();
  private readonly verifiers = new WeakMap<TenantContext, () => Promise<void>>();
  private readonly publicationChecks = new WeakMap<TenantContext, () => Promise<void>>();
  private readonly signals = new WeakMap<TenantContext, AbortSignal>();
  private readonly admitted = new WeakMap<TenantContext, Set<Admission>>();
  signal(context: TenantContext): AbortSignal | undefined { return this.signals.get(context); }
  begin(context: TenantContext, signal?: AbortSignal, verify?: () => Promise<void>, beforePublication?: () => Promise<void>, operationId?: string): void {
    if (verify) this.verifiers.set(context, verify);
    if (beforePublication) this.publicationChecks.set(context, beforePublication);
    this.admitted.set(context, new Set());
    if (signal) this.signals.set(context, signal);
    // Multi-step reads (e.g. several visuals in one export) share one admission.
    // ServerlessWork already owns one attempt ID for the invocation.
    if (operationId !== undefined || !this.durableWork) this.computeOperations.set(context, operationId ?? randomUUID());
    else this.computeOperations.delete(context);
  }
  async publication(context: TenantContext, revisions: Revisions): Promise<void> { await this.finish(context, [...this.admitted.get(context) ?? []], revisions); }
  constructor(readonly sources: HostedSources, private readonly postgres = streamSourcePostgres, readonly budgets?: TenantBudgets, cache?: HostedCacheAdapter,
    private readonly durableWork?: HostedWorkAdapter, readonly analytics = disabledAnalytics, private readonly mysql = streamSourceMySql, private readonly redshift = streamSourceRedshift) { this.cache = cache ?? (budgets ? new HostedCache(budgets) : undefined); }
  scope(context: TenantContext): WorkScope {
    this.sources.metadata.assertContext(context);
    if (!this.budgets) throw new MetadataError('BUDGET_MIGRATION_REQUIRED', 503);
    return this.budgets.current(context);
  }
  limits(context: TenantContext) {
    this.sources.metadata.assertContext(context);
    const l = this.budgets?.limits(context.tenantId);
    if (!l) throw new MetadataError('BUDGET_MIGRATION_REQUIRED', 503);
    return { maxRows: l.sourceRows, cellChars: l.cellChars, datasetBytes: l.workingBytes, maxBytes: l.cacheBytes };
  }
  async work<T>(context: TenantContext, refresh: boolean, admissions: readonly Admission[], run: () => Promise<T>, revisions?: Revisions, request?: HostedWorkRequest): Promise<T> {
    if (!this.budgets) throw new MetadataError('BUDGET_MIGRATION_REQUIRED', 503);
    const operationId = this.computeOperations.get(context);
    const local = () => this.budgets!.run(context, refresh, async () => { await this.verifiers.get(context)?.(); await this.finish(context, admissions, revisions); }, async () => {
      // Durable admission owns the transaction, including any refresh claim.
      if (!this.durableWork) await this.sources.metadata.usage?.consume(this.sources.metadata, context, 'computeAttempts', operationId);
      const result = await run(); const scope = this.scope(context);
      if (Buffer.byteLength(JSON.stringify(result)) > scope.limits.resultBytes) throw new MetadataError('TENANT_BUDGET_EXCEEDED', 429);
      scope.check(); return result;
    }, this.signals.get(context));
    if (!this.durableWork) return local();
    return this.durableWork.run(context, refresh, revisions ?? admissions[0]?.revisions ?? await this.sources.metadata.revisions(context),
      admissions, request, local, operationId);
  }
  sink(context: TenantContext, table: BlazeTable, source = false) {
    const scope = this.scope(context);
    return {
      start: (columns: Parameters<BlazeTable['start']>[0]) => { scope.check(); const bytes = table.bytes; table.start(columns); scope.memory(table.bytes - bytes + 256); },
      row: (values: Parameters<BlazeTable['row']>[0]) => { scope.check(); if (source) scope.rows(1); const bytes = table.bytes; table.row(values); scope.memory(table.bytes - bytes); },
      oversized: (): never => table.oversized(),
    };
  }
  async computeQuery(context: TenantContext, table: BlazeTable, query: InteractiveQuery) {
    const scope = this.scope(context);
    const source: PrepSource = { id: 'result', connectorId: 'file', table: 'result', columns: table.columns, security: 'unrestricted' };
    return containedWork<QueryResult>(scope, { kind: 'query', table: await wireTable(scope, table, source), query }, this.limits(context));
  }
  async upload(context: TenantContext, input: unknown) {
    return this.ingestFile(context, parse => this.sources.upload(context, input, parse));
  }
  private async ingestFile(context: TenantContext, ingest: (parse: UploadParser) => Promise<ReturnType<HostedSources['summary']>>) {
    await this.sources.capability(context, 'build');
    if (!this.budgets) throw new MetadataError('BUDGET_MIGRATION_REQUIRED', 503);
    // Upload commits invalidate its own revision-bound session; verify before the atomic write.
    let committed = false;
    return this.budgets.run(context, false, async () => {
      await this.sources.capability(context, 'build'); if (!committed) await this.verifiers.get(context)?.();
    }, async () => {
      const result = await ingest(async request => {
        const scope = this.scope(context); scope.memory(request.data.byteLength);
        const parsed = await containedWork<TableResult>(scope, { kind: 'upload', request }, this.limits(context));
        scope.rows(parsed.rows.length); scope.memory(Buffer.byteLength(JSON.stringify(parsed)));
        await this.verifiers.get(context)?.(); scope.check(); return parsed;
      });
      committed = true;
      this.analytics.track(context, { name: 'dataset_uploaded', props: { sourceType: 'file', rowCountBucket: rowCountBucket(result.rowCount!) } });
      return result;
    }, this.signals.get(context));
  }
  async browseS3(context: TenantContext, raw: unknown) {
    await this.sources.capability(context, 'build');
    return this.work(context, false, [], () => this.sources.browseS3(context, raw, this.scope(context).signal), await this.sources.metadata.revisions(context));
  }
  private personalControl(context: TenantContext) {
    const scope = this.scope(context);
    return { signal: scope.signal, executionMs: scope.limits.executionMs, check: () => scope.check() };
  }
  async browsePersonal(context: TenantContext, id: string, raw: unknown) {
    const revisions = await this.sources.personalCapability(context);
    const { phase, connection, allowBillableReads } = object(raw, ['phase', 'connection', 'allowBillableReads']);
    if (allowBillableReads !== true) sourceError('PERSONAL_CONSENT_REQUIRED');
    if (!isPersonalId(id) || phase !== 'test' && phase !== 'databases' && phase !== 'schemas' && phase !== 'tables')
      sourceError('PERSONAL_SETTINGS_INVALID');
    const settings = structuredClone(object(connection));
    return this.work(context, false, [], async () => {
      const result = await this.sources.personal.browse(id, settings, phase, this.personalControl(context));
      if (result.items.length > 200 || phase === 'test' && result.items.length) sourceError('PERSONAL_SETTINGS_INVALID');
      return { items: result.items.map(({ name, kind }) => ({ name, ...(kind ? { kind } : {}) })), truncated: result.truncated };
    }, revisions);
  }
  private probe(context: TenantContext): Probe {
    return async (settings, revisions) => {
      // End the budgeted admission before the write advances configuration.
      const columns = await this.work(context, false, [], () =>
        this.sources.personal.discover(settings, this.personalControl(context)), revisions);
      await this.verifiers.get(context)?.();
      return columns;
    };
  }
  async rotateSource(context: TenantContext, id: string, raw: unknown) {
    const version = await this.sources.rotate(context, id, raw, this.probe(context), this.signal(context));
    return { updated: true, ...(version ? { version } : {}) };
  }
  /** Registering a live database source is the connection point for #179.
   * File uploads emit `dataset_uploaded` instead and never this event. */
  async createSource(context: TenantContext, id: string, raw: unknown) {
    const input = object(raw);
    if (isPersonalId(input.connectorId) && Object.hasOwn(input, 'connection'))
      return this.sources.connectPersonal(context, id, input, this.probe(context), this.signal(context));
    if (input.connectorId === 's3') return this.ingestFile(context, parse => this.sources.create(context, id, raw, parse, this.scope(context).signal));
    const result = await this.sources.create(context, id, raw);
    if (isQueryConnectorId(result.connectorId)) this.analytics.track(context, { name: 'data_source_connected', props: { sourceType: result.connectorId } });
    return result;
  }
  async admit(context: TenantContext, id: string, path: DataPath, binding?: DatasetSecurity | PreparedTags, use?: DashboardUse): Promise<Admission> {
    const principals = await this.sources.metadata.sourcePrincipals(context, path === 'ai' ? 'ai' : path === 'prep' ? 'build' : 'view');
    const admission = await this.resolveAdmission(context, id, path, principals, () => this.sources.stored(context, id), binding, use);
    await this.finish(context, [admission]);
    this.admitted.get(context)?.add(admission);
    return admission;
  }
  private async resolveAdmission(context: TenantContext, id: string, path: DataPath, { users, groups, revisions }: SourcePrincipals,
    load: () => Promise<HostedSource>, binding?: DatasetSecurity | PreparedTags, use?: DashboardUse): Promise<Admission> {
    const session = claimedAppSession(context);
    // A prepared rule binds the output schema, which may rename or derive
    // columns. Never substitute it for any of the source's own policies.
    const dataset = binding && 'definition' in binding ? binding : undefined;
    if (session && !dataset && !(binding && 'security' in binding && binding.security.policy.rowLevel
      && (path === 'prep' || path === 'query'))) sourceError('EMBED_TAG_CONFIGURATION_REQUIRED', 403);
    if (use && (path !== 'query' || dataset)) sourceError('SOURCE_ACCESS_DENIED', 403);
    const shared = use && await this.sources.metadata.dashboardInput(context, use, id);
    const source = shared ? { ...sourceBody(shared.source.body), id, version: shared.source.version } : await load();
    this.sources.active(source, context);
    const b = source.binding;
    const endpoint = b.endpointId ? this.sources.endpoint(b.endpointId) : undefined;
    const tenantColumn = b.version === 5 ? this.sources.warehouses.check(context, b) : endpoint?.tenantColumn;
    const tenantPredicate: RowPredicate | undefined = tenantColumn ? { column: tenantColumn, operator: 'eq', value: context.tenantId } : undefined;
    const protectedData = !!shared || source.policy.rowLevel || !!source.policy.protectedColumns?.length || !!tenantPredicate;
    if (path === 'prep' && protectedData) sourceError('PREP_SECURITY_REJECTED', 403);
    let security: SecurityContext = { namespaceId: context.namespaceId, userId: context.userId, users, groups,
      policy: { ...source.policy, namespaceId: context.namespaceId, dataSetArn: `urn:opensight:source:${source.id}` } };
    const columns = boundColumns(b.columns);
    if (dataset) security = datasetSecurity(security, columns, { ...dataset, grant: session ?? dataset.grant });
    if (shared) {
      // Intersect both the physical policy and every applicable user/group
      // grant. Never combine one grant's wider columns with another's rows.
      const arn = security.policy.dataSetArn;
      const policies = shared.grants.map(g => {
        if (g.stamp !== shared.grants[0]!.stamp) sourceError('SOURCE_ACCESS_DENIED', 403);
        return resolveSecurity({ ...security, policy: { ...inputPolicy(g, id, source), namespaceId: context.namespaceId, dataSetArn: arn } }, columns, arn);
      });
      security = intersectSecurity(security, [resolveSecurity(security, columns, arn), ...policies], 'dashboard-input');
    }
    const resolved = resolveSecurity(security, columns, security.policy.dataSetArn);
    const physical: PrepSource = { id, connectorId: b.connectorId === 's3' ? 'file' : b.connectorId, columns: b.columns, table: b.table ?? 'source_rows', ...(b.schema ? { schema: b.schema } : {}), security: protectedData ? 'protected' : 'unrestricted' };
    const admission: Admission = { source, security, physical,
      ...(shared && use ? { promoted: { use, stamp: shared.grants[0]!.stamp } } : {}), ...(tenantPredicate ? { tenantPredicate } : {}), deniedColumns: resolved.deniedColumns, revisions };
    // Validate the immutable predicate even on schema/discovery paths.
    this.plan(context, this.read(admission));
    return admission;
  }
  async finish(context: TenantContext, admissions: readonly Admission[], expected?: Revisions): Promise<void> {
    const stamp = expected ?? admissions[0]?.revisions;
    if (stamp) await this.sources.metadata.assertRevisions(context, stamp, admissions.map(a => a.revisions));
    for (const a of admissions) this.sources.active(a.source, context);
    await this.cache?.verify?.();
    await this.publicationChecks.get(context)?.();
  }
  read(a: Admission, columns = a.physical.columns.filter(c => !a.deniedColumns.includes(c.name)).map(c => c.name)): SourceRead {
    return { source: a.physical, security: a.security, columns, ...(a.tenantPredicate ? { tenantPredicate: a.tenantPredicate } : {}) };
  }
  private plan(context: TenantContext, read: SourceRead) {
    const id = read.source.connectorId;
    if (isWarehouse(id)) return resolveSourceRead(read);
    return planSourceRead(read, this.limits(context), id === 'redshift-manual' ? 'redshift' : id === 'postgresql' ? 'postgres' : id === 'mysql' || id === 'mariadb' ? 'mysql' : 'duckdb',
      { mysqlVariant: id === 'mariadb' ? 'mariadb' : 'mysql' });
  }
  private async reader(context: TenantContext, a: Admission) {
    const binding = a.source.binding, id = binding.connectorId;
    type Reader = (read: SourceRead, limits: PrepReadLimits, sink: PrepSink, control?: ExecutionControl) => Promise<void>;
    if (isPersonalVersion(binding.version)) {
      const reader = this.sources.personal.reader(context, a.source, await this.sources.payload(context, a.source));
      await this.finish(context, [a]);
      return reader;
    }
    if (isWarehouse(id)) {
      await this.finish(context, [a]);
      const reader: Reader = (read, ...args) => this.sources.warehouses.stream(context, binding, read, ...args);
      return reader;
    }
    if (!isQueryConnectorId(id)) sourceError('SOURCE_CONNECTOR_UNSUPPORTED');
    const connection = await this.connection(context, a);
    const driver = id === 'redshift-manual' ? this.redshift : id === 'postgresql' ? this.postgres : this.mysql;
    const reader: Reader = (read, ...args) => driver(read, connection, ...args);
    return reader;
  }
  async discover(context: TenantContext, path: 'discovery' | 'ai' = 'discovery') {
    const principals = await this.sources.metadata.sourcePrincipals(context, path === 'ai' ? 'ai' : 'view');
    const admissions: Admission[] = [];
    const results = [];
    for (const { id, personal, load } of await this.sources.catalog(context)) {
      if (personal && (isEmbedContext(context) || context.delegated)) continue;
      try {
        const a = await this.resolveAdmission(context, id, path, principals, load);
        admissions.push(a);
        results.push({ id, ...catalogFields(a.source), available: true, ...(personal ? { personal: true } : {}),
          columns: a.physical.columns.filter(c => !a.deniedColumns.includes(c.name)) });
      } catch (error) {
        if (!(error instanceof MetadataError) && !(error instanceof Error && 'code' in error)) throw error;
        const code = String((error as { code: unknown }).code);
        if (personal && code === 'SOURCE_ACCESS_DENIED') continue;
        if (!['SOURCE_RETIRED', 'UPLOAD_EXPIRED', 'ROW_ACCESS_DENIED', 'SOURCE_POLICY_REQUIRED', 'EMBED_TAG_CONFIGURATION_REQUIRED', 'SOURCE_ENDPOINT_DENIED', 'SOURCE_MIGRATION_REQUIRED'].includes(code)) throw error;
        // Reuse the owner-scoped listing. A legacy or unreadable binding may
        // have caused the denial itself, so preserve the original error.
        let source: HostedSource | undefined;
        try { source = await load(); } catch { /* No display metadata available. */ }
        results.push({ id, ...(source ? catalogFields(source) : {}), available: false, columns: [], errorCode: code });
      }
    }
    // Recheck the snapshot even when every source was hidden or unavailable.
    await this.finish(context, admissions, principals.revisions);
    for (const a of admissions) this.admitted.get(context)?.add(a);
    return results;
  }
  async schema(context: TenantContext, id: string, path: 'discovery' | 'ai' = 'discovery') {
    const a = await this.admit(context, id, path);
    const result = { id, version: a.source.version, connectorId: a.source.binding.connectorId, columns: a.physical.columns.filter(c => !a.deniedColumns.includes(c.name)) };
    await this.finish(context, [a]); return result;
  }
  private key(context: TenantContext, id: string): string { return JSON.stringify([context.tenantId, context.namespaceId, context.userId, 'source', id]); }
  private stamp(a: Admission): string { return JSON.stringify([a.source.version, a.revisions]); }
  private async connection(context: TenantContext, a: Admission) {
    const endpoint = this.sources.endpoint(a.source.binding.endpointId!, a.source.binding.connectorId);
    const credentials = sourceCredentials(await this.sources.payload(context, a.source));
    await this.finish(context, [a]);
    return { host: endpoint.host, port: endpoint.port, database: endpoint.database, ssl: endpoint.tls ? { rejectUnauthorized: true as const } : false as const,
      user: credentials.username, password: credentials.password };
  }
  /** Raw leaf snapshots stay internal and owner-scoped; prepared protected snapshots are forbidden. */
  private async raw(context: TenantContext, a: Admission, table: BlazeTable): Promise<void> {
    if (isQueryConnectorId(a.source.binding.connectorId) || isWarehouse(a.source.binding.connectorId)) {
      const raw: SourceRead = { source: a.physical, columns: a.physical.columns.map(c => c.name), security: { ...a.security,
        policy: { namespaceId: context.namespaceId, dataSetArn: a.security.policy.dataSetArn, rowLevel: false, rowRules: [] } }, ...(a.tenantPredicate ? { tenantPredicate: a.tenantPredicate } : {}) };
      const reader = await this.reader(context, a);
      await reader(raw, this.limits(context), this.sink(context, table, true), this.scope(context));
    } else {
      const payload = object(a.promoted ? await this.sources.dashboardPayload(context, a.source, a.promoted.use, a.revisions)
        : await this.sources.payload(context, a.source), ['rows']);
      if (!Array.isArray(payload.rows) || payload.rows.length !== a.source.binding.rowCount) sourceError('SOURCE_PAYLOAD_INVALID', 503);
      await this.finish(context, [a]);
      const sink = this.sink(context, table, true); sink.start(a.source.binding.columns);
      for (const [index, row] of payload.rows.entries()) {
        if (index % 256 === 0) { await yieldTurn(); this.scope(context).check(); }
        if (!Array.isArray(row) || row.length !== table.columns.length || row.some(v => v !== null && !['string', 'number', 'boolean'].includes(typeof v))) sourceError('SOURCE_PAYLOAD_INVALID', 503);
        sink.row(row);
      }
    }
    await this.finish(context, [a]);
  }
  async refresh(context: TenantContext, id: string) {
    await this.sources.capability(context, 'build');
    const a = await this.admit(context, id, 'query'), key = this.key(context, id);
    return this.work(context, true, [a], async () => {
      const scope = this.scope(context);
      await this.cache!.refresh(scope, key, this.stamp(a), async () => {
        const table = new BlazeTable(this.limits(context)); await this.raw(context, a, table);
        await this.finish(context, [a]); scope.check(); return table;
      });
      return { mode: 'BLAZE', state: 'ready' };
    }, a.revisions, { claim: { kind: 'source', id, version: a.source.version }, definitions: [] });
  }
  assertBoundedSample(a: Admission): void {
    if (a.physical.security !== 'unrestricted' || a.tenantPredicate || a.deniedColumns.length) sourceError('PREP_SECURITY_REJECTED', 403);
  }
  /** SQL LIMIT is applied at the source, before any table is staged in the worker. */
  async boundedSample(context: TenantContext, a: Admission, budget: PrepJoinBudget): Promise<BlazeTable> {
    this.assertBoundedSample(a);
    const scope = this.scope(context), read = this.read(a);
    this.plan(context, read); budget.check(); await this.finish(context, [a]);
    const table = new BlazeTable(this.limits(context)), sink = this.sink(context, table, true);
    if (!isQueryConnectorId(a.source.binding.connectorId) && !isWarehouse(a.source.binding.connectorId)) {
      const payload = object(await this.sources.boundedSample(context, a.source), ['rows']); budget.check();
      if (!Array.isArray(payload.rows) || payload.rows.length !== Math.min(a.source.binding.rowCount!, PREP_JOIN_SAMPLE_LIMIT + 1)) sourceError('SOURCE_SECRET_UNAVAILABLE', 503);
      sink.start(a.source.binding.columns);
      for (const row of payload.rows) {
        budget.check();
        if (!Array.isArray(row) || row.length !== table.columns.length) sourceError('SOURCE_SECRET_UNAVAILABLE', 503);
        sink.row(row.map((value, i) => artifactScalar(value, table.columns[i]!)));
      }
      await this.finish(context, [a]); budget.check(); return table;
    }
    const reader = await this.reader(context, a); budget.check();
    await reader(read, { ...this.limits(context), maxRows: PREP_JOIN_SAMPLE_LIMIT, allowProbeRow: true }, {
      ...sink, row: values => {
        budget.check();
        if (table.rowCount >= PREP_JOIN_SAMPLE_LIMIT + 1) prepFail('PREP_EXECUTION_FAILED', '$.joinDiagnostics', 'Source exceeded the bounded sample contract');
        sink.row(values);
      },
    }, { signal: scope.signal, executionMs: budget.remaining() });
    budget.check(); await this.finish(context, [a]); return table;
  }
  /** Run the SQL predicate on a request-local copy. A cache hit may return
   * the very same BlazeTable to viewers with different row permissions. */
  async readMemory(context: TenantContext, table: BlazeTable, read: SourceRead): Promise<BlazeTable> {
    const scope = this.scope(context), limits = this.limits(context);
    const source = { ...read.source, connectorId: 'file', schema: undefined, table: 'source_rows' };
    const computed = await containedWork<TableResult>(scope, { kind: 'source', read, table: await wireTable(scope, table, source) }, limits);
    const result = new BlazeTable(limits), sink = this.sink(context, result);
    sink.start(computed.columns);
    for (const [i, row] of computed.rows.entries()) { if (i % 256 === 0) await yieldTurn(); sink.row(row); }
    return result;
  }
  async table(context: TenantContext, a: Admission, columns: readonly string[], mode: 'DIRECT_QUERY' | 'BLAZE' = 'DIRECT_QUERY', previewRows?: number): Promise<BlazeTable> {
    const scope = this.scope(context);
    if (a.promoted && mode !== 'DIRECT_QUERY') sourceError('SOURCE_ACCESS_DENIED', 403);
    const read = this.read(a, [...columns]);
    this.plan(context, read); // CLS and schema before secret or cache access.
    await this.finish(context, [a]);
    let result: BlazeTable;
    if (mode === 'DIRECT_QUERY' && (isQueryConnectorId(a.source.binding.connectorId) || isWarehouse(a.source.binding.connectorId))) {
      result = new BlazeTable(this.limits(context));
      const reader = await this.reader(context, a);
      const limits = this.limits(context);
      const sample = previewRows && previewRows < limits.maxRows ? { ...limits, maxRows: previewRows, allowProbeRow: true } : limits;
      await reader(read, sample, this.sink(context, result, true), scope);
    } else {
      let table: BlazeTable;
      if (mode === 'BLAZE') {
        table = await this.cache!.read(scope, this.key(context, a.source.id), this.stamp(a)); scope.rows(table.rowCount);
      } else { table = new BlazeTable(this.limits(context)); await this.raw(context, a, table); }
      result = await this.readMemory(context, table, read);
    }
    await this.finish(context, [a]); return result;
  }
  async execute(context: TenantContext, id: string, path: 'query' | 'preview' | 'output', input: unknown) {
    const raw = object(structuredClone(input), path === 'query' ? ['query', 'mode'] : ['columns', 'mode', 'limit']);
    const mode = raw.mode ?? 'DIRECT_QUERY';
    if (mode !== 'DIRECT_QUERY' && mode !== 'BLAZE') sourceError('SOURCE_EXECUTION_INVALID');
    const a = await this.admit(context, id, path);
    let query: InteractiveQuery | undefined;
    if (path === 'query') { query = validateQuery(raw.query); planPreparedQuery(a.physical.columns, query, a.security); }
    const columns = raw.columns === undefined ? this.read(a).columns : raw.columns;
    if (!Array.isArray(columns) || columns.some(c => typeof c !== 'string')) sourceError('SOURCE_COLUMNS_INVALID');
    const requested = raw.limit ?? (path === 'preview' ? Math.min(100, this.limits(context).maxRows) : this.limits(context).maxRows);
    if (!Number.isSafeInteger(requested) || Number(requested) < 1 || Number(requested) > this.limits(context).maxRows) sourceError('SOURCE_LIMIT_INVALID');
    const previewRows = path === 'preview' && isPersonalVersion(a.source.binding.version) ? Math.min(10, Number(requested)) : undefined;
    const limit = previewRows ?? Number(requested);
    this.plan(context, this.read(a, columns as string[]));
    return this.work(context, false, [a], async () => {
      const table = await this.table(context, a, columns as string[], mode, previewRows);
      const result = query ? await this.computeQuery(context, table, query) : { columns: table.columns, rows: table.rows(Number(limit)), rowCount: table.rowCount, truncated: table.rowCount > Number(limit) };
      await this.finish(context, [a]); return result;
    });
  }
}
