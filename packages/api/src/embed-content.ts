import { isDeepStrictEqual } from 'node:util';
import { dashboardVersion, type DashboardRecord } from './dashboard-model.js';
import { metricDefinition } from './metric-consumption.js';
import { HostedPrep, type VisualPeriod } from './hosted-prep.js';
import { visualBindings } from './visual-bindings.js';
import { hasCapability, planPreparedVisual, resolveSecurity, type BoundColumn, type RowPredicate, type SecurityContext, type InteractiveQuery, type Role } from '@opensight/query-engine';
import { compileVisual } from '@opensight/web/compiler';
import { containedWork, wireTable, type QueryResult } from './contained-work.js';
import { EmbedSources } from './embed-sources.js';
import type { HostedData } from './hosted-data.js';
import { embedFailure, resourceArn, type SessionGrant } from './embed-sessions.js';
import { identifier, object, type MetadataResource } from './metadata-resources.js';
import type { TenantContext } from './metadata.js';
import { intersectSecurity } from './digest-admission.js';
import type { JsonObject } from './mapping.js';
import { applyEmbedInteractions, embedInteractionState, type EmbedInteractionState, type EmbedControls } from './embed-interactions.js';
import { fullAppLocation, appRole } from './embed-app-profile.js';

export function embedVisuals(raw: unknown) {
  const definition = object(raw);
  if (!Array.isArray(definition.Sheets) || definition.Sheets.length > 256) embedFailure('EMBED_DEFINITION_INVALID', 422);
  const visuals: { id: string; definition: JsonObject; path: string; sheetId: string; sheet: string }[] = [];
  for (const [si, value] of definition.Sheets.entries()) {
    const sheet = object(value);
    if (!Array.isArray(sheet.Visuals)) embedFailure('EMBED_DEFINITION_INVALID', 422);
    for (const [vi, value] of sheet.Visuals.entries()) {
      const visual = object(value);
      if (Object.keys(visual).length !== 1 || visuals.length >= 256) embedFailure('EMBED_DEFINITION_INVALID', 422);
      const id = identifier(object(Object.values(visual)[0]).VisualId);
      if (visuals.some(v => v.id === id)) embedFailure('EMBED_DEFINITION_INVALID', 422);
      visuals.push({ id, definition: visual, sheetId: identifier(sheet.SheetId), sheet: String(sheet.Name ?? sheet.SheetId), path: `Definition.Sheets[${si}].Visuals[${vi}]` });
    }
  }
  return visuals;
}
export function grantAllows(grants: unknown, userId: string, groupIds: ReadonlySet<string>, administrator: boolean, write = false): boolean {
  if (administrator || grants === undefined) return true;
  if (!Array.isArray(grants)) return false;
  return grants.some(value => {
    const g = object(value), p = object(g.principal);
    return (!write || g.role === 'co-owner') && (p.type === 'user' ? p.id === userId : p.type === 'group' && typeof p.id === 'string' && groupIds.has(p.id));
  });
}
interface TagRule { TagKey: string; ColumnName: string; TagMultiValueDelimiter?: string; MatchAllValue?: string }
export interface TagConfiguration { Status: 'ENABLED'; TagRules: TagRule[]; TagRuleConfigurations?: string[][] }

/** Validate the dataset definition independently of the tags supplied by any one viewer. */
export function tagConfiguration(raw: unknown): TagConfiguration {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) embedFailure('EMBED_TAG_CONFIGURATION_REQUIRED', 403);
  const config = object(raw, ['Status', 'TagRules', 'TagRuleConfigurations']);
  if (config.Status !== 'ENABLED' || !Array.isArray(config.TagRules) || !config.TagRules.length || config.TagRules.length > 50) embedFailure('EMBED_TAG_CONFIGURATION_REQUIRED', 403);
  const declared = new Set<string>();
  for (const value of config.TagRules) {
    const r = object(value, ['TagKey', 'ColumnName', 'TagMultiValueDelimiter', 'MatchAllValue']);
    if (typeof r.TagKey !== 'string' || !r.TagKey || r.TagKey.length > 128 || /[\x00-\x1f]/.test(r.TagKey) || declared.has(r.TagKey) || typeof r.ColumnName !== 'string' || !r.ColumnName) embedFailure('EMBED_TAG_CONFIGURATION_REQUIRED', 403);
    declared.add(r.TagKey);
    if (r.MatchAllValue !== undefined && typeof r.MatchAllValue !== 'string' || r.TagMultiValueDelimiter !== undefined && (typeof r.TagMultiValueDelimiter !== 'string' || !r.TagMultiValueDelimiter || r.TagMultiValueDelimiter.length > 10)) embedFailure('EMBED_TAG_CONFIGURATION_REQUIRED', 403);
  }
  const combinations = config.TagRuleConfigurations ?? [[...declared]];
  if (!Array.isArray(combinations) || !combinations.length || combinations.length > 50) embedFailure('EMBED_TAG_CONFIGURATION_REQUIRED', 403);
  for (const group of combinations) {
    if (!Array.isArray(group) || !group.length || group.length > 50 || group.some(k => typeof k !== 'string' || !declared.has(k))) embedFailure('EMBED_TAG_CONFIGURATION_REQUIRED', 403);
  }
  return raw as TagConfiguration;
}

