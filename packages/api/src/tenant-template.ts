import { randomUUID } from 'node:crypto';
import { assertNoCredentials, convertDefinition } from '@opensight/bundle-parser';
import { definitionMetricColumns, prepColumns, type RulePrincipal, type UploadColumn } from '@opensight/query-engine';
import { checkAnalysisInput } from '@opensight/web/analysis';
import { assetKey, copyAssetDefinition, type AssetScope } from './asset-model.js';
import { dashboardVersion, describeDashboard, type DashboardRecord } from './dashboard-model.js';
import { fileUploadResources } from './hosted-sources.js';
import type { JsonObject } from './mapping.js';
import { resource } from './metadata.js';
import { MetadataError, type SqlConnection } from './metadata-db.js';
import { identifier, insertResource, object, resourceLinks, type MetadataResource, type ResourceKey } from './metadata-resources.js';
import { sourceBody, sourcePolicy, type SourcePolicy } from './source-schema.js';

interface Definition { key: ResourceKey; body: JsonObject }
function unresolved(): never { throw new MetadataError('TENANT_TEMPLATE_UNRESOLVED'); }
const datasetArn = (id: string) => `urn:opensight:dataset:${id}`;

/** Only the operator's provisioning transaction can supply the destination owner.
 * Lock against tenant writes, and never select secrets, artifacts or job payloads. */
export async function cloneTenantDefinitions(c: SqlConnection, sourceId: string, target: AssetScope, encryptionKey: string) {
  const [tenant] = await c.query('UPDATE h1_tenants SET version = version WHERE tenant_id = ? RETURNING state', [sourceId]);
  if (!tenant) throw new MetadataError('TENANT_TEMPLATE_NOT_FOUND', 404);
  if (tenant.state !== 'active') throw new MetadataError('TENANT_UNAVAILABLE', 403);
  const [ns] = await c.query('SELECT namespace_id FROM h1_namespaces WHERE tenant_id = ?', [sourceId]);
  if (!ns) unresolved();
  const scope = [sourceId, identifier(ns.namespace_id)];
  if ((await c.query("SELECT 1 FROM h1_resources WHERE tenant_id = ? AND namespace_id = ? AND kind = 'prepared-dataset' LIMIT 1", scope)).length) {
    throw new MetadataError('TENANT_TEMPLATE_PREPARED_DATASET_PRIVATE');
  }
  const rows = await c.query(`SELECT * FROM h1_resources WHERE tenant_id = ? AND namespace_id = ?
    AND kind IN ('dataset','policy','folder','analysis','dashboard','source','group','user')`, scope);
  const members = await c.query("SELECT user_id FROM h2_memberships WHERE tenant_id = ? AND namespace_id = ? AND status <> 'removed'", scope);
  let copies: Definition[];
  try {
    copies = definitions(rows.map(resource), new Set(members.map(m => String(m.user_id))), target, encryptionKey);
  } catch (error) {
    if (error instanceof MetadataError) throw error;
    throw new MetadataError('TENANT_TEMPLATE_INVALID');
  }
  for (const { key, body } of copies) await insertResource(c, target, key, body);
}

/** Allocate before following links. Identical portable IDs in different kinds
 * or under different owners are distinct resources. */
