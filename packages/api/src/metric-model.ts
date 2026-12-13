import { missingRevision, type DashboardPins } from './dashboard-revisions.js';
import { validatePrepPipeline, type PrepPipeline } from '@opensight/bundle-parser/prep';
import { parseMetricReference, parseExpression, compilePrep, hasCapability, METRIC_PREFIX, resolveSecurity, type BoundColumn, type MetricDefinition, type MetricDataset, type PrepSource, type PublishedMetric, type UploadColumn } from '@opensight/query-engine';
import { containsPII, expressionFieldNames, FIELD_NAME_PII_MESSAGE, hasFieldNamePII } from './ai-guard.js';
import { AssetCatalog, assetFail, assetKey, type MetricDiscoveryDescriptor } from './asset-model.js';
import { MetadataError } from './metadata-db.js';
import { object, identifier, resourceKey, type MetadataResource } from './metadata-resources.js';
import { boundColumns, sourcePolicy } from './source-schema.js';

export interface MetricVersion { version: number; state: 'draft' | 'published'; definition: MetricDefinition; actor: string; at: string }
export interface MetricRecord {
  dataset: MetricDataset; createdBy: string; publishedVersion: number | null;
  provenance?: { kind: 'dataset-calculation'; datasetVersion: number; calculationId: string; name: string; expression: string };
  versions: MetricVersion[]; audit: { action: 'create' | 'promote' | 'edit' | 'publish'; actor: string; at: string; version: number }[];
}
export interface MetricSchema { columns: readonly { name: string; type: string }[]; unsafeJoin?: boolean }
type DatasetCalculation = { id: string; name: string; expression: string };
function errorCode(error: unknown, fallback: string) {
  return error && typeof error === 'object' && 'code' in error ? String(error.code) : fallback;
}
export function metricDiscoveryError(descriptor: MetricDiscoveryDescriptor, error: unknown) {
  return { ...descriptor, columns: [], calculations: [], errorCode: errorCode(error, 'METRIC_SCHEMA_UNAVAILABLE') };
}
function guardSchema(schema: MetricSchema) {
  if (hasFieldNamePII(schema.columns)) assetFail('AI_FIELD_NAME_PII', 400);
}
export function metricDataset(raw: unknown): MetricDataset {
  const d = resourceKey(object(raw, ['kind', 'id', 'ownerId']) as unknown as MetricDataset);
  if (d.kind !== 'dataset' && d.kind !== 'prepared-dataset') assetFail('METRIC_INVALID_DATASET');
  return d as MetricDataset;
}
export function metricDefinition(raw: unknown, schema?: MetricSchema): MetricDefinition {
  return metricDefinitionChecked(raw, schema, false);
}
/**
 * Live validation rejects PII-shaped synonyms (#181): synonyms are serialized
 * into generative provider prompts, so they must never be stored or published.
 * Storage validation (validateMetricRecord) passes allowStoredSynonyms so
 * historical definitions survive; a legacy published metric stays loadable
 * and is blocked at egress by the ai-guard, and a legacy draft still cannot
 * be (re)published because publish revalidates through the live path.
 */
