import { verifiedAnswerRegistry } from './verified-answer-model.js';
import { benchmarkRecord, benchmarkRunRecord } from './benchmark-model.js';
import { prepInputs } from './dashboard-revisions.js';
import { inputGrants } from './dashboard-inputs.js';
import { migrationRecord } from './migration-model.js';
import { storedMaterialization } from './stored-tables.js';
import { validateTemplateRecord } from './prep-template-model.js';
import { validateMetricRecord } from './metric-model.js';
import { validateDashboardRecord } from './dashboard-model.js';
import { sourceBody, sourcePolicyLinks } from './source-schema.js';
import { parseBundleResource } from '@opensight/bundle-parser';
import { isRole, QueryEngineError, validateGroupGraph } from '@opensight/query-engine';
import { executionSettings } from './blaze.js';
import { isObject, type JsonObject } from './mapping.js';
import { MetadataError, type SqlConnection } from './metadata-db.js';
import type { AIProvider } from './ai-providers.js';

export const resourceKinds = ['user', 'group', 'folder', 'analysis', 'dashboard', 'dataset', 'prepared-dataset', 'policy', 'source', 'secret', 'ai-config', 'invitation', 'job', 'metric', 'prep-template', 'migration-import', 'benchmark', 'benchmark-run', 'verified-answers'] as const;
export type MetadataKind = typeof resourceKinds[number];
export interface ResourceKey { kind: MetadataKind; id: string; ownerId?: string }
export interface MetadataResource extends ResourceKey { body: JsonObject; version: number }
export interface Scope { tenantId: string; namespaceId: string }
export function invalidMetadata(): never { throw new MetadataError('METADATA_INVALID', 400); }
const identifierPattern = /^[A-Za-z0-9_-]{1,512}$/;
export function identifier(value: unknown): string {
  if (typeof value !== 'string' || !identifierPattern.test(value)) invalidMetadata();
  return value;
}
export function object(value: unknown, fields?: readonly string[]): JsonObject {
  if (!isObject(value) || fields && Object.keys(value).some(k => !fields.includes(k))) invalidMetadata();
  return value;
}
function list(value: unknown): unknown[] { if (!Array.isArray(value) || value.length > 10000) invalidMetadata(); return value; }
function label(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048 || /[\x00-\x1f]/.test(value)) invalidMetadata();
  return value;
}
export function resourceKey(value: ResourceKey): ResourceKey {
  const key = object(value, ['kind', 'id', 'ownerId']);
  if (!resourceKinds.includes(key.kind as MetadataKind)) invalidMetadata();
  const kind = key.kind as MetadataKind, ownerId = key.ownerId === undefined ? undefined : identifier(key.ownerId);
  if (ownerId && !['prepared-dataset', 'source', 'secret', 'migration-import', 'benchmark', 'benchmark-run', 'verified-answers'].includes(kind) || ['prepared-dataset', 'migration-import', 'benchmark', 'benchmark-run'].includes(kind) && !ownerId) invalidMetadata();
  return { kind, id: identifier(key.id), ...(ownerId ? { ownerId } : {}) };
}
function reference(value: unknown): ResourceKey { return resourceKey(object(value) as unknown as ResourceKey); }

function groupMembers(body: JsonObject) {
  object(body, ['name', 'userIds', 'groupIds']); label(body.name);
  const userIds = list(body.userIds).map(identifier);
  if (new Set(userIds).size !== userIds.length) invalidMetadata();
  if (body.groupIds === undefined) return { userIds };
  const groupIds = list(body.groupIds);
  if (groupIds.length > 256 || new Set(groupIds).size !== groupIds.length) invalidMetadata();
  return { userIds, groupIds: groupIds.map(identifier) };
}