function definitions(resources: MetadataResource[], members: Set<string>, target: AssetScope, encryptionKey: string): Definition[] {
  const original = new Map(resources.map(r => [assetKey(r), r]));
  const administrators = resources.filter(r => r.kind === 'user' && r.body.role === 'administrator' && members.has(r.id));
  const ids = new Map<string, string>(), used = new Set(resources.map(r => r.id));
  const fresh = () => {
    const id = randomUUID();
    if (used.has(id)) throw new MetadataError('ASSET_ID_CONFLICT');
    used.add(id);
    return id;
  };
  const mapped = (kind: ResourceKey['kind'], id: unknown) => ids.get(assetKey({ kind, id: identifier(id) })) ?? unresolved();
  const copies: Definition[] = [];
  const policies = new Map<string, MetadataResource>();
  const arns = new Map<string, string>();
  const assets = resources.filter(r => ['dataset', 'policy', 'folder', 'analysis', 'dashboard'].includes(r.kind));
  for (const r of assets) {
    const key = { kind: r.kind, id: r.id };
    for (const ref of resourceLinks(key, r.body)) if (!original.has(assetKey(ref))) unresolved();
    const id = fresh();
    ids.set(assetKey(key), id);
    if (r.kind === 'policy') {
      const dataset = identifier(r.body.datasetId);
      if (policies.has(dataset)) throw new MetadataError('SOURCE_POLICY_REQUIRED', 403);
      policies.set(dataset, r);
    }
    if (r.kind === 'dataset') {
      const wire = object(r.body.definition), d = object(wire.DataSet ?? wire);
      const arn = d.Arn ?? d.arn;
      if (arn !== undefined) {
        if (typeof arn !== 'string' || !arn || arns.has(arn)) unresolved();
        arns.set(arn, datasetArn(id));
      }
    }
  }

  // A workspace starts with exactly one member. Never collapse multiple
  // people's permissions into that account, or bring over group membership.
  const principal = (p: RulePrincipal): RulePrincipal => {
    if (p.type === 'user') {
      if (administrators.length !== 1 || p.id !== administrators[0]!.id) throw new MetadataError('TENANT_TEMPLATE_PRINCIPAL_UNMAPPED');
      return { type: 'user', id: target.userId };
    }
    const key = assetKey({ kind: 'group', id: p.id }), group = original.get(key) ?? unresolved();
    if (!ids.has(key)) {
      const id = fresh();
      ids.set(key, id);
      copies.push({ key: { kind: 'group', id }, body: { name: group.body.name, userIds: [] } });
    }
    return { type: 'group', id: ids.get(key)! };
  };
  const policy = (p: SourcePolicy) => {
    if (p.rowLevel && !p.rowRules.length) throw new MetadataError('SOURCE_POLICY_REQUIRED', 403);
    for (const rule of [...p.rowRules, ...p.columnGrants ?? []]) {
      rule.id = fresh();
      rule.principals = rule.principals.map(principal);
    }
    return p;
  };
  const inputs = new Map<string, { id: string; columns: UploadColumn[] }>();
  function emptyInput(ref: ResourceKey) {
    const key = assetKey(ref), existing = inputs.get(key);
    if (existing) return existing;
    const row = original.get(key) ?? unresolved();
    if (!row.ownerId || !original.has(assetKey({ kind: 'user', id: row.ownerId }))) unresolved();
    const source = sourceBody(row.body);
    const columns = source.binding.columns;
    // The file format requires an expiry. This empty schema has no retention
    // deadline and carries no endpoint, object key or credential.
    const file = fileUploadResources(target, encryptionKey, { columns, rows: [] }, '9999-12-31T23:59:59.999Z', policy(source.policy));
    copies.push(...file.edits);
    const input = { id: file.source.id, columns };
    inputs.set(key, input);
    return input;
  }

  for (const r of assets) {
    const id = mapped(r.kind, r.id), key = { kind: r.kind, id };
    if (r.kind === 'policy') continue; // copied with its dataset and validated against its schema
    if (r.kind === 'folder') {
      copies.push({ key, body: { name: r.body.name, grants: [{ principal: { type: 'user', id: target.userId }, role: 'co-owner' }] } });
    } else if (r.kind === 'dataset') {
      const refs = r.body.sources as ResourceKey[];
      if (refs.length > 1) unresolved(); // Hosted analyses require a single physical input.
      const input = refs[0] && emptyInput(refs[0]);
      const sources = input ? [{ kind: 'source', id: input.id, ownerId: target.userId }] : [];
      const wire = object(r.body.definition), d = object(wire.DataSet ?? wire);
      const p = policies.get(r.id);
      if (p) {
        const { datasetId: _dataset, dataSetArn, ...rules } = p.body;
        if ((d.Arn ?? d.arn ?? dataSetArn) !== dataSetArn) unresolved();
        const columns = input?.columns ?? (Array.isArray(d.OutputColumns) ? prepColumns(d.OutputColumns.map(c => ({
          name: object(c).Name as string, type: object(c).Type as UploadColumn['type'],
        })), '$.OutputColumns') : []);
        const rebound = policy(sourcePolicy(rules, columns));
        if (d.RowLevelPermissionDataSet && !rebound.rowLevel || d.ColumnLevelPermissionRules && !rebound.protectedColumns?.length) throw new MetadataError('SOURCE_POLICY_REQUIRED', 403);
        copies.push({ key: { kind: 'policy', id: mapped('policy', p.id) }, body: { datasetId: id, dataSetArn: datasetArn(id), ...rebound } });
      } else if (d.RowLevelPermissionDataSet || d.ColumnLevelPermissionRules) throw new MetadataError('SOURCE_POLICY_REQUIRED', 403);
      rebindDataset(wire, d, r.id, id, input?.id, arns);
      copies.push({ key, body: { definition: wire, sources } });
    } else {
      const folderId = r.body.folderId === null ? null : mapped('folder', r.body.folderId);
      const copy = copyAssetDefinition(r, id, target.userId, folderId);
      rebindAsset(copy.body, mapped, target.userId);
      copies.push({ key, body: copy.body });
    }
  }
  return copies;
}

