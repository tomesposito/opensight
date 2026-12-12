import { createHash } from 'node:crypto';
import { parseBundleResource } from '@opensight/bundle-parser';
import type { PrepInput, PrepPipeline } from '@opensight/bundle-parser/prep';
import { compilePrep, planPreparedVisual, resolveMetricDefinition, resolveSecurity, type PrepDataset, type PrepSource } from '@opensight/query-engine';
import type { AssetCatalog } from './asset-model.js';
import { dashboardVersion, type DashboardRecord, type DashboardVersion } from './dashboard-model.js';
import { embedVisuals } from './embed-content.js';
import { MetricCatalog } from './metric-model.js';
import { MetadataError } from './metadata-db.js';
import { identifier, object } from './metadata-resources.js';
import type { AssetGrant } from './organization.js';
import { boundColumns, sourceBody, sourcePolicy, type SourceBody } from './source-schema.js';

type Principal = AssetGrant['principal'];
interface Input { sourceId: string; columns: string[]; predicate: unknown }
export interface InputGrant { principal: Principal; stamp: string; inputs: Input[] }
export interface DashboardUse { dashboardId: string; version: number; ownerId: string; datasetId: string }

/** Include unused branches and cross-dataset joins, but not intra-pipeline step references. */
export const prepInputs = (p: PrepPipeline): PrepInput[] => [p.input, ...p.steps.flatMap(s => s.kind === 'append' ? [s.config.source] : s.kind === 'join' && !(typeof s.config.source !== 'string' && 'step' in s.config.source) ? [s.config.source as PrepInput] : [])];

function invalid(): never { throw new MetadataError('DASHBOARD_INPUT_INVALID', 400); }
function unavailable(): never { throw new MetadataError('DASHBOARD_INPUT_NOT_GRANTABLE', 422); }
function inputs(raw: unknown): Input[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 256) invalid();
  const seen = new Set<string>();
  return raw.map(value => {
    const r = object(value, ['sourceId', 'columns', 'predicate']), sourceId = identifier(r.sourceId);
    if (seen.has(sourceId) || !Array.isArray(r.columns) || !r.columns.length || r.columns.length > 256
      || r.columns.some(c => typeof c !== 'string' || !c) || new Set(r.columns).size !== r.columns.length
      || r.predicate === undefined) invalid();
    seen.add(sourceId);
    return { sourceId, columns: r.columns, predicate: r.predicate };
  });
}

/** An empty grant list is significant. Once a version uses promoted inputs,
 * revoking its final grant cannot silently substitute same-ID personal data. */
export function inputGrants(raw: unknown): Map<number, InputGrant[]> {
  const result = new Map<number, InputGrant[]>();
  if (raw === undefined) return result;
  let count = 0;
  for (const [key, grants] of Object.entries(object(raw))) {
    const version = Number(key);
    if (!/^[1-9]\d*$/.test(key) || !Number.isSafeInteger(version) || !Array.isArray(grants) || (count += grants.length) > 4096) invalid();
    const seen = new Set<string>();
    result.set(version, grants.map(value => {
      const g = object(value, ['principal', 'stamp', 'inputs']), p = object(g.principal, ['type', 'id']);
      if (p.type !== 'user' && p.type !== 'group' || typeof g.stamp !== 'string' || !/^[a-f0-9]{64}$/.test(g.stamp)) invalid();
      const id = identifier(p.id), identity = `${p.type}/${id}`;
      if (seen.has(identity)) invalid();
      seen.add(identity);
      return { principal: { type: p.type, id }, stamp: g.stamp, inputs: inputs(g.inputs) };
    }));
  }
  return result;
}

export function inputStamp(recipes: [string, number][], sources: [string, number][]): string {
  const sorted = (pairs: [string, number][]) => pairs.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return createHash('sha256').update(JSON.stringify([sorted(recipes), sorted(sources)])).digest('hex');
}

/** An explicit allowlist keeps even newly added fields private. Null explicitly permits all rows. */
export function inputPolicy(grant: InputGrant, sourceId: string, source: SourceBody) {
  const input = grant.inputs.find(i => i.sourceId === sourceId) ?? unavailable(), columns = source.binding.columns;
  if (input.columns.some(name => !columns.some(c => c.name === name))) invalid();
  const restricted = input.predicate !== null;
  return sourcePolicy({ rowLevel: restricted,
    rowRules: restricted ? [{ id: 'dashboard-input', principals: [grant.principal], predicate: input.predicate }] : [],
    protectedColumns: columns.filter(c => !input.columns.includes(c.name)).map(c => c.name), columnGrants: [] }, columns);
}