/** Resources must come from a single tenant and namespace under the tenant lock. */
export function metadataGroups(scope: Scope, resources: readonly MetadataResource[]) {
  const groups = resources.filter(r => r.kind === 'group').map(r => ({
    id: identifier(r.id), namespaceId: scope.namespaceId, ...groupMembers(r.body)
  }));
  try { return { groups, ...validateGroupGraph(groups) }; }
  catch (error) {
    if (!(error instanceof QueryEngineError)) throw error;
    if (error.code === 'UNKNOWN_PRINCIPAL') throw new MetadataError('METADATA_REFERENCE_INVALID');
    throw new MetadataError(error.code, 400);
  }
}

// A separate AI settings row shares the provider's admin, revision and export rules.
export const aiConsentKey = { kind: 'ai-config', id: 'consent' } as const;
export type AIConsent = { by: string; at: string } & (
  { mode: 'managed'; decision: 'granted' | 'declined' } |
  { mode: 'byo'; decision: 'granted'; provider: Exclude<AIProvider, 'bedrock'> }
);
/** Only a complete, recognized decision can authorize a call or appear in the admin summary. */
export function aiConsent(value: unknown): AIConsent | null {
  if (!isObject(value)) return null;
  const { mode, decision, by, at, provider } = value;
  if (typeof by !== 'string' || !identifierPattern.test(by) || typeof at !== 'string' || new Date(at).toJSON() !== at) return null;
  if (mode === 'managed' && (decision === 'granted' || decision === 'declined') && Object.keys(value).length === 4) {
    return { mode, decision, by, at };
  }
  if (mode === 'byo' && decision === 'granted' && Object.keys(value).length === 5
    && (provider === 'openai' || provider === 'anthropic' || provider === 'openai-compatible')) {
    return { mode, decision, provider, by, at };
  }
  return null;
}