function rebindDataset(wire: JsonObject, d: JsonObject, oldId: string, id: string, source: string | undefined, arns: Map<string, string>) {
  assertNoCredentials(wire);
  for (const record of new Set([wire, d])) {
    for (const key of ['DataSetId', 'dataSetId']) if (record[key] !== undefined) {
      if (record[key] !== oldId) unresolved();
      record[key] = id;
    }
    for (const key of ['Arn', 'arn']) if (record[key] !== undefined) record[key] = datasetArn(id);
    for (const key of ['Rows', 'rows', 'SampleRows', 'sampleRows', 'Permissions', 'permissions']) delete record[key];
  }
  if (d.dataSetId === undefined) d.DataSetId = id;
  if (d.arn === undefined) d.Arn = datasetArn(id);
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    for (const [field, child] of Object.entries(value)) {
      if (/^dataSourceArn$/i.test(field)) {
        if (!source || typeof child !== 'string' || !child) unresolved();
        object(value)[field] = `urn:opensight:source:${source}`;
      } else if (/^dataSetArn$/i.test(field) || field === 'Arn' && value === d.RowLevelPermissionDataSet) {
        object(value)[field] = arns.get(String(child)) ?? unresolved();
      } else if (/^(tenantId|namespaceId|ownerId|userId|principals|secretId|objectId|opensightPrep|rows|sampleRows|grants|permissions)$/i.test(field)) unresolved();
      else visit(child);
    }
  };
  visit(wire);
}

function rebindAsset(body: JsonObject, mapped: (kind: ResourceKey['kind'], id: unknown) => string, owner: string) {
  const wire = object(body.definition), definition = object(wire.Definition);
  for (const key of ['Permissions', 'permissions', 'Rows', 'rows', 'SampleRows', 'sampleRows']) delete wire[key];
  assertNoCredentials(wire);
  checkAnalysisInput(wire);
  if (definitionMetricColumns(definition).size) unresolved();
  const published = body.published as DashboardRecord | undefined;
  const version = published && dashboardVersion(published);
  const names = new Set<string>(), arns = new Map<string, string>();
  const bindings = body.datasets as ResourceKey[];
  const declarations = definition.DataSetIdentifierDeclarations as JsonObject[];
  if (declarations.length !== bindings.length) unresolved();
  body.datasets = declarations.map((decl, i) => {
    const name = String(decl.Identifier), ref = bindings[i]!;
    if (names.has(name) || ref.kind !== 'dataset') unresolved();
    names.add(name);
    const id = mapped('dataset', ref.id);
    if (version) {
      const binding = version.datasetBindings[name];
      if (binding?.id !== ref.id || binding.kind !== ref.kind) unresolved();
      binding.id = id;
    }
    const oldArn = String(decl.DataSetArn);
    if (arns.has(oldArn) && arns.get(oldArn) !== datasetArn(id)) unresolved();
    arns.set(oldArn, datasetArn(id));
    decl.DataSetArn = datasetArn(id);
    return { kind: 'dataset', id };
  });
  const options = object(definition.Options ?? {});
  if (options.ExcludedDataSetArns !== undefined) {
    if (!Array.isArray(options.ExcludedDataSetArns)) unresolved();
    options.ExcludedDataSetArns = options.ExcludedDataSetArns.map(arn => arns.get(arn) ?? unresolved());
  }
  const verify = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    for (const [field, child] of Object.entries(value)) {
      if (/^dataSetIdentifier$/i.test(field) && !names.has(String(child))) unresolved();
      if (/^(linkEntities|sourceEntity|opensightRoundTrip|permissions|sampleRows|dataSourceArn|secretId|objectId)$/i.test(field)) unresolved();
      verify(child);
    }
  };
  verify(wire);
  if (published && version) {
    published.sourceAnalysisId = version.sourceAnalysisId = mapped('analysis', published.sourceAnalysisId);
    version.bindingOwnerId = version.publishedBy = owner;
    version.wireDefinition = definition;
    version.definition = convertDefinition(definition);
    body.definition = describeDashboard(published);
  } else if (wire.SourceAnalysisId !== undefined) wire.SourceAnalysisId = mapped('analysis', wire.SourceAnalysisId);
}