function metricDefinitionChecked(raw: unknown, schema: MetricSchema | undefined, allowStoredSynonyms: boolean): MetricDefinition {
  const d = object(raw, ['name', 'expression', 'defaultAggregation', 'format', 'description', 'synonyms']);
  if (typeof d.name !== 'string' || !d.name.trim() || d.name !== d.name.trim() || d.name.length > 128 || /[{}\x00-\x1f]/.test(d.name) || d.name.startsWith(METRIC_PREFIX)) assetFail('METRIC_INVALID_NAME');
  if (typeof d.expression !== 'string' || !d.expression.trim() || d.expression.length > 10000) assetFail('METRIC_INVALID_EXPRESSION');
  if (!['SUM', 'AVG', 'COUNT', 'MIN', 'MAX', 'DISTINCT_COUNT'].includes(String(d.defaultAggregation))) assetFail('METRIC_INVALID_AGGREGATION');
  const f = object(d.format, ['style', 'decimalPlaces', 'currency']);
  if (!['number', 'percent', 'currency'].includes(String(f.style)) || !Number.isInteger(f.decimalPlaces) || Number(f.decimalPlaces) < 0 || Number(f.decimalPlaces) > 10 || (f.style === 'currency' ? typeof f.currency !== 'string' || !/^[A-Z]{3}$/.test(f.currency) : f.currency !== undefined)) assetFail('METRIC_INVALID_FORMAT');
  if (typeof d.description !== 'string' || d.description.length > 4000 || !Array.isArray(d.synonyms) || d.synonyms.length > 50 || d.synonyms.some(s => typeof s !== 'string' || !s.trim() || s !== s.trim() || s.length > 128 || /[{}\x00-\x1f]/.test(s)) || new Set(d.synonyms.map(s => String(s).toLowerCase())).size !== d.synonyms.length) assetFail('METRIC_INVALID_INPUT');
  if (!allowStoredSynonyms && (d.synonyms as string[]).some(s => containsPII(s))) assetFail('METRIC_INVALID_INPUT');
  if (schema) {
    if (schema.columns.some(c => c.name.toLowerCase() === String(d.name).toLowerCase())) assetFail('METRIC_NAME_CONFLICT', 409);
    try {
      const expression = parseExpression(d.expression, '$.expression', { bind: name => {
        const c = schema.columns.find(c => c.name === name);
        if (!c) assetFail('METRIC_UNKNOWN_FIELD', 422);
        return { scalarType: c.type === 'STRING' ? 'string' : c.type === 'DATETIME' ? 'datetime' : c.type === 'BOOLEAN' ? 'boolean' : 'number', nullable: true };
      } });
      if (expression.scalarType !== 'number' && !['COUNT', 'DISTINCT_COUNT'].includes(String(d.defaultAggregation))) assetFail('METRIC_TYPE_MISMATCH', 422);
    } catch (e) { if (e && typeof e === 'object' && 'code' in e && String(e.code).startsWith('METRIC_')) throw e; assetFail('METRIC_INVALID_EXPRESSION', 422); }
  }
  return structuredClone(d) as unknown as MetricDefinition;
}
export function metricRecord(resource: MetadataResource): MetricRecord { return resource.body as unknown as MetricRecord; }
/** Storage validation is separate from live-schema validation, so historical definitions survive schema changes. */
export function validateMetricRecord(raw: unknown): MetricRecord {
  const b = object(raw, ['dataset', 'createdBy', 'publishedVersion', 'versions', 'audit', 'provenance']); metricDataset(b.dataset); identifier(b.createdBy);
  if (b.provenance !== undefined) {
    const p = object(b.provenance, ['kind', 'datasetVersion', 'calculationId', 'name', 'expression']);
    if (p.kind !== 'dataset-calculation' || !Number.isSafeInteger(p.datasetVersion) || Number(p.datasetVersion) < 1 || ['calculationId', 'name', 'expression'].some(k => typeof p[k] !== 'string' || !p[k])) assetFail('METRIC_INVALID_HISTORY');
  }
  if (!Array.isArray(b.versions) || !b.versions.length || !Array.isArray(b.audit) || b.audit.length !== b.versions.length) assetFail('METRIC_INVALID_HISTORY');
  let published: number | null = null;
  b.versions.forEach((raw, i) => {
    const v = object(raw, ['version', 'state', 'definition', 'actor', 'at']);
    if (v.version !== i + 1 || !['draft', 'published'].includes(String(v.state)) || typeof v.at !== 'string' || !Number.isFinite(Date.parse(v.at))) assetFail('METRIC_INVALID_HISTORY');
    identifier(v.actor); metricDefinitionChecked(v.definition, undefined, true);
    const a = object((b.audit as unknown[])[i], ['action', 'actor', 'at', 'version']);
    if (a.version !== v.version || a.actor !== v.actor || a.at !== v.at || a.action !== (v.state === 'published' ? 'publish' : i === 0 ? b.provenance ? 'promote' : 'create' : 'edit')) assetFail('METRIC_INVALID_HISTORY');
    if (v.state === 'published') published = i + 1;
  });
  if (b.publishedVersion !== published || (b.versions[0] as MetricVersion).actor !== b.createdBy) assetFail('METRIC_INVALID_HISTORY');
  return b as unknown as MetricRecord;
}
export class MetricCatalog {
  constructor(readonly assets: AssetCatalog) {}
  dataset(ref: MetricDataset) { return this.assets.find(ref.kind, ref.id, ref.ownerId) ?? assetFail('METRIC_DATASET_NOT_FOUND', 404); }
  calculations(ref: MetricDataset): DatasetCalculation[] {
    this.assets.build(); const r = this.dataset(ref);
    if (ref.kind === 'prepared-dataset') {
      const p = object(r.body.resource).opensightPrep as import('@opensight/bundle-parser/prep').PrepPipeline;
      return p.steps.flatMap(s => s.kind === 'calculate' ? [{ id: s.id, ...s.config }] : []);
    }
    const wire = object(r.body.definition), d = object(wire.DataSet ?? wire);
    return Object.entries(object(d.LogicalTableMap ?? {})).flatMap(([table, raw]) => {
      const transforms = object(raw).DataTransforms as Record<string, unknown>[] | undefined;
      return (transforms ?? []).flatMap((t, index) => {
        if (!t.CreateColumnsOperation) return [];
        const columns = object(t.CreateColumnsOperation).Columns as { ColumnId: string; ColumnName: string; Expression: string }[];
        return columns.map(c => ({ id: `${table}/${index}/${c.ColumnId}`, name: c.ColumnName, expression: c.Expression }));
      });
    });
  }
  promotionDefinition(ref: MetricDataset, calculationId: string, schema: MetricSchema): MetricDefinition {
    const calc = this.calculations(ref).find(c => c.id === calculationId) ?? assetFail('METRIC_CALCULATION_NOT_FOUND', 404);
    return this.calculationDefinition(calc, schema);
  }
  private calculationDefinition(calc: DatasetCalculation, schema: MetricSchema): MetricDefinition {
    // COUNT validates every scalar type without guessing currency or percentage semantics.
    const base: MetricDefinition = { name: calc.name, expression: calc.expression, defaultAggregation: 'COUNT', format: { style: 'number', decimalPlaces: 2 }, description: '', synonyms: [] };
    const sourceSchema = { columns: schema.columns.filter(c => c.name.toLowerCase() !== calc.name.toLowerCase()) };
    // Validate the source expression independently of its old name. Dataset names
    // may contain characters a governed name forbids; the promoter can rename it.
    let validationName = '__promotion_0';
    for (let n = 1; sourceSchema.columns.some(c => c.name.toLowerCase() === validationName); n++) validationName = `__promotion_${n}`;
    metricDefinition({ ...base, name: validationName }, sourceSchema);
    try { metricDefinition({ ...base, name: validationName, defaultAggregation: 'SUM' }, sourceSchema); base.defaultAggregation = 'SUM'; }
    catch (e) { if (!(e && typeof e === 'object' && 'code' in e && e.code === 'METRIC_TYPE_MISMATCH')) throw e; }
    return base;
  }
  promote(id: string, ref: MetricDataset, calculationId: string, raw: unknown, schema: MetricSchema) {
    this.assets.build(); const definition = this.promotionDefinition(ref, calculationId, schema);
    const r = this.create(id, ref, raw ?? definition, schema), b = metricRecord(r);
    b.provenance = { kind: 'dataset-calculation', datasetVersion: this.dataset(ref).version, calculationId, name: definition.name, expression: definition.expression };
    b.audit[0]!.action = 'promote'; return r;
  }
  schema(ref: MetricDataset): MetricSchema {
    const dataset = this.dataset(ref);
    if (ref.kind === 'dataset') {
      const wire = object(dataset.body.definition), d = object(wire.DataSet ?? wire);
      if (!Array.isArray(d.OutputColumns)) assetFail('METRIC_SCHEMA_UNAVAILABLE', 422);
      return { columns: d.OutputColumns.map(raw => { const c = object(raw); return { name: String(c.Name), type: String(c.Type) }; }) };
    }
    return this.preparedSchema(ref, false).schema;
  }
  /** Collect only inputs reachable from the page item, including nested recipes. */
  preparedInputs(ref: MetricDataset) {
    const datasets: { id: string; pipeline: PrepPipeline }[] = [], sourceIds = new Set<string>();
    const pending = new Set([ref.id]);
    for (const id of pending) {
      const row = this.assets.find('prepared-dataset', id, ref.ownerId) ?? assetFail('PREP_SOURCE_NOT_FOUND', 422);
      const pipeline = validatePrepPipeline(object(row.body.resource).opensightPrep);
      datasets.push({ id, pipeline });
      const inputs = [pipeline.input, ...pipeline.steps.flatMap(s => s.kind === 'join' || s.kind === 'append' ? [s.config.source] : [])];
      for (const input of inputs) {
        if (typeof input === 'string') sourceIds.add(input);
        else if ('dataset' in input) pending.add(input.dataset);
      }
    }
    return { datasets, sourceIds };
  }
  private deniedColumns(policy: Record<string, unknown>, columns: readonly BoundColumn[], dataSetArn: string) {
    const { namespaceId, userId } = this.assets.scope;
    const users = this.assets.resources.filter(r => r.kind === 'user').map(r => ({ id: r.id, namespaceId }));
    const groups = this.assets.resources.filter(r => r.kind === 'group').map(r => ({ id: r.id, namespaceId, userIds: r.body.userIds }));
    return resolveSecurity({ namespaceId, userId, users, groups, policy: { ...policy, namespaceId } }, columns, dataSetArn).deniedColumns;
  }
  private preparedSchema(ref: MetricDataset, forDiscovery: boolean) {
    const { datasets, sourceIds } = this.preparedInputs(ref);
    const rows = [...sourceIds].map(id => this.assets.find('source', id, ref.ownerId) ?? assetFail('PREP_SOURCE_NOT_FOUND', 422));
    const sources = rows.map((r, i) => ({ id: r.id, table: `metric_schema_${i}`, connectorId: 'file', security: 'unrestricted' as const,
      columns: object(r.body.binding).columns as UploadColumn[] }));
    const compile = (bindings: PrepSource[]) => ({ columns: compilePrep(datasets[0]!.pipeline, bindings, { datasets, datasetId: ref.id }).columns });
    const schema = compile(sources), denied = new Set<string>();
    if (!forDiscovery) return { schema, denied };
    // Only the PII guard sees the original output schema. Neither plan is executed.
    guardSchema(schema);
    const permitted = new Set<string>();
    const filtered = sources.map((source, i) => {
      const dataSetArn = `urn:opensight:source:${source.id}`;
      const policy = sourcePolicy(rows[i]!.body.policy, source.columns);
      const hidden = this.deniedColumns({ ...policy, dataSetArn }, boundColumns(source.columns), dataSetArn);
      for (const name of hidden) denied.add(name);
      const columns = source.columns.filter(c => !hidden.includes(c.name));
      for (const c of columns) permitted.add(c.name);
      return { ...source, columns };
    });
    const authorized = denied.size ? compile(filtered) : schema;
    // A join may expose an allowed column of the same name from a different source.
    for (const name of permitted) denied.delete(name);
    return { schema: authorized, denied };
  }
  private discoverySchema(ref: MetricDataset, localSchema?: MetricSchema) {
    if (ref.kind === 'prepared-dataset' && (!localSchema || this.assets.resources.some(r => r.kind === 'source' && r.ownerId === ref.ownerId))) {
      return this.preparedSchema(ref, true);
    }
    // The local prep store supplies its compiled schema directly. Its bindings
    // have no catalog policy rows and its compiler rejects protected sources.
    const schema = localSchema ?? this.schema(ref);
    guardSchema(schema);
    const denied = new Set<string>();
    if (ref.kind === 'dataset') {
      const wire = object(this.dataset(ref).body.definition), d = object(wire.DataSet ?? wire);
      const policies = this.assets.resources.filter(r => r.kind === 'policy' && r.body.datasetId === ref.id);
      if (policies.length > 1 || !policies.length && (d.RowLevelPermissionDataSet || d.ColumnLevelPermissionRules || object(d.RowLevelPermissionTagConfiguration ?? {}).Status === 'ENABLED')) assetFail('SOURCE_POLICY_REQUIRED', 403);
      if (policies[0]) {
        const { datasetId: _id, ...policy } = policies[0].body;
        const columns = boundColumns(schema.columns.map(({ name, type }) => ({ name,
          type: type === 'STRING' || type === 'DATETIME' || type === 'BOOLEAN' || type === 'INTEGER' ? type : 'DECIMAL' })));
        for (const name of this.deniedColumns(policy, columns, String(d.Arn ?? policy.dataSetArn))) denied.add(name);
      }
    }
    return { schema, denied };
  }
  discoveryItem(descriptor: MetricDiscoveryDescriptor, localSchema?: MetricSchema) {
    const { schema, denied } = this.discoverySchema(descriptor.dataset, localSchema);
    const calculations = this.calculations(descriptor.dataset);
    const dependents = new Map<string, string[]>();
    for (const calc of calculations) {
      const fields = expressionFieldNames(calc.expression);
      if (hasFieldNamePII([{ name: calc.name }, ...fields.map(name => ({ name }))])) assetFail('AI_FIELD_NAME_PII', 400);
      for (const field of fields) {
        const names = dependents.get(field);
        if (names) names.push(calc.name);
        else dependents.set(field, [calc.name]);
      }
    }
    // Set iteration visits newly added names, including forward references,
    // and terminates even if stored calculations contain a dependency cycle.
    for (const name of denied) for (const dependent of dependents.get(name) ?? []) denied.add(dependent);
    const columns = schema.columns.filter(c => !denied.has(c.name));
    return { ...descriptor, columns, calculations: calculations.filter(c => !denied.has(c.name)).map(calc => {
      try { return { ...calc, definition: this.calculationDefinition(calc, { columns }) }; }
      catch (error) { return { ...calc, errorCode: errorCode(error, 'METRIC_INVALID_EXPRESSION') }; }
    }) };
  }
  canPublish(ref: MetricDataset) {
    const d = this.dataset(ref), user = this.assets.user();
    if (user.body.role === 'administrator') return true;
    if (!hasCapability(user.body.role, 'build')) return false;
    if (d.ownerId) return d.ownerId === this.assets.scope.userId;
    const sources = d.body.sources as { ownerId?: string }[] | undefined;
    return !!sources?.length && sources.every(s => s.ownerId === this.assets.scope.userId);
  }
  canEdit(r: MetadataResource) { const b = metricRecord(r); return hasCapability(this.assets.user().body.role, 'build') && (this.canPublish(b.dataset) || b.publishedVersion === null && b.createdBy === this.assets.scope.userId); }
  get(id: string) {
    this.assets.user();
    const r = this.assets.find('metric', id) ?? assetFail('METRIC_NOT_FOUND', 404), b = metricRecord(r);
    this.dataset(b.dataset);
    if (b.publishedVersion === null && !this.canEdit(r)) assetFail('METRIC_NOT_FOUND', 404);
    return r;
  }
  list(ref?: MetricDataset) {
    this.assets.user(); if (ref) this.dataset(ref);
    return this.assets.resources.filter(r => r.kind === 'metric' && (!ref || assetKey(metricRecord(r).dataset) === assetKey(ref))).flatMap(r => {
      try { return [this.get(r.id)]; } catch (e) { if (e && typeof e === 'object' && 'code' in e && e.code === 'METRIC_NOT_FOUND') return []; throw e; }
    });
  }
  private checkName(id: string, dataset: MetricDataset, definition: MetricDefinition) {
    if (this.assets.resources.some(r => r.kind === 'metric' && r.id !== id && assetKey(metricRecord(r).dataset) === assetKey(dataset) && metricRecord(r).versions.filter(v => v.version === r.version || v.version === metricRecord(r).publishedVersion).some(v => v.definition.name.toLowerCase() === definition.name.toLowerCase()))) assetFail('METRIC_NAME_CONFLICT', 409);
  }
  create(id: string, dataset: MetricDataset, raw: unknown, schema: MetricSchema) {
    this.assets.build(); this.dataset(dataset); identifier(id);
    if (this.assets.find('metric', id)) assetFail('METRIC_ID_CONFLICT', 409);
    const definition = metricDefinition(raw, schema); this.checkName(id, dataset, definition);
    const b: MetricRecord = { dataset, createdBy: this.assets.scope.userId, publishedVersion: null, versions: [], audit: [] };
    const r: MetadataResource = { kind: 'metric', id, version: 0, body: b as unknown as Record<string, unknown> };
    this.append(r, 'create', definition); this.assets.resources.push(r); return r;
  }
  edit(id: string, expected: number, raw: unknown, schema: MetricSchema) {
    this.assets.build(); const r = this.get(id), b = metricRecord(r);
    if (!this.canEdit(r)) assetFail('METRIC_EDIT_FORBIDDEN', 403);
    this.assets.match(r, expected);
    const definition = metricDefinition(raw, schema); this.checkName(id, b.dataset, definition);
    this.append(r, 'edit', definition); return r;
  }
  publish(id: string, expected: number, schema: MetricSchema) {
    const r = this.get(id), b = metricRecord(r);
    if (!this.canPublish(b.dataset)) assetFail('METRIC_PUBLISH_FORBIDDEN', 403);
    this.assets.match(r, expected);
    const latest = b.versions.at(-1)!;
    if (latest.state !== 'draft') assetFail('METRIC_NO_DRAFT', 409);
    const definition = metricDefinition(latest.definition, schema); this.checkName(id, b.dataset, definition);
    this.append(r, 'publish', definition); return r;
  }
  private append(r: MetadataResource, action: 'create' | 'edit' | 'publish', definition: MetricDefinition) {
    const b = metricRecord(r), version = ++r.version, actor = this.assets.scope.userId, at = new Date().toISOString();
    b.versions.push({ version, state: action === 'publish' ? 'published' : 'draft', definition: structuredClone(definition), actor, at });
    b.audit.push({ action, version, actor, at }); if (action === 'publish') b.publishedVersion = version;
  }
  /** A dashboard can also answer ad-hoc questions about other published metrics.
   * Only reviewed IDs replace their current publication in that vocabulary.
   * Explicit @vN and ordinary references can coexist in a single definition. */
  private publications(ref: MetricDataset, pins?: DashboardPins) {
    const metrics = this.published(ref), versions = this.published(ref, true);
    if (!pins?.metrics.length) return { metrics, versions };
    const selected = new Map<string, PublishedMetric>();
    const reviewed = new Set<PublishedMetric>();
    for (const pin of pins.metrics) {
      const reference = parseMetricReference(pin.column) ?? missingRevision();
      const metric = versions.find(v => v.id === reference.id && v.version === pin.version) ?? missingRevision();
      reviewed.add(metric);
      const previous = selected.get(metric.id);
      if (!previous || reference.version === undefined || previous.version < metric.version) selected.set(metric.id, metric);
    }
    return {
      metrics: metrics.map(m => selected.get(m.id) ?? m),
      versions: versions.filter(m => !selected.has(m.id) || reviewed.has(m)),
    };
  }
  vocabulary(ref: MetricDataset, pins?: DashboardPins): PublishedMetric[] {
    this.assets.user();
    if (pins?.metrics.length) return this.publications(ref, pins).metrics;
    if (!this.assets.resources.some(r => r.kind === 'metric' && assetKey(metricRecord(r).dataset) === assetKey(ref))) return [];
    return this.published(ref);
  }
  execution(ref: MetricDataset, pins?: DashboardPins) {
    const seen = new Set<string>();
    const unsafe = (ref: MetricDataset): boolean => {
      const key = assetKey(ref); if (seen.has(key)) assetFail('METRIC_DATASET_CYCLE', 422); seen.add(key);
      const r = this.dataset(ref);
      if (ref.kind === 'dataset') { const wire = object(r.body.definition), d = object(wire.DataSet ?? wire); return Object.values(object(d.LogicalTableMap ?? {})).some(t => !!object(object(t).Source ?? {}).JoinInstruction); }
      const p = object(object(r.body.resource).opensightPrep), steps = p.steps as { kind: string; config: { source?: unknown } }[];
      if (steps.some(s => s.kind === 'join')) return true;
      const refs = [p.input, ...steps.filter(s => s.kind === 'append').map(s => s.config.source)];
      const result = refs.some(r => r && typeof r === 'object' && 'dataset' in r && unsafe({ ...ref, id: String(r.dataset) }));
      seen.delete(key); return result;
    };
    // All dashboard execution paths currently admit exactly one binding.
    // A later join added to its draft cannot change the reviewed fan-out check.
    const unsafeJoin = pins && ref.kind === 'prepared-dataset'
      ? pins.recipes.some(r => r.pipeline.steps.some(s => s.kind === 'join')) : unsafe(ref);
    return { ...this.publications(ref, pins), unsafeJoin };
  }
  published(ref: MetricDataset, includeHistorical = false): PublishedMetric[] {
    return this.list(ref).flatMap(r => {
      const b = metricRecord(r);
      return b.versions.filter(v => v.state === 'published' && (includeHistorical || v.version === b.publishedVersion))
        .map(v => ({ id: r.id, version: v.version, ...structuredClone(v.definition) }));
    });
  }
}
/** The wire view of one metric record, shared by the routes and the targeted
 * hosted list read (#390) so both build identical representations. */