/** Metadata-only inspection under the same tenant lock as the grant edit. */
function inspect(catalog: AssetCatalog, v: DashboardVersion, datasetId: string, now: number, grant?: InputGrant) {
  const { namespaceId } = catalog.scope;
  const users = catalog.resources.filter(r => r.kind === 'user').map(r => ({ id: r.id, namespaceId }));
  const groups = catalog.resources.filter(r => r.kind === 'group').map(r => ({ id: r.id, namespaceId, userIds: r.body.userIds as string[] }));
  const recipients = !grant ? [] : grant.principal.type === 'user' ? [grant.principal.id]
    : groups.find(g => g.id === grant.principal.id)?.userIds ?? unavailable();
  const recipes = new Map<string, number>(), leaves = new Map<string, number>(), datasets: PrepDataset[] = [], sources: PrepSource[] = [];
  let steps = 0;
  function visit(id: string, depth: number) {
    if (recipes.has(id)) return;
    const recipe = catalog.find('prepared-dataset', id, v.bindingOwnerId) ?? unavailable();
    const resource = parseBundleResource(recipe.body.resource);
    if (resource.resourceType !== 'dataset' || !resource.opensightPrep || depth > 16 || (steps += resource.opensightPrep.steps.length) > 500) unavailable();
    recipes.set(id, recipe.version);
    datasets.push({ id, pipeline: resource.opensightPrep });
    for (const ref of prepInputs(resource.opensightPrep)) {
      if (typeof ref !== 'string') { visit(ref.dataset, depth + 1); continue; }
      if (leaves.has(ref)) continue;
      const row = catalog.find('source', ref, v.bindingOwnerId) ?? unavailable(), source = sourceBody(row.body), b = source.binding;
      if (b.connectorId !== 'file' || b.state !== 'active' || Date.parse(b.expiresAt!) <= now) unavailable();
      const denied = new Set(grant ? inputPolicy(grant, ref, source).protectedColumns : []);
      // A source policy can have changed since the owner saved the recipe.
      // Check each current recipient without opening a secret or impersonating them.
      if (source.policy.rowLevel || source.policy.protectedColumns?.length) {
        const dataSetArn = `urn:opensight:source:${ref}`, policy = { ...source.policy, namespaceId, dataSetArn };
        for (const userId of recipients) {
          const resolved = resolveSecurity({ namespaceId, userId, users, groups, policy }, boundColumns(b.columns), dataSetArn);
          for (const name of resolved.deniedColumns) denied.add(name);
        }
      }
      sources.push({ id: ref, table: `leaf_${sources.length}`, connectorId: 'file', security: 'unrestricted', columns: b.columns.filter(c => !denied.has(c.name)) });
      leaves.set(ref, row.version);
    }
  }
  visit(datasetId, 0);
  if (!leaves.size || leaves.size > 256 || grant && grant.inputs.length !== leaves.size) unavailable();
  const plan = compilePrep(datasets[0]!.pipeline, sources, { datasetId, datasets: datasets.slice(1) });
  const declaration = v.definition.dataSetIdentifierDeclarations[0] ?? unavailable();
  const definition = JSON.stringify(v.wireDefinition).includes('__metric_')
    ? resolveMetricDefinition(v.wireDefinition, new Map([[declaration.identifier,
      new MetricCatalog(catalog).execution({ kind: 'prepared-dataset', id: datasetId, ownerId: v.bindingOwnerId })]]))
    : v.wireDefinition;
  const analysis = { ResourceType: 'Analysis', AnalysisId: 'published', Name: v.name, Definition: definition };
  for (const visual of embedVisuals(definition)) planPreparedVisual(plan.columns, analysis, visual.id, declaration.dataSetArn);
  return inputStamp([...recipes], [...leaves]);
}

/** The first PUT promotes only the enumerated uploads for this published use.
 * Dashboard/folder access is independent. A co-owner cannot promote someone else's file. */
export function dashboardInputAccess(catalog: AssetCatalog, dashboardId: string, version: number, principal: Principal,
  now: number, verb: string, raw: unknown) {
  const asset = catalog.asset('dashboards', dashboardId, true);
  if (!asset.body.published) unavailable();
  const v = dashboardVersion(asset.body.published as DashboardRecord, version);
  if (catalog.user().body.role !== 'administrator' && v.bindingOwnerId !== catalog.scope.userId) throw new MetadataError('METADATA_WRITE_FORBIDDEN', 403);
  catalog.grants([{ principal, role: 'viewer' }]);
  const promotions = inputGrants(asset.body.inputGrants), all = promotions.get(version) ?? [];
  const prior = all.find(g => g.principal.type === principal.type && g.principal.id === principal.id);
  const next = all.filter(g => g !== prior);
  if (verb === 'DELETE') {
    if (!prior) throw new MetadataError('RESOURCE_NOT_FOUND', 404);
  } else {
    const bindings = Object.values(v.datasetBindings);
    const grant = verb === 'PUT' ? { principal, inputs: inputs(object(raw, ['inputs']).inputs), stamp: '' } : prior;
    try {
      if (bindings.length !== 1 || bindings[0]!.kind !== 'prepared-dataset') unavailable();
      const stamp = inspect(catalog, v, bindings[0]!.id, now, grant);
      if (verb === 'GET') return { status: grant?.stamp === stamp ? 'GRANTED' : 'INPUT_NOT_GRANTED' };
      if (!grant) invalid();
      next.push({ ...grant, stamp });
    } catch (error) {
      if (!(error instanceof Error && 'code' in error)) throw error;
      if (verb === 'GET') return { status: 'INPUT_NOT_GRANTABLE' };
      unavailable();
    }
  }
  promotions.set(version, next);
  asset.body.inputGrants = Object.fromEntries(promotions);
  catalog.touch(asset);
  return { status: verb === 'DELETE' ? 'REVOKED' : 'GRANTED' };
}