/** Extract every relational reference; caller-supplied tenant/namespace fields are rejected. */
export function resourceLinks(key: ResourceKey, raw: JsonObject): ResourceKey[] {
  resourceKey(key);
  const body = object(raw), links: ResourceKey[] = [];
  const add = (kind: MetadataKind, id: unknown, ownerId?: string) => links.push({ kind, id: identifier(id), ...(ownerId ? { ownerId } : {}) });
  const grants = (value: unknown) => {
    if (value === undefined) return;
    const seen = new Set<string>();
    for (const g of list(value)) {
      const grant = object(g, ['principal', 'role']), p = object(grant.principal, ['type', 'id']);
      if (!['viewer', 'co-owner'].includes(String(grant.role)) || p.type !== 'user' && p.type !== 'group') invalidMetadata();
      const k = JSON.stringify([p.type, p.id]); if (seen.has(k)) invalidMetadata(); seen.add(k);
      add(p.type, p.id);
    }
  };
  if (key.ownerId) add('user', key.ownerId);
  switch (key.kind) {
    case 'verified-answers': {
      verifiedAnswerRegistry(body, key.id);
      add(key.ownerId ? 'prepared-dataset' : 'dataset', key.id, key.ownerId);
      break;
    }
    case 'benchmark': {
      const set = benchmarkRecord(body);
      add(set.datasetKind, set.datasetId, set.datasetKind === 'prepared-dataset' ? key.ownerId : undefined);
      break;
    }
    case 'benchmark-run': {
      const run = benchmarkRunRecord(body);
      add('benchmark', run.setId, key.ownerId);
      add(run.datasetKind, run.datasetId, run.datasetKind === 'prepared-dataset' ? key.ownerId : undefined);
      break;
    }
    case 'migration-import': migrationRecord(body); break;
    case 'prep-template': {
      const template = validateTemplateRecord(body); add('user', template.owner); add('user', template.createdBy);
      for (const v of template.versions) add('user', v.actor);
      break;
    }
    case 'metric': {
      const metric = validateMetricRecord(body); links.push(metric.dataset);
      add('user', metric.createdBy);
      for (const v of metric.versions) add('user', v.actor);
      break;
    }
    case 'user': object(body, ['name', 'role']); label(body.name); if (!isRole(body.role)) invalidMetadata(); break;
    case 'group': {
      const { userIds, groupIds } = groupMembers(body);
      for (const id of userIds) links.push({ kind: 'user', id });
      for (const id of groupIds ?? []) links.push({ kind: 'group', id });
      break;
    }
    case 'folder': object(body, ['name', 'grants', 'updatedAt']); label(body.name); grants(body.grants); break;
    case 'analysis': case 'dashboard': {
      object(body, ['definition', 'folderId', 'grants', 'datasets', 'updatedAt', ...(key.kind === 'dashboard' ? ['published', 'inputGrants'] : ['hasHadVisual'])]);
      const d = object(body.definition), definition = object(d.Definition);
      if (body.hasHadVisual !== undefined && typeof body.hasHadVisual !== 'boolean') invalidMetadata();
      if (d[key.kind === 'analysis' ? 'AnalysisId' : 'DashboardId'] !== key.id) invalidMetadata();
      const declarations = list(definition.DataSetIdentifierDeclarations);
      const bindings = list(body.datasets);
      if (bindings.length !== declarations.length) invalidMetadata();
      for (let i = 0; i < bindings.length; i++) {
        const decl = object(declarations[i]); label(decl.Identifier); label(decl.DataSetArn);
        const ref = reference(bindings[i]); if (ref.kind !== 'dataset' && ref.kind !== 'prepared-dataset') invalidMetadata(); links.push(ref);
      }
      if (body.inputGrants !== undefined && !body.published) invalidMetadata();
      if (key.kind === 'dashboard' && body.published !== undefined) {
        validateDashboardRecord(body.published, key.id);
        const published = body.published as import('./dashboard-model.js').DashboardRecord;
        if (!Array.isArray(published.versions) || published.id !== key.id) invalidMetadata();
        for (const [version, grants] of inputGrants(body.inputGrants)) {
          const v = published.versions.find(v => v.version === version);
          if (!v) invalidMetadata();
          for (const grant of grants) {
            add(grant.principal.type, grant.principal.id);
            for (const input of grant.inputs) add('source', input.sourceId, v.bindingOwnerId);
          }
        }
        for (const v of published.versions) for (const binding of Object.values(v.datasetBindings)) {
          links.push(resourceKey({ ...binding, ...(binding.kind === 'prepared-dataset' ? { ownerId: v.bindingOwnerId } : {}) }));
        }
      }
      if (body.folderId !== null) add('folder', body.folderId);
      grants(body.grants); break;
    }
    case 'dataset': {
      object(body, ['definition', 'sources']); object(body.definition);
      for (const value of list(body.sources)) { const ref = reference(value); if (ref.kind !== 'source') invalidMetadata(); links.push(ref); }
      break;
    }
    case 'prepared-dataset': {
      object(body, ['resource', 'execution', 'updatedAt', 'materialization', 'storedReservationBytes']);
      const r = parseBundleResource(body.resource);
      if (r.resourceType !== 'dataset' || r.dataSetId !== key.id || !r.opensightPrep) invalidMetadata();
      if (body.execution !== undefined) executionSettings(body.execution);
      if (body.materialization !== undefined) storedMaterialization(body.materialization);
      if (body.storedReservationBytes !== undefined && (!Number.isSafeInteger(body.storedReservationBytes) || Number(body.storedReservationBytes) < 0)) invalidMetadata();
      const p = r.opensightPrep;
      for (const input of prepInputs(p)) {
        if (typeof input === 'string') add('source', input, key.ownerId);
        else if ('dataset' in input) add('prepared-dataset', input.dataset, key.ownerId);
      }
      break;
    }
    case 'policy': {
      object(body, ['datasetId', 'dataSetArn', 'rowLevel', 'rowRules', 'columnGrants', 'protectedColumns']);
      add('dataset', body.datasetId); label(body.dataSetArn);
      if (typeof body.rowLevel !== 'boolean') invalidMetadata();
      for (const rule of [...list(body.rowRules), ...list(body.columnGrants ?? [])]) {
        const r = object(rule); identifier(r.id);
        for (const principal of list(r.principals)) {
          const p = object(principal, ['type', 'id']); if (p.type !== 'user' && p.type !== 'group') invalidMetadata(); add(p.type, p.id);
        }
      }
      break;
    }
    case 'source': {
      object(body, ['binding', 'secretId', 'policy']); object(body.binding);
      if ([3, 4, 5, 6, 7].includes(Number(object(body.binding).version))) links.push(...sourcePolicyLinks(sourceBody(body)));
      if (body.secretId !== undefined) add('secret', body.secretId, key.ownerId);
      break;
    }
    case 'secret': {
      object(body, ['ciphertext', 'aadVersion']);
      if (body.aadVersion !== 2 || typeof body.ciphertext !== 'string') invalidMetadata();
      const parts = body.ciphertext.split('.');
      if (parts.length !== 3 || parts.some(p => !p || Buffer.from(p, 'base64').toString('base64') !== p) || Buffer.from(parts[0]!, 'base64').length !== 12 || Buffer.from(parts[1]!, 'base64').length !== 16) invalidMetadata();
      break;
    }
    case 'ai-config': {
      if (key.id === aiConsentKey.id) {
        if (!aiConsent(body)) invalidMetadata();
        break;
      }
      object(body, ['mode', 'provider', 'model', 'baseUrl', 'secretId']);
      if (body.mode !== undefined && !['managed', 'byo', 'off'].includes(String(body.mode))) invalidMetadata();
      if (body.provider === undefined && ['managed', 'off'].includes(String(body.mode))) { if (Object.keys(body).length !== 1) invalidMetadata(); break; }
      if (!['openai', 'anthropic', 'openai-compatible', 'bedrock'].includes(String(body.provider))) invalidMetadata(); label(body.model);
      if (body.baseUrl !== undefined) {
        const u = new URL(label(body.baseUrl)); if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) invalidMetadata();
      }
      if (body.secretId !== undefined) add('secret', body.secretId);
      break;
    }
    case 'invitation': {
      object(body, ['name', 'role', 'invitedBy', 'expiresAt', 'tokenHash']); label(body.name); add('user', body.invitedBy);
      if (!isRole(body.role) || typeof body.tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(body.tokenHash) || typeof body.expiresAt !== 'string' || !Number.isFinite(Date.parse(body.expiresAt))) invalidMetadata();
      break;
    }
    case 'job': {
      // H1 retains migration evidence. H7 owns execution in its private tables.
      object(body, ['collection', 'record', 'references', 'executionDisabled']);
      label(body.collection); object(body.record); if (body.executionDisabled !== true) invalidMetadata();
      for (const ref of list(body.references)) links.push(reference(ref));
      break;
    }
  }
  return [...new Map(links.map(l => [JSON.stringify([l.kind, l.ownerId ?? '', l.id]), l])).values()];
}

export async function insertResource(c: SqlConnection, scope: Scope, key: ResourceKey, body: JsonObject, version = 1): Promise<void> {
  const links = resourceLinks(key, body);
  await c.query('INSERT INTO h1_resources (tenant_id, namespace_id, kind, owner_id, resource_id, body, version) VALUES (?,?,?,?,?,?,?)',
    [scope.tenantId, scope.namespaceId, key.kind, key.ownerId ?? '', key.id, JSON.stringify(body), version]);
  await insertLinks(c, scope, key, links);
}
export async function insertLinks(c: SqlConnection, scope: Scope, key: ResourceKey, links: ResourceKey[]): Promise<void> {
  for (const ref of links) await c.query('INSERT INTO h1_links VALUES (?,?,?,?,?,?,?,?)',
    [scope.tenantId, scope.namespaceId, key.kind, key.ownerId ?? '', key.id, ref.kind, ref.ownerId ?? '', ref.id]);
}