/** Only types with a corresponding row-rule scalar can bind a tag. Boolean
 * columns have a STRING wire type, so check the scalar type as well. */
export function tagColumnType(columns: readonly BoundColumn[], name: string) {
  const column = columns.find(c => c.name === name);
  if (column?.scalarType === 'number' && (column.type === 'INTEGER' || column.type === 'DECIMAL')
    || column?.scalarType === 'string' && column.type === 'STRING'
    || column?.scalarType === 'datetime' && column.type === 'DATETIME') return column.type;
  return embedFailure('EMBED_TAG_CONFIGURATION_REQUIRED', 403);
}

function tagValue(type: BoundColumn['type'] | undefined, text: string): string | number {
  // Keep strings verbatim. validateRowRule checks ISO dates and UTC timestamps.
  if (type !== 'INTEGER' && type !== 'DECIMAL') return text;
  // Check the whole spelling before conversion. Number alone accepts empty
  // fields, whitespace and hex, and can round a fraction to a safe integer.
  const pattern = type === 'INTEGER' ? /^[+-]?\d+$/ : /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
  if (!pattern.test(text)) embedFailure('EMBED_TAG_CONFIGURATION_REQUIRED', 403);
  const value = Number(text);
  // A nonzero mantissa must never underflow into a grant for zero.
  const underflow = value === 0 && /[1-9]/.test(text.split(/[eE]/)[0]!);
  if (!Number.isFinite(value) || underflow || type === 'INTEGER' && !Number.isSafeInteger(value)) embedFailure('EMBED_TAG_CONFIGURATION_REQUIRED', 403);
  return value;
}

/** Resolve immutable issuance tags using the dataset's configured OR-of-AND rule groups.
 * Prepared reads first check group coverage before the output schema is available. */
export function tagSecurity(base: SecurityContext, dataset: JsonObject, tags: Record<string, string>, viewerPolicies?: ReturnType<typeof resolveSecurity>[], columns?: readonly BoundColumn[]): SecurityContext {
  const definition = object(dataset.DataSet ?? dataset), raw = definition.RowLevelPermissionTagConfiguration;
  const required = base.policy.rowLevel || Object.keys(tags).length > 0 || raw !== undefined;
  let predicate: RowPredicate | undefined;
  if (required) {
    const config = tagConfiguration(raw);
    const rules = new Map<string, RowPredicate>();
    for (const r of config.TagRules) {
      const column = r.ColumnName, type = columns && tagColumnType(columns, column);
      const name = r.TagKey, tag = Object.hasOwn(tags, name) ? tags[name] : undefined;
      if (tag === undefined) continue;
      if (typeof tag !== 'string') embedFailure('EMBED_TAG_CONFIGURATION_REQUIRED', 403);
      rules.set(name, tag === r.MatchAllValue ? { any: [{ column, operator: 'is-null' }, { column, operator: 'is-not-null' }] }
        : r.TagMultiValueDelimiter ? { column, operator: 'in', values: tag.split(r.TagMultiValueDelimiter).map(v => tagValue(type, v)) }
        : { column, operator: 'eq', value: tagValue(type, tag) });
    }
    if (Object.keys(tags).some(name => !rules.has(name))) embedFailure('EMBED_TAG_CONFIGURATION_REQUIRED', 403);
    const combinations = config.TagRuleConfigurations ?? [config.TagRules.map(r => r.TagKey)];
    const matches: RowPredicate[] = [], matchedKeys = new Set<string>();
    for (const group of combinations) {
      if (group.every(k => rules.has(k))) {
        matches.push({ all: group.map(k => rules.get(k)!) });
        for (const key of group) matchedKeys.add(key);
      }
    }
    if (!matches.length) embedFailure('ROW_ACCESS_DENIED', 403);
    if (viewerPolicies && Object.keys(tags).some(key => !matchedKeys.has(key))) embedFailure('EMBED_TAG_CONFIGURATION_REQUIRED', 403);
    predicate = { any: matches };
  }
  if (viewerPolicies) return intersectSecurity(base, [...viewerPolicies, { rowPredicate: predicate, deniedColumns: [], protected: !!predicate }], 'embed-intersection');
  const userId = 'anonymous';
  return { namespaceId: base.namespaceId, userId, users: [{ id: userId, namespaceId: base.namespaceId }], groups: [],
    policy: { ...base.policy, rowLevel: !!predicate, rowRules: predicate ? [{ id: 'session-tags', principals: [{ type: 'user', id: userId }], predicate }] : [], columnGrants: [] } };
}
export interface DatasetSecurity {
  definition: JsonObject;
  policy?: JsonObject;
  grant?: Pick<SessionGrant, 'anonymous' | 'tags'>;
}

