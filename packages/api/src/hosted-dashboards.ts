import { expressionFieldNames } from './ai-guard.js';
import { visualBindings } from './visual-bindings.js';
import { metricDefinition } from './metric-consumption.js';
import { planPreparedVisual } from '@opensight/query-engine';
import { MetadataError } from './metadata-db.js';
import { HostedAnalyses } from './hosted-analyses.js';
import { EmbedContent } from './embed-content.js';
import { object, resourceKey, type MetadataResource } from './metadata-resources.js';
import type { DashboardBackend, DashboardChange, DashboardRecord, DashboardVersion } from './dashboard-model.js';
import type { HostedDataRoutes } from './hosted-data-routes.js';
import type { TenantContext, Revisions } from './metadata.js';
import type { AssetGrant } from './organization.js';
import type { JsonObject } from './mapping.js';
import { containedWork, wireTable, type QueryResult } from './contained-work.js';
import type { RetryCommit } from './retry-store.js';
import { startQueryTimer } from './query.js';
import { recordQuery } from './query-watch.js';

export class HostedDashboards implements DashboardBackend {
  readonly analyses: HostedAnalyses;
  private readonly content: EmbedContent;
  private readonly publishedVersions = new WeakMap<DashboardVersion, string>();
  constructor(private readonly routes: HostedDataRoutes, private readonly context: TenantContext, private readonly recheck: () => Promise<void>) {
    this.analyses = new HostedAnalyses(routes, context, recheck); this.content = new EmbedContent(routes.data);
  }
  bindComputeOperation(operationId: string): void {
    this.routes.data.begin(this.context, undefined, this.recheck, undefined, operationId);
  }
  private get metadata() { return this.routes.data.sources.metadata; }
  async authorize(id?: string, mode: 'read' | 'write' | 'admin' = 'read') {
    await this.recheck();
    if (mode === 'write') await this.routes.data.sources.capability(this.context, 'build');
    if (mode === 'admin' && (await this.metadata.get(this.context, { kind: 'user', id: this.context.userId })).body.role !== 'administrator') throw new MetadataError('METADATA_WRITE_FORBIDDEN', 403);
    if (id) await this.content.access(this.context, await this.metadata.get(this.context, { kind: 'dashboard', id }), mode === 'write');
  }
  async list() {
    await this.authorize(); const result: DashboardRecord[] = [];
    for (const asset of await this.metadata.list(this.context, 'dashboard')) {
      if (!asset.body.published) continue;
      try { await this.content.access(this.context, asset); result.push(asset.body.published as DashboardRecord); }
      catch (e) { if (!(e instanceof MetadataError && e.code === 'RESOURCE_NOT_FOUND')) throw e; }
    }
    return result;
  }
  async workspaceDashboardCount() {
    return (await this.metadata.list(this.context, 'dashboard')).filter(a => a.body.published).length;
  }
  async get(id: string) {
    await this.authorize(id);
    const record = (await this.metadata.get(this.context, { kind: 'dashboard', id })).body.published as DashboardRecord | undefined;
    if (!record) throw new MetadataError('RESOURCE_NOT_FOUND', 404);
    for (const version of record.versions) this.publishedVersions.set(version, id);
    return record;
  }
  async accessSnapshot(id: string) { return this.metadata.get(this.context, { kind: 'dashboard', id }); }
  async authorizeRemoved(snapshot: unknown) { await this.authorize(undefined, 'write'); await this.content.access(this.context, snapshot as MetadataResource, true); }
  async revision(id: string) { return (await this.accessSnapshot(id)).version; }
  async grants(id: string) { await this.authorize(id, 'write'); return (await this.accessSnapshot(id)).body.grants as AssetGrant[] | undefined; }
  async change(id: string, change: DashboardChange, stamp: unknown, receipt?: (record: DashboardRecord | null) => RetryCommit) { await this.recheck(); return this.metadata.mutateDashboard(this.context, id, change, stamp as Revisions, receipt); }
  async authorizeQuestion(id: string) { await this.authorize(id); await this.routes.data.sources.capability(this.context, 'ai'); }
  async metricVocabulary(v: DashboardVersion) {
    if (Object.values(v.datasetBindings).length !== 1) return [];
    const ref = Object.values(v.datasetBindings)[0]!;
    const pins = v.revisions?.mode === 'pinned' ? v.revisions : undefined;
    const metrics = await this.metadata.metricVocabulary(this.context, { ...ref, ...(ref.kind === 'prepared-dataset' ? { ownerId: v.bindingOwnerId } : {}) }, pins);
    if (!metrics.length || ref.kind !== 'prepared-dataset' || v.bindingOwnerId === this.context.userId) return metrics;
    // Published metric expressions are also sent to the AI Assistant and dashboard readers.
    // Scope discovery to the same schema as execution, even before promotion.
    const dashboardId = this.publishedVersions.get(v);
    if (!dashboardId) throw new MetadataError('DASHBOARD_DATASET_ACCESS_DENIED', 403);
    try {
      const columns = await this.routes.prep.dashboardSchema(this.context, v.bindingOwnerId, ref.id,
        { dashboardId, version: v.version, ownerId: v.bindingOwnerId, datasetId: ref.id }, pins);
      const allowed = new Set(columns.map(c => c.name));
      return metrics.filter(m => expressionFieldNames(m.expression).every(field => allowed.has(field)));
    } catch (error) {
      if (error instanceof MetadataError && error.code === 'DASHBOARD_DATASET_ACCESS_DENIED') return [];
      throw error;
    }
  }
  /** Schema admission follows the same frozen binding and reader identity as query(). */
  async questionSchema(v: DashboardVersion) {
    const dashboardId = this.publishedVersions.get(v);
    if (!dashboardId) throw new MetadataError('DASHBOARD_DATASET_ACCESS_DENIED', 403);
    await this.authorizeQuestion(dashboardId);
    const entries = Object.entries(v.datasetBindings);
    if (entries.length !== 1) throw new MetadataError('DASHBOARD_DATASET_UNSUPPORTED', 422);
    const [identifier, binding] = entries[0]!;
    if (binding.kind === 'prepared-dataset') {
      const reader = v.bindingOwnerId !== this.context.userId;
      const pins = v.revisions?.mode === 'pinned' ? v.revisions : undefined;
      const use = reader ? { dashboardId, version: v.version, ownerId: v.bindingOwnerId, datasetId: binding.id } : undefined;
      const columns = reader || pins ? await this.routes.prep.dashboardSchema(this.context, v.bindingOwnerId, binding.id, use, pins)
        : (await this.routes.prep.describe(this.context, binding.id)).columns;
      return { columns, deniedColumns: [] };
    }
    return (await this.analyses.resolve({ [identifier]: binding })).get(identifier)!;
  }
  async query(v: DashboardVersion, definition: JsonObject, visualId: string, includeContext = false) {
    const bindings = Object.values(v.datasetBindings);
    if (bindings.length !== 1) throw new MetadataError('DASHBOARD_DATASET_UNSUPPORTED', 422);
    const binding = bindings[0]!, data = this.routes.data, context = this.context;
    const dataSetArn = v.definition.dataSetIdentifierDeclarations[0]!.dataSetArn;
    let metrics: readonly import('@opensight/query-engine').PublishedMetric[] | undefined;
    const pins = v.revisions?.mode === 'pinned' ? v.revisions : undefined;
    const ref = { ...binding, ...(binding.kind === 'prepared-dataset' ? { ownerId: v.bindingOwnerId } : {}) };
    definition = await metricDefinition(definition, { [Object.keys(v.datasetBindings)[0]!]: ref },
      dataset => this.metadata.metricExecution(context, dataset, pins), value => { metrics = value; });
    const analysis = { ResourceType: 'Analysis', AnalysisId: 'published', Name: v.name, Definition: definition };
    const dashboardId = this.publishedVersions.get(v);
    if (binding.kind === 'prepared-dataset') {
      if (v.bindingOwnerId !== context.userId || pins) {
        // Accept only a version read from an authorized durable dashboard in this
        // backend/context; a foreign or fabricated version cannot grant recipe access.
        if (!dashboardId) throw new MetadataError('DASHBOARD_DATASET_ACCESS_DENIED', 403);
        await this.authorize(dashboardId);
        const use = v.bindingOwnerId === context.userId ? undefined : { dashboardId, version: v.version, ownerId: v.bindingOwnerId, datasetId: binding.id };
        return { ...await this.routes.prep.readerDashboardVisual(context, v.bindingOwnerId, binding.id, analysis, visualId, dataSetArn, includeContext, use, pins, dashboardId), ...(metrics ? { metrics } : {}) };
      }
      return { ...await this.routes.prep.dashboardVisual(context, binding.id, analysis, visualId, dataSetArn, includeContext, dashboardId), ...(metrics ? { metrics } : {}) };
    }
    // Follow the frozen binding, and admit as the reader. Never use EmbedSources' delegation.
    const dataset = await this.metadata.get(context, { kind: 'dataset', id: binding.id });
    if (!Array.isArray(dataset.body.sources) || dataset.body.sources.length !== 1) throw new MetadataError('UNRESOLVED_BINDING', 422);
    const source = resourceKey(object(dataset.body.sources[0]) as unknown as Parameters<typeof resourceKey>[0]);
    if (source.kind !== 'source' || source.ownerId !== context.userId) throw new MetadataError('DASHBOARD_DATASET_ACCESS_DENIED', 403);
    const policies = (await this.metadata.list(context, 'policy')).filter(p => p.body.datasetId === binding.id);
    const wire = object(dataset.body.definition), d = object(wire.DataSet ?? wire);
    if (policies.length > 1 || (d.RowLevelPermissionDataSet || d.ColumnLevelPermissionRules) && !policies.length) throw new MetadataError('SOURCE_POLICY_REQUIRED', 403);
    const a = await data.admit(context, source.id, 'query', { definition: wire, policy: policies[0]?.body });
    const plan = planPreparedVisual(a.physical.columns, analysis, visualId, dataSetArn, a.security);
    return data.work(context, false, [a], async () => {
      const scope = data.scope(context), timing = startQueryTimer(scope.queueMs);
      const table = await data.table(context, a, data.read(a).columns);
      const result = await containedWork<QueryResult>(scope, { kind: 'visual', table: await wireTable(scope, table, { ...a.physical, columns: table.columns }), analysis, visualId, dataSetArn }, data.limits(context));
      const measured = timing();
      recordQuery(this.routes.queryWatch, context, {
        surface: dashboardId ? 'dashboard' : 'visual', assetId: dashboardId ?? (v.sourceAnalysisId || binding.id), visualId, datasetId: binding.id,
      }, measured);
      return { ...result, ...measured, ...(metrics ? { metrics } : {}), ...visualBindings(plan, includeContext) };
    });
  }
}