export function metricView(c: MetricCatalog, r: MetadataResource) {
  const b = metricRecord(r), canEdit = c.canEdit(r), latest = b.versions.at(-1)!, published = b.versions.find(v => v.version === b.publishedVersion);
  return { id: r.id, dataset: b.dataset, version: r.version, publishedVersion: b.publishedVersion,
    provenance: b.provenance, createdBy: b.createdBy, state: canEdit ? latest.state : 'published', definition: (canEdit ? latest : published)!.definition,
    published: published ? { id: r.id, version: published.version, ...published.definition } : null,
    permissions: { edit: canEdit, publish: c.canPublish(b.dataset) } };
}
/**
 * Field-name egress guard for metric discovery (#370): metric definitions
 * carry names and stored synonyms, and a promoted metric's provenance carries
 * the source calculation's name. Live validation rejects PII-shaped synonyms
 * (#181), but names are not PII-checked on write and legacy stored synonyms
 * survive storage validation, so discovery reads apply the same
 * AI_FIELD_NAME_PII stop as the query path before any representation is
 * built. The error never echoes the matched text.
 */
/** Field references inside a metric expression are collected by the shared
 * parser-based helper in ai-guard (#381): a clean metric name cannot launder
 * a sensitive column through its expression, and literal text is not a reference. */