export function datasetSecurity(base: SecurityContext, columns: BoundColumn[], { definition, policy, grant }: DatasetSecurity): SecurityContext {
  if (grant?.anonymous) {
    const protectedColumns = [...new Set([...base.policy.protectedColumns ?? [], ...(policy?.protectedColumns as string[] | undefined) ?? []])];
    return tagSecurity({ ...base, policy: { ...base.policy, rowLevel: base.policy.rowLevel || policy?.rowLevel === true, protectedColumns } }, definition, grant.tags, undefined, columns);
  }
  const tags = grant?.tags, hasTags = tags !== undefined && Object.keys(tags).length > 0;
  if (!policy && !hasTags) return base;
  const arn = base.policy.dataSetArn, resolved = [resolveSecurity(base, columns, arn)];
  if (policy) {
    const { datasetId: _id, ...datasetPolicy } = policy;
    resolved.push(resolveSecurity({ ...base, policy: { ...datasetPolicy, namespaceId: base.namespaceId, dataSetArn: arn } }, columns, arn));
  }
  return hasTags ? tagSecurity(base, definition, tags, resolved, columns) : intersectSecurity(base, resolved, 'embed-intersection');
}
function hasPreparedBinding(asset: MetadataResource) {
  return Array.isArray(asset.body.datasets) && asset.body.datasets.some(b => object(b).kind === 'prepared-dataset');
}
type VisualGrant = Pick<SessionGrant, 'anonymous' | 'tags' | 'experience' | 'interactionFeatures'>;
export class EmbedContent {
  constructor(readonly data: HostedData, readonly prep = new HostedPrep(data)) {}
  get metadata() { return this.data.sources.metadata; }
  async access(context: TenantContext, resource: MetadataResource, write = false): Promise<void> {
    const user = await this.metadata.get(context, { kind: 'user', id: context.userId });
    if (resource.kind === 'analysis' && !hasCapability(user.body.role as Role, 'build')) embedFailure('EMBED_AUTHOR_REQUIRED', 403);
    const groups = await this.metadata.groupMemberships(context);
    const allowed = (grants: unknown) => grantAllows(grants, context.userId, groups, user.body.role === 'administrator', write);
    if (!allowed(resource.body.grants)) embedFailure('RESOURCE_NOT_FOUND', 404);
    if (resource.body.folderId !== null && resource.body.folderId !== undefined) {
      const folder = await this.metadata.get(context, { kind: 'folder', id: identifier(resource.body.folderId) });
      if (!allowed(folder.body.grants)) embedFailure('RESOURCE_NOT_FOUND', 404);
    }
  }
  async asset(context: TenantContext, kind: 'dashboard' | 'analysis', id: string) {
    const asset = await this.metadata.get(context, { kind, id }); await this.access(context, asset); return asset;
  }
  async dataset(context: TenantContext, id: string) {
    const dataset = await this.metadata.get(context, { kind: 'dataset', id });
    if (!Array.isArray(dataset.body.sources) || dataset.body.sources.length !== 1) embedFailure('EMBED_DATASET_UNSUPPORTED', 422);
    const source = object(dataset.body.sources[0], ['kind', 'id', 'ownerId']);
    if (source.kind !== 'source' || typeof source.ownerId !== 'string') embedFailure('EMBED_SOURCE_UNRESOLVED', 403);
    if (!(this.data.sources instanceof EmbedSources)) embedFailure('EMBED_SOURCE_UNRESOLVED', 403);
    return { dataset, sourceId: await this.data.sources.bindDataset(context, id) };
  }
  async authorize(context: TenantContext, g: SessionGrant): Promise<void> {
    const e = g.experience;
    if (e.kind === 'full-app') {
      if (g.anonymous) embedFailure('EMBED_FEATURE_UNSUPPORTED', 422);
      const route = fullAppLocation(e.landingRoute, true);
      appRole((await this.metadata.get(context, { kind: 'user', id: context.userId })).body.role, route.area);
      if (route.area === 'dashboard' && route.id) await this.asset(context, 'dashboard', route.id);
      if (route.area === 'author' && route.id) await this.asset(context, 'analysis', route.id);
      return;
    }
    if (e.kind === 'console') {
      const user = await this.metadata.get(context, { kind: 'user', id: context.userId });
      if (g.anonymous || !hasCapability(user.body.role as Role, 'build')) embedFailure('EMBED_AUTHOR_REQUIRED', 403);
      if (e.analysisId) await this.asset(context, 'analysis', e.analysisId);
    } else if (e.kind === 'q') await this.dataset(context, e.datasetId);
    else {
      const asset = await this.asset(context, 'dashboard', e.dashboardId), definition = object(asset.body.definition);
      if (e.kind === 'visual' && !embedVisuals(definition.Definition).some(v => v.id === e.visualId && v.sheetId === e.sheetId)) embedFailure('RESOURCE_NOT_FOUND', 404);
      if (g.anonymous && !g.authorizedResources.includes(resourceArn(g.namespaceId, 'dashboard', e.dashboardId))) embedFailure('EMBED_SCOPE_DENIED', 403);
    }
  }
  async admission(context: TenantContext, g: Pick<SessionGrant, 'anonymous' | 'tags'>, datasetId: string) {
    const { dataset, sourceId } = await this.dataset(context, datasetId);
    const policies = (await this.metadata.list(context, 'policy')).filter(p => p.body.datasetId === datasetId);
    if (policies.length > 1) embedFailure('EMBED_DATASET_UNSUPPORTED', 422);
    const policy = policies[0]?.body;
    const definition = object(dataset.body.definition), d = object(definition.DataSet ?? definition);
    if ((d.RowLevelPermissionDataSet || d.ColumnLevelPermissionRules) && !policy) embedFailure('SOURCE_POLICY_REQUIRED', 403);
    return this.data.admit(context, sourceId, 'query', { definition, policy, grant: g });
  }
  async visuals(context: TenantContext, g: Pick<SessionGrant, 'anonymous' | 'tags' | 'experience'>, asset: MetadataResource) {
    return (await this.renderVisuals(context, g, asset)).visuals;
  }
  /** Resolve the same authorized schema for interactions, bookmarks and rendering.
   * Only the legacy branch may use EmbedSources' delegated dataset links. */
  async visualSource(context: TenantContext, g: VisualGrant, asset: MetadataResource) {
    const stored = object(asset.body.definition), definition = object(structuredClone(stored.Definition));
    const declarations = definition.DataSetIdentifierDeclarations, bindings = asset.body.datasets;
    if (!Array.isArray(declarations) || declarations.length !== 1 || !Array.isArray(bindings) || bindings.length !== 1) embedFailure('EMBED_DATASET_UNSUPPORTED', 422);
    const binding = object(bindings[0]), datasetId = identifier(binding.id), declaration = object(declarations[0]);
    const dataSetArn = String(declaration.DataSetArn);
    const analysis = { ResourceType: 'Analysis', AnalysisId: asset.id, Name: String(stored.Name ?? asset.id), Definition: definition };
    const version = asset.body.published ? dashboardVersion(asset.body.published as DashboardRecord) : undefined;
    if (g.anonymous && (version || binding.kind === 'prepared-dataset')) embedFailure('DASHBOARD_ANONYMOUS_UNSUPPORTED', 403);
    if (version) {
      const frozen = Object.values(version.datasetBindings);
      if (frozen.length !== 1 || frozen[0]!.kind !== binding.kind || frozen[0]!.id !== datasetId) embedFailure('DASHBOARD_DATASET_ACCESS_DENIED', 403);
    }
    if (binding.kind === 'prepared-dataset') {
      const e = g.experience;
      if (!version || asset.kind !== 'dashboard' || (e.kind !== 'dashboard' && e.kind !== 'visual') || this.prep.data.sources instanceof EmbedSources)
        embedFailure('EMBED_DATASET_UNSUPPORTED', 422);
      if (e.dashboardId !== asset.id) embedFailure('EMBED_SCOPE_DENIED', 403);
      if (Object.keys(g.tags).length) embedFailure('EMBED_TAG_CONFIGURATION_REQUIRED', 403);
      // An asset passed to visuals() is not authority to run an arbitrary
      // publisher's recipe. Re-read the grant and version in this tenant.
      const reviewed = version.definition.dataSetIdentifierDeclarations[0];
      if (!isDeepStrictEqual(asset, await this.asset(context, 'dashboard', asset.id))
        || binding.ownerId !== version.bindingOwnerId || !isDeepStrictEqual(definition, version.wireDefinition)
        || !reviewed || reviewed.identifier !== declaration.Identifier || reviewed.dataSetArn !== dataSetArn)
        embedFailure('DASHBOARD_DATASET_ACCESS_DENIED', 403);
      const recipe = this.prep.publishedDashboard(context, asset.id, version, datasetId);
      const columns = await recipe.columns();
      const pins = version.revisions?.mode === 'pinned' ? version.revisions : undefined;
      analysis.Definition = await metricDefinition(definition, { [reviewed.identifier]: {
        kind: 'prepared-dataset', id: datasetId, ownerId: version.bindingOwnerId,
      } }, ref => this.metadata.metricExecution(context, ref, pins));
      return { analysis, dataSetArn, recipe, plan: (id: string, period?: VisualPeriod) => planPreparedVisual(columns, analysis, id, dataSetArn, undefined, period) };
    }
    if (binding.kind !== 'dataset') embedFailure('EMBED_DATASET_UNSUPPORTED', 422);
    if (version) {
      const dataset = await this.metadata.get(context, { kind: 'dataset', id: datasetId });
      const sources = dataset.body.sources;
      if (!Array.isArray(sources) || sources.length !== 1 || object(sources[0]).ownerId !== context.userId) embedFailure('DASHBOARD_DATASET_ACCESS_DENIED', 403);
    }
    const a = await this.admission(context, g, datasetId);
    return { a, analysis, dataSetArn, plan: (id: string, period?: VisualPeriod) => planPreparedVisual(a.physical.columns, analysis, id, dataSetArn, a.security, period) };
  }
  private async prepareVisuals(context: TenantContext, g: VisualGrant, asset: MetadataResource, state: EmbedInteractionState) {
    const e = g.experience, stored = object(asset.body.definition);
    const visuals = embedVisuals(stored.Definition).filter(v => e.kind !== 'visual' || v.id === e.visualId && v.sheetId === e.sheetId);
    if (e.kind === 'visual' && !visuals.length) embedFailure('RESOURCE_NOT_FOUND', 404);
    if (!visuals.length && !hasPreparedBinding(asset)) {
      if (Object.values(state).some(values => Object.keys(values).length)) embedFailure('EMBED_STATE_INVALID', 422);
      return undefined;
    }
    const source = await this.visualSource(context, g, asset), definition = source.analysis.Definition;
    const plan = () => visuals.map(v => source.plan(v.id));
    const initialPlans = plan();
    const controls = applyEmbedInteractions(definition, initialPlans, g.interactionFeatures, state, e.kind === 'visual' ? e.sheetId : undefined);
    const plans = Object.keys(state).length ? plan() : initialPlans;
    return { source, visuals, plans, controls };
  }
  /** Validate against the same authorized bindings and re-plan as /content.
   * Saving or fetching selections alone never executes the visual queries. */
  async bookmarkState(context: TenantContext, g: SessionGrant, raw: unknown): Promise<EmbedInteractionState> {
    const e = g.experience;
    if (e.kind !== 'dashboard' && e.kind !== 'visual') embedFailure('EMBED_SCOPE_DENIED', 403);
    const state = embedInteractionState(raw, g.interactionFeatures);
    const actions = g.surface?.actions;
    if (actions?.filtering !== 'visible' && actions?.parameterControls !== 'visible'
      || state.filters && actions?.filtering !== 'visible' || state.parameters && actions?.parameterControls !== 'visible')
      embedFailure('EMBED_FEATURE_DISABLED', 403);
    if (raw === undefined) embedFailure('EMBED_STATE_INVALID', 422);
    let bytes: number;
    try { bytes = Buffer.byteLength(JSON.stringify(state)); } catch { return embedFailure('EMBED_STATE_INVALID', 422); }
    if (bytes > 64 * 1024) embedFailure('EMBED_BOOKMARK_STATE_TOO_LARGE', 413);
    await this.prepareVisuals(context, g, await this.asset(context, 'dashboard', e.dashboardId), state);
    return state;
  }
  private async renderVisuals(context: TenantContext, g: VisualGrant, asset: MetadataResource, state: EmbedInteractionState = {}, includeContext = false) {
    const prepared = await this.prepareVisuals(context, g, asset, state);
    if (!prepared) return { visuals: [], controls: { filters: [], parameters: [] } as EmbedControls };
    const { source: { a, recipe, analysis, dataSetArn }, visuals, plans, controls } = prepared;
    const render = async (query: (id: string) => Promise<QueryResult>) => {
      const result = [];
      let bytes = 2;
      for (const [index, v] of visuals.entries()) {
        const computed = await query(v.id);
        const input = { source: 'api' as const, definition: v.definition, rows: computed.rows, ...visualBindings(plans[index]!, includeContext), path: v.path };
        compileVisual(input);
        const visual = { ...input, id: v.id, sheet: v.sheet, placement: { column: 0, columns: 36, row: index * 6, rows: 6 } };
        // Each prepared query has its own work scope. Bound the combined response too.
        if (recipe) {
          bytes += Buffer.byteLength(JSON.stringify(visual)) + (index ? 1 : 0);
          if (bytes > this.prep.data.budgets!.limits(context.tenantId).resultBytes) embedFailure('TENANT_BUDGET_EXCEEDED', 429);
        }
        result.push(visual);
      }
      return result;
    };
    if (recipe) return { visuals: await render(id => recipe.query(analysis, id, dataSetArn)), controls };
    const rendered = await this.data.work(context, false, [a], async () => {
      const table = await this.data.table(context, a, this.data.read(a).columns);
      const wire = await wireTable(this.data.scope(context), table, { ...a.physical, columns: table.columns });
      return render(visualId => containedWork<QueryResult>(this.data.scope(context), { kind: 'visual', table: wire, analysis, visualId, dataSetArn }, this.data.limits(context)));
    });
    return { visuals: rendered, controls };
  }
  async content(context: TenantContext, g: SessionGrant, raw?: unknown) {
    const e = g.experience;
    if (e.kind === 'full-app') embedFailure('EMBED_SCOPE_DENIED', 403);
    if (raw !== undefined && e.kind !== 'dashboard' && e.kind !== 'visual') embedFailure('EMBED_SCOPE_DENIED', 403);
    const state = embedInteractionState(raw, g.interactionFeatures);
    if (e.kind === 'console') {
      const analyses = [];
      for (const asset of await this.metadata.list(context, 'analysis')) {
        try { await this.access(context, asset); analyses.push({ id: asset.id, name: String(object(asset.body.definition).Name ?? asset.id) }); }
        catch (err) { if (!(err instanceof Error && 'code' in err && err.code === 'RESOURCE_NOT_FOUND')) throw err; }
      }
      const datasets = [];
      for (const d of await this.metadata.list(context, 'dataset')) {
        const refs = d.body.sources;
        if (!Array.isArray(refs) || refs.length !== 1) continue;
        const a = await this.admission(context, g, d.id);
        datasets.push({ id: d.id, columns: a.physical.columns.filter(c => !a.deniedColumns.includes(c.name)) });
      }
      const asset = e.analysisId ? await this.asset(context, 'analysis', e.analysisId) : undefined;
      return { kind: 'console', title: 'Analysis editor', analyses, datasets, ...(asset ? { analysis: asset.body.definition, version: asset.version, datasetId: identifier(object((asset.body.datasets as unknown[])[0]).id), visuals: (await this.renderVisuals(context, g, asset, {}, true)).visuals } : {}) };
    }
    if (e.kind === 'q') {
      const a = await this.admission(context, g, e.datasetId);
      return { kind: 'q', title: 'Ask about your data', columns: a.physical.columns.filter(c => !a.deniedColumns.includes(c.name)) };
    }
    const asset = await this.asset(context, 'dashboard', e.dashboardId);
    return { kind: e.kind, title: String(object(asset.body.definition).Name ?? asset.id), ...await this.renderVisuals(context, g, asset, state, true) };
  }
  async question(context: TenantContext, g: SessionGrant, raw: unknown) {
    if (g.experience.kind !== 'q') embedFailure('EMBED_SCOPE_DENIED', 403);
    const r = object(raw, ['Question']);
    if (typeof r.Question !== 'string' || r.Question.length > 1000) embedFailure();
    // Deterministic local Q grammar. No provider calls or invented answers.
    const match = /^(sum|total|average|avg|min|max|count) (.+?)(?: by (.+))?$/i.exec(r.Question.trim());
    if (!match) embedFailure('EMBED_QUESTION_UNSUPPORTED', 422);
    const a = await this.admission(context, g, g.experience.datasetId), column = (name: string) => {
      const found = a.physical.columns.find(c => c.name.toLowerCase() === name.toLowerCase());
      if (!found || a.deniedColumns.includes(found.name)) embedFailure('COLUMN_ACCESS_DENIED', 403);
      return found.name;
    };
    const query: InteractiveQuery = { dimensions: match[3] ? [{ fieldId: 'category', columnName: column(match[3]) }] : [], measures: [{ fieldId: 'value', columnName: column(match[2]!), aggregation: ({ total: 'SUM', average: 'AVG' } as Record<string, string>)[match[1]!.toLowerCase()] ?? match[1]!.toUpperCase() }], filters: [] };
    return this.data.work(context, false, [a], async () => {
      const table = await this.data.table(context, a, this.data.read(a).columns);
      return this.data.computeQuery(context, table, query);
    });
  }
  async save(context: TenantContext, g: SessionGrant, raw: unknown) {
    if (g.anonymous || g.experience.kind !== 'console') embedFailure('EMBED_SCOPE_DENIED', 403);
    const r = object(raw, ['analysisId', 'definition', 'datasetId', 'expectedVersion']), id = identifier(r.analysisId);
    if (g.experience.analysisId && g.experience.analysisId !== id) embedFailure('EMBED_SCOPE_DENIED', 403);
    const revisions = await this.metadata.revisions(context), datasetId = identifier(r.datasetId), definition = object(r.definition);
    if (definition.AnalysisId !== id || typeof definition.Name !== 'string' || !definition.Name.trim() || definition.Name.length > 512) embedFailure('EMBED_DEFINITION_INVALID', 422);
    const d = object(definition.Definition), declarations = d.DataSetIdentifierDeclarations;
    if (!Array.isArray(declarations) || declarations.length !== 1) embedFailure('EMBED_DATASET_UNSUPPORTED', 422);
    const expectedVersion = r.expectedVersion;
    if (!Number.isSafeInteger(expectedVersion) || Number(expectedVersion) < 0) embedFailure();
    const previous = expectedVersion ? await this.asset(context, 'analysis', id) : undefined;
    if (previous) {
      await this.access(context, previous, true);
      // A console save only carries a legacy dataset ID. Never turn an
      // existing recipe binding into a same-ID legacy link.
      if (hasPreparedBinding(previous)) embedFailure('EMBED_DATASET_UNSUPPORTED', 422);
    }
    const asset: MetadataResource = { kind: 'analysis', id, version: Number(expectedVersion), body: { ...(previous?.body ?? { folderId: null }), definition, datasets: [{ kind: 'dataset', id: datasetId }] } };
    await this.admission(context, g, datasetId); await this.visuals(context, g, asset);
    const hasVisual = (body: JsonObject | undefined) => {
      const sheets = body && object(object(body.definition).Definition).Sheets;
      return Array.isArray(sheets) && sheets.some(s => Array.isArray(object(s).Visuals) && (object(s).Visuals as unknown[]).length > 0);
    };
    const hadVisual = previous?.body.hasHadVisual === true || hasVisual(previous?.body), nowVisual = hasVisual(asset.body);
    asset.body.hasHadVisual = hadVisual || nowVisual;
    await this.metadata.saveEmbeddedAnalysis(context, asset, revisions);
    if (!previous) this.data.analytics.track(context, { name: 'analysis_created' });
    if (!hadVisual && nowVisual) this.data.analytics.track(context, { name: 'analysis_first_visual' });
    return { saved: true, analysisId: id, version: Number(expectedVersion) + 1, requiresRenewal: true };
  }
}