export function guardMetricDefinitions(definitions: readonly MetricDefinition[], provenance?: { name: string; expression: string }) {
  const fields: { name: string; synonyms?: readonly string[] }[] = [];
  for (const d of definitions) {
    fields.push({ name: d.name, synonyms: d.synonyms });
    for (const name of expressionFieldNames(d.expression)) fields.push({ name });
  }
  if (provenance) {
    fields.push({ name: provenance.name });
    for (const name of expressionFieldNames(provenance.expression)) fields.push({ name });
  }
  if (hasFieldNamePII(fields)) throw new MetadataError('AI_FIELD_NAME_PII', 400, FIELD_NAME_PII_MESSAGE);
}
/** Guard exactly the definitions a view returns: the primary (latest when
 * editable, otherwise published) definition, the published definition, and
 * the provenance name. */
export function guardMetricView(c: MetricCatalog, r: MetadataResource) {
  const b = metricRecord(r), canEdit = c.canEdit(r), latest = b.versions.at(-1)!, published = b.versions.find(v => v.version === b.publishedVersion);
  const definitions = [canEdit ? latest.definition : published?.definition, published?.definition].filter((d): d is MetricDefinition => !!d);
  guardMetricDefinitions(definitions, b.provenance);
}
/** Guard every stored version definition (export returns the full record,
 * including provenance). */
export function guardMetricHistory(r: MetadataResource) {
  const b = metricRecord(r);
  guardMetricDefinitions(b.versions.map(v => v.definition), b.provenance);
}
