import { isDeepStrictEqual } from 'node:util';
import { VerifiedAnswerStore } from './verified-answer-store.js';
import { verifiedAnswerRegistry } from './verified-answer-model.js';
import { BenchmarkStore } from './benchmark-store.js';
import type { BenchmarkDataset } from './benchmark-model.js';
import type { DashboardPins } from './dashboard-revisions.js';
import { inputGrants, type DashboardUse } from './dashboard-inputs.js';
import { grantAllows } from './embed-content.js';
import { migrationRecord, type MigrationWrite } from './migration-model.js';
import { projectDefinition } from '@opensight/bundle-parser';
import { retainGeneration, RetainedGenerations } from './retained-generations.js';
import { checkStoredQuota, storedMaterialization, type StoredMaterialization } from './stored-tables.js';
import { AssetCatalog, assetKey, type MetricDiscoveryItem, type MetricDiscoveryPage, type MetricListPage } from './asset-model.js';
import { MetricCatalog, guardMetricView, metricDataset, metricDiscoveryError, metricRecord, metricView } from './metric-model.js';
import { changeDashboard, changeDashboardGrants, checkPublishSource, describeDashboard, dashboardVersion, type DashboardRecord, type DashboardChange } from './dashboard-model.js';
import type { AssetGrant } from './organization.js';
import { hasCapability, isRole, type MetricDataset, type MetricResolution, type PublishedMetric } from '@opensight/query-engine';
import { MetadataError, missing, type Database, type SqlConnection, type SqlRow } from './metadata-db.js';
import { identifier, insertLinks, insertResource, metadataGroups, object, resourceKey, resourceKinds, resourceLinks, type MetadataKind, type MetadataResource, type ResourceKey, type Scope } from './metadata-resources.js';
import type { JsonObject } from './mapping.js';
import { appendMetadataEvent } from './metadata-outbox.js';
import { resourceBytes, type HostedUsage } from './hosted-usage.js';
import { expiredUpload, isPersonalVersion, sourceBody } from './source-schema.js';
import type { RetryCommit } from './retry-store.js';

export interface TenantContext extends Scope { readonly userId: string; readonly authorizationRevision: number; readonly delegated?: boolean }
export interface Revisions { authorization: number; policy: number; configuration: number }
type SourceCapability = 'build' | 'view' | 'ai';
function requireSourceCapability(user: JsonObject, capability: SourceCapability): void {
  if (capability === 'view' ? !isRole(user.role) : !hasCapability(user.role, capability)) throw new MetadataError('SOURCE_ACCESS_DENIED', 403);
}
export type MetadataEdit = { key: ResourceKey; expectedVersion: number; body: JsonObject | null };
export type MetadataWriteGuard = <T>(write: (validate: () => Promise<void>, connection?: SqlConnection, recheck?: () => Promise<void>) => Promise<T>) => Promise<T>;
const predicates = 'tenant_id = ? AND namespace_id = ? AND kind = ? AND owner_id = ? AND resource_id = ?';
const scopeValues = (context: Scope) => [context.tenantId, context.namespaceId];
const keyValues = (context: Scope, key: ResourceKey) => [...scopeValues(context), key.kind, key.ownerId ?? '', key.id];
export function resource(row: SqlRow): MetadataResource {
  return { kind: row.kind as MetadataKind, id: String(row.resource_id), ...(row.owner_id ? { ownerId: String(row.owner_id) } : {}), body: JSON.parse(String(row.body)) as JsonObject, version: Number(row.version) };
}
async function loadGroups(c: SqlConnection, scope: Scope) {
  const rows = await c.query("SELECT * FROM h1_resources WHERE tenant_id = ? AND namespace_id = ? AND kind = 'group' ORDER BY resource_id", scopeValues(scope));
  const resources = rows.map(resource);
  return { resources, ...metadataGroups(scope, resources) };
}

/** H1 data access boundary. Pass only server-verified identities to the verifier seam.
 * Operator access is a separate object/pool, never a tenant capability or HTTP field. */
export class TenantMetadata {
  readonly #contexts = new WeakSet<TenantContext>();
  readonly #writeGuards = new WeakMap<TenantContext, MetadataWriteGuard>();
  readonly retainedGenerations: RetainedGenerations;
  constructor(private readonly tenantDatabase: Database, private readonly membershipDatabase: Database, readonly usage?: HostedUsage) {
    this.retainedGenerations = new RetainedGenerations(tenantDatabase, () => this.usage);
  }

  /** Dialect of the tenant database, for SQL-side byte aggregation in
   * resourceBytes (issue #571). Undefined when the adapter cannot name one,
   * which keeps callers on the legacy full-scan path. */
  get tenantDialect(): 'sqlite' | 'postgres' | undefined {
    return this.tenantDatabase.dialect;
  }

  async authenticate<T>(credential: T, verify: (credential: T) => Promise<{ namespaceId: string; userId: string; delegated?: boolean } | undefined>): Promise<TenantContext> {
    const identity = await verify(credential);
    if (!identity) throw new MetadataError('PRINCIPAL_REQUIRED', 401);
    const namespaceId = identifier(identity.namespaceId), userId = identifier(identity.userId);
    return this.membershipDatabase.transaction(async c => {
      const rows = await c.query(`SELECT n.tenant_id, r."authorization" FROM h1_namespaces n
        JOIN h1_tenants t ON t.tenant_id = n.tenant_id
        JOIN h1_revisions r ON r.tenant_id = n.tenant_id AND r.namespace_id = n.namespace_id
        JOIN h1_resources u ON u.tenant_id = n.tenant_id AND u.namespace_id = n.namespace_id AND u.kind = 'user' AND u.owner_id = ''
        WHERE n.namespace_id = ? AND u.resource_id = ? AND t.state = 'active'`, [namespaceId, userId]);
      if (!rows[0]) throw new MetadataError('UNKNOWN_PRINCIPAL', 403);
      const context = Object.freeze({ tenantId: String(rows[0].tenant_id), namespaceId, userId, authorizationRevision: Number(rows[0].authorization), ...(identity.delegated ? { delegated: true } : {}) });
      this.#contexts.add(context); return context;
    });
  }
  assertContext(context: TenantContext): void {
    if (!context || !this.#contexts.has(context)) throw new MetadataError('TENANT_CONTEXT_REQUIRED', 401);
  }
  /** Issue #383: an audit-only context for an actor the delegation layer has
   * already verified. Unlike authenticate(), this does not require the tenant
   * to still be active — a suspension landing after verification must not
   * erase the record of a denial decided while the member was verified. The
   * result may only attribute audit records; it is never a data-access
   * admission (every data path re-runs authenticate()/checked()). */
  async verifiedAuditContext(actor: { tenantId: string; namespaceId: string; userId: string }): Promise<TenantContext> {
    const tenantId = identifier(actor.tenantId), namespaceId = identifier(actor.namespaceId), userId = identifier(actor.userId);
    return this.membershipDatabase.transaction(async c => {
      const rows = await c.query(`SELECT r."authorization" FROM h1_namespaces n
        JOIN h1_revisions r ON r.tenant_id = n.tenant_id AND r.namespace_id = n.namespace_id
        WHERE n.tenant_id = ? AND n.namespace_id = ?`, [tenantId, namespaceId]);
      if (!rows[0]) throw new MetadataError('UNKNOWN_PRINCIPAL', 403);
      const context = Object.freeze({ tenantId, namespaceId, userId, authorizationRevision: Number(rows[0].authorization), delegated: true as const });
      this.#contexts.add(context); return context;
    });
  }
  /** Additional server-owned authority, checked inside the durable write lock. */
  guardWrites(context: TenantContext, guard: MetadataWriteGuard): void {
    this.assertContext(context);
    if (this.#writeGuards.has(context)) throw new MetadataError('TENANT_CONTEXT_REQUIRED', 401);
    this.#writeGuards.set(context, guard);
  }
  private key(context: TenantContext, key: ResourceKey): ResourceKey {
    const normalized = resourceKey(key);
    if (normalized.ownerId && normalized.ownerId !== context.userId) missing();
    return normalized;
  }
  private async checked<T>(context: TenantContext, work: (c: SqlConnection, revisions: Revisions, user: JsonObject) => Promise<T>, writes = false): Promise<T> {
    this.assertContext(context);
    const transaction = async (validate?: () => Promise<void>, connection?: SqlConnection, recheck?: () => Promise<void>): Promise<T> => {
      const checkedWork = async (c: SqlConnection): Promise<T> => {
        // Preview and save admission can read concurrently. FOR SHARE still
        // conflicts with the tenant update taken by edits and lifecycle changes.
        const tenantLock = !writes && this.tenantDatabase.dialect === 'postgres'
          ? "SELECT version FROM h1_tenants WHERE tenant_id = ? AND state = 'active' FOR SHARE"
          : "UPDATE h1_tenants SET version = version WHERE tenant_id = ? AND state = 'active' RETURNING version";
        const tenants = await c.query(tenantLock, [context.tenantId]);
        if (!tenants.length) throw new MetadataError('TENANT_UNAVAILABLE', 403);
        await validate?.();
        const rows = await c.query('SELECT "authorization", policy, configuration FROM h1_revisions WHERE tenant_id = ? AND namespace_id = ?', scopeValues(context));
        const rev = rows[0];
        if (!rev || Number(rev.authorization) !== context.authorizationRevision) throw new MetadataError('AUTHORIZATION_REVISED', 403);
        const users = await c.query(`SELECT body FROM h1_resources WHERE ${predicates}`, keyValues(context, { kind: 'user', id: context.userId }));
        if (!users[0]) throw new MetadataError('UNKNOWN_PRINCIPAL', 403);
        const before = writes && this.usage ? await this.usage.storageBytes(c, context) : 0;
        const result = await work(c, { authorization: Number(rev.authorization), policy: Number(rev.policy), configuration: Number(rev.configuration) }, JSON.parse(String(users[0].body)) as JsonObject);
        if (writes) await this.usage?.storage(c, context, before);
        // #392: a write guard's admission check runs before the mutation, but
        // time can advance during the mutation and the final usage accounting.
        // Run the guard's commit-time recheck immediately before this
        // transaction returns for commit, so a deadline crossed mid-write
        // (e.g. an embed session expiring) rolls back the change and its
        // receipt instead of committing after expiry. The recheck is the
        // guard's own narrow callback, not a second admission validation:
        // the write itself may legitimately advance tenant revisions the
        // admission check compares against the caller's snapshot.
        await recheck?.();
        return result;
      };
      return connection ? checkedWork(connection) : this.tenantDatabase.transaction(checkedWork, context);
    };
    const guard = writes ? this.#writeGuards.get(context) : undefined;
    return guard ? guard(transaction) : transaction();
  }
  async get(context: TenantContext, key: ResourceKey): Promise<MetadataResource> {
    return this.checked(context, async c => {
      const normalized = this.key(context, key);
      if (normalized.kind === 'group') return (await loadGroups(c, context)).resources.find(r => r.id === normalized.id) ?? missing();
      const rows = await c.query(`SELECT * FROM h1_resources WHERE ${predicates}`, keyValues(context, normalized));
      return rows[0] ? resource(rows[0]) : missing();
    });
  }
  /** Owner materialization pointer/status update, serialized with quota and definition
   * edits. It does not change the recipe version or authorization revisions. */
  async materialization(context: TenantContext, id: string, version: number,
    update: { value?: StoredMaterialization; reserve?: number; expectedGeneration?: string | null;
      expectedDependencies?: readonly { id: string; version: number; generation: string }[] }, expected?: Revisions): Promise<void> {
    await this.checked(context, async (c, revisions, user) => {
      if (!hasCapability(user.role as Parameters<typeof hasCapability>[0], 'build')) throw new MetadataError('METADATA_WRITE_FORBIDDEN', 403);
      if (expected && JSON.stringify(revisions) !== JSON.stringify(expected)) throw new MetadataError('METADATA_REVISED', 403);
      const key = this.key(context, { kind: 'prepared-dataset', id, ownerId: context.userId });
      const row = (await c.query(`SELECT * FROM h1_resources WHERE ${predicates}`, keyValues(context, key)))[0];
      if (!row) missing();
      const current = resource(row);
      if (current.version !== version) throw new MetadataError('STORED_DEFINITION_CHANGED', 409);
      // Generation compare-and-swap: a status-only write captured against an
      // older generation must never replace a newer generation pointer — the
      // older generation's file may already be removed (#305).
      if (update.value && update.expectedGeneration !== undefined) {
        const currentGeneration = current.body.materialization === undefined ? null : object(current.body.materialization).generation ?? null;
        if (currentGeneration !== update.expectedGeneration) throw new MetadataError('STORED_GENERATION_CHANGED', 409);
      }
      // The tenant transaction serializes these checks with child refreshes and
      // definition edits. A check before artifact writing would leave a race
      // before this parent pointer becomes visible (#306).
      for (const dependency of update.expectedDependencies ?? []) {
        const childKey = this.key(context, { kind: 'prepared-dataset', id: dependency.id, ownerId: context.userId });
        const childRow = (await c.query(`SELECT * FROM h1_resources WHERE ${predicates}`, keyValues(context, childKey)))[0];
        if (!childRow) throw new MetadataError('STORED_DEFINITION_CHANGED', 409);
        const child = resource(childRow);
        if (child.version !== dependency.version || object(child.body.execution).mode !== 'STORED') throw new MetadataError('STORED_DEFINITION_CHANGED', 409);
        const generation = child.body.materialization === undefined ? null : object(child.body.materialization).generation ?? null;
        if (generation !== dependency.generation) throw new MetadataError('STORED_GENERATION_CHANGED', 409);
      }
      const body = { ...current.body };
      if (object(body.execution).mode !== 'STORED') throw new MetadataError('STORED_MODE_REQUIRED', 409);
      if (update.reserve !== undefined) {
        if (!Number.isSafeInteger(update.reserve) || update.reserve < 0) throw new MetadataError('METADATA_INVALID', 400);
        body.storedReservationBytes = update.reserve;
      }
      if (update.value) {
        if (current.body.materialization !== undefined) {
          const previous = storedMaterialization(current.body.materialization);
          if (previous.generation !== update.value.generation) {
            // Transfer the old pointer's charge in the same commit as the swap.
            // Both a deferred unlink and a crash before remove() leave it billed.
            await retainGeneration(c, context, context.userId, id, previous.generation, previous.bytes);
          }
        }
        body.materialization = JSON.parse(JSON.stringify(update.value)) as JsonObject;
      }
      resourceLinks(key, body);
      await c.query(`UPDATE h1_resources SET body = ? WHERE ${predicates}`, [JSON.stringify(body), ...keyValues(context, key)]);
      if (update.reserve !== undefined && update.reserve > 0) {
        // Read the same gauge used for reporting, including this transaction's
        // proposed reservation. A refusal rolls back the write before execution.
        const total = this.usage ? await this.usage.storageBytes(c, context) : await resourceBytes(c, context, this.tenantDatabase.dialect);
        checkStoredQuota(this.usage?.entitlement(context).storageBytes ?? Number.MAX_SAFE_INTEGER, total - update.reserve, update.reserve);
      }
      await appendMetadataEvent(c, context, 'prepared.materialization.changed');
    }, true);
  }
  /** Trusted published-dashboard executor only: read recipe metadata in the reader's
   * tenant, pinned to the publisher. This grants neither source nor secret access;
   * callers must first authorize the durable dashboard/version. No HTTP route. */
  async dashboardRecipe(context: TenantContext, ownerId: string, id: string): Promise<MetadataResource> {
    return this.checked(context, async c => {
      const key = resourceKey({ kind: 'prepared-dataset', ownerId, id });
      const rows = await c.query(`SELECT * FROM h1_resources WHERE ${predicates}`, keyValues(context, key));
      return rows[0] ? resource(rows[0]) : missing();
    });
  }
  /** Only an explicit grant on this durable version can resolve a publisher's
   * upload. Re-run the asset and principal checks before opening a payload. */
  async dashboardInput(context: TenantContext, use: DashboardUse, id: string, payload?: Revisions) {
    return this.checked(context, async (c, revisions, user) => {
      if (payload && JSON.stringify(revisions) !== JSON.stringify(payload)) throw new MetadataError('METADATA_REVISED', 403);
      requireSourceCapability(user, 'view');
      const read = async (key: ResourceKey) => {
        const row = (await c.query(`SELECT * FROM h1_resources WHERE ${predicates}`, keyValues(context, resourceKey(key))))[0];
        return row ? resource(row) : missing();
      };
      const dashboard = await read({ kind: 'dashboard', id: use.dashboardId });
      if (!dashboard.body.published) missing();
      const version = dashboardVersion(dashboard.body.published as DashboardRecord, use.version);
      const bindings = Object.values(version.datasetBindings);
      if (version.bindingOwnerId !== use.ownerId || bindings.length !== 1 || bindings[0]!.kind !== 'prepared-dataset' || bindings[0]!.id !== use.datasetId) missing();
      const grants = inputGrants(dashboard.body.inputGrants).get(use.version);
      if (!grants && !payload) return undefined; // D-85: only the reader's own source can match.
      const groups = (await c.query("SELECT * FROM h1_resources WHERE tenant_id = ? AND namespace_id = ? AND kind = 'group'", scopeValues(context))).map(resource);
      const catalog = new AssetCatalog(context, [{ kind: 'user', id: context.userId, version: 1, body: user }, ...groups]);
      if (dashboard.body.folderId != null) catalog.resources.push(await read({ kind: 'folder', id: identifier(dashboard.body.folderId) }));
      catalog.require(dashboard);
      // No administrator bypass for the upload, even when asset access is implicit.
      if (!grants?.length) missing();
      const matches = grants.filter(g => g.principal.type === 'user' ? g.principal.id === context.userId
        : catalog.memberships.has(g.principal.id));
      if (!matches.length || matches.some(g => !g.inputs.some(i => i.sourceId === id))) missing();
      const source = await read({ kind: 'source', ownerId: version.bindingOwnerId, id });
      const body = sourceBody(source.body);
      if (body.binding.connectorId !== 'file') missing();
      const secret = payload && body.secretId ? await read({ kind: 'secret', ownerId: version.bindingOwnerId, id: body.secretId }) : undefined;
      return { source, grants: matches, secret };
    });
  }
  /** Trusted embedded asset reader: follows only durable dataset links in this tenant.
   * There is no HTTP route for this method, and no prepared-dataset traversal. */
  async embedDatasetSource(context: TenantContext, datasetId: string): Promise<{ source: MetadataResource; secret?: MetadataResource }> {
    return this.checked(context, async c => {
      const rows = await c.query(`SELECT * FROM h1_resources WHERE ${predicates}`, keyValues(context, { kind: 'dataset', id: identifier(datasetId) }));
      if (!rows[0]) missing();
      const body = resource(rows[0]).body;
      if (!Array.isArray(body.sources) || body.sources.length !== 1) throw new MetadataError('EMBED_DATASET_UNSUPPORTED', 422);
      const ref = resourceKey(body.sources[0] as ResourceKey);
      if (ref.kind !== 'source' || !ref.ownerId) throw new MetadataError('EMBED_SOURCE_UNRESOLVED', 403);
      const sources = await c.query(`SELECT * FROM h1_resources WHERE ${predicates}`, keyValues(context, ref));
      if (!sources[0]) missing();
      const source = resource(sources[0]);
      const { binding } = sourceBody(source.body);
      if (isPersonalVersion(binding.version)) throw new MetadataError('EMBED_SOURCE_UNRESOLVED', 403);
      if (binding.version === 4) return { source };
      if (typeof source.body.secretId !== 'string') throw new MetadataError('SOURCE_SECRET_REQUIRED', 403);
      const secrets = await c.query(`SELECT * FROM h1_resources WHERE ${predicates}`, keyValues(context, { kind: 'secret', id: identifier(source.body.secretId), ownerId: ref.ownerId }));
      if (!secrets[0]) missing();
      return { source, secret: resource(secrets[0]) };
    });
  }
  async list(context: TenantContext, kind: MetadataKind): Promise<MetadataResource[]> {
    return this.checked(context, async c => {
      if (!resourceKinds.includes(kind)) throw new MetadataError('METADATA_INVALID', 400);
      if (kind === 'group') return (await loadGroups(c, context)).resources;
      const rows = await c.query("SELECT * FROM h1_resources WHERE tenant_id = ? AND namespace_id = ? AND kind = ? AND owner_id IN ('',?) ORDER BY resource_id, owner_id", [...scopeValues(context), kind, context.userId]);
      return rows.map(resource);
    });
  }
  async revisions(context: TenantContext): Promise<Revisions> { return this.checked(context, async (_c, revisions) => revisions); }
  async groupMemberships(context: TenantContext): Promise<ReadonlySet<string>> {
    return this.checked(context, async c => (await loadGroups(c, context)).groupsForUser(context));
  }
  async sourceCapability(context: TenantContext, capability: SourceCapability): Promise<Revisions> {
    return this.checked(context, async (_c, revisions, user) => {
      requireSourceCapability(user, capability);
      return revisions;
    });
  }
  /** Read the role, revisions and RLS principals under one tenant lock. Source
   * lookup remains on the caller's owner- or embed-scoped adapter. */
  async sourcePrincipals(context: TenantContext, capability: SourceCapability) {
    return this.checked(context, async (c, revisions, user) => {
      requireSourceCapability(user, capability);
      const rows = await c.query(`SELECT kind, resource_id, body, version FROM h1_resources WHERE tenant_id = ? AND namespace_id = ?
        AND kind IN ('user','group') AND owner_id IN ('',?) ORDER BY resource_id, owner_id`, [...scopeValues(context), context.userId]);
      const users = rows.filter(r => r.kind === 'user').map(r => ({ id: String(r.resource_id), namespaceId: context.namespaceId }));
      const { groups } = metadataGroups(context, rows.filter(r => r.kind === 'group').map(resource));
      return { users, groups, revisions };
    });
  }
  async assertRevisions(context: TenantContext, expected: Revisions, additional: readonly Revisions[] = []): Promise<void> {
    await this.checked(context, async (_c, current) => {
      const matches = (s: Revisions) => current.authorization === s.authorization && current.policy === s.policy && current.configuration === s.configuration;
      if (!matches(expected) || !additional.every(matches)) throw new MetadataError('METADATA_REVISED', 403);
    });
  }
  async put(context: TenantContext, key: ResourceKey, body: JsonObject, expectedVersion = 0): Promise<void> {
    await this.batch(context, [{ key, body, expectedVersion }]);
  }
  async remove(context: TenantContext, key: ResourceKey, expectedVersion: number): Promise<void> {
    await this.batch(context, [{ key, body: null, expectedVersion }]);
  }
  /** Author-only definition edits. Callers cannot replace grants or folder placement. */
  async saveEmbeddedAnalysis(context: TenantContext, asset: MetadataResource, expected: Revisions): Promise<void> {
    await this.checked(context, async (c, revisions, user) => {
      if (!hasCapability(user.role as Parameters<typeof hasCapability>[0], 'build') || asset.kind !== 'analysis') throw new MetadataError('METADATA_WRITE_FORBIDDEN', 403);
      if (JSON.stringify(revisions) !== JSON.stringify(expected)) throw new MetadataError('METADATA_REVISED', 403);
      const key = resourceKey({ kind: 'analysis', id: asset.id });
      const prior = (await c.query(`SELECT * FROM h1_resources WHERE ${predicates}`, keyValues(context, key)))[0];
      if (Number(prior?.version ?? 0) !== asset.version) throw new MetadataError('METADATA_CONFLICT');
      const old = prior ? JSON.parse(String(prior.body)) as JsonObject : { folderId: null };
      await this.analysisWriteAccess(c, context, user, old);
      const body: JsonObject = { ...old, hasHadVisual: old.hasHadVisual === true || asset.body.hasHadVisual === true, definition: asset.body.definition, datasets: asset.body.datasets, updatedAt: new Date().toISOString() };
      if (!prior) await insertResource(c, context, key, body);
      else {
        await c.query(`DELETE FROM h1_links WHERE ${predicates}`, keyValues(context, key));
        await c.query(`UPDATE h1_resources SET body = ?, version = version + 1 WHERE ${predicates}`, [JSON.stringify(body), ...keyValues(context, key)]);
        await insertLinks(c, context, key, resourceLinks(key, body));
      }
      await c.query('UPDATE h1_revisions SET "authorization" = "authorization" + 1 WHERE tenant_id = ? AND namespace_id = ?', scopeValues(context));
      await appendMetadataEvent(c, context, 'analysis.saved');
    }, true);
  }
  private async analysisWriteAccess(c: SqlConnection, context: TenantContext, user: JsonObject, old: JsonObject): Promise<void> {
      const memberships = (await loadGroups(c, context)).groupsForUser(context);
      const allows = (grants: unknown) => grantAllows(grants, context.userId, memberships, user.role === 'administrator', true);
      if (!allows(old.grants)) throw new MetadataError('METADATA_WRITE_FORBIDDEN', 403);
      if (old.folderId) {
        const folder = (await c.query(`SELECT body FROM h1_resources WHERE ${predicates}`, keyValues(context, { kind: 'folder', id: String(old.folderId) })))[0];
        if (!folder || !allows((JSON.parse(String(folder.body)) as JsonObject).grants)) throw new MetadataError('METADATA_WRITE_FORBIDDEN', 403);
      }
  }
  /** D-44/D-45: grant-aware author writes, CAS and revision check in one transaction.
   * Only definitions and server-resolved dataset links may change. */
  async mutateAnalysis(context: TenantContext, id: string, replacement: Pick<JsonObject, 'definition' | 'datasets'> & { hasHadVisual?: boolean } | null, expectedVersion: number, expected: Revisions, receipt?: RetryCommit): Promise<void> {
    await this.checked(context, async (c, revisions, user) => {
      if (!hasCapability(user.role as Parameters<typeof hasCapability>[0], 'build')) throw new MetadataError('METADATA_WRITE_FORBIDDEN', 403);
      const key = resourceKey({ kind: 'analysis', id });
      const prior = (await c.query(`SELECT * FROM h1_resources WHERE ${predicates}`, keyValues(context, key)))[0];
      if (!prior && (expectedVersion !== 0 || replacement === null)) missing();
      const old = prior ? JSON.parse(String(prior.body)) as JsonObject : { folderId: null, grants: [{ principal: { type: 'user', id: context.userId }, role: 'co-owner' }] };
      await this.analysisWriteAccess(c, context, user, old);
      if (Number(prior?.version ?? 0) !== expectedVersion) throw new MetadataError('METADATA_CONFLICT');
      if (JSON.stringify(revisions) !== JSON.stringify(expected)) throw new MetadataError('METADATA_REVISED', 403);
      if (replacement === null) {
        // Sever the mutable republish link, keeping every frozen definition byte-stable.
        const dashboards = await c.query("SELECT * FROM h1_resources WHERE tenant_id = ? AND namespace_id = ? AND kind = 'dashboard'", scopeValues(context));
        for (const row of dashboards) {
          const dashboard = resource(row), published = dashboard.body.published as DashboardRecord | undefined;
          if (published?.sourceAnalysisId !== id || !published.sourceActive) continue;
          published.sourceActive = false;
          await c.query(`UPDATE h1_resources SET body = ?, version = version + 1 WHERE ${predicates}`, [JSON.stringify(dashboard.body), ...keyValues(context, dashboard)]);
        }
        await c.query(`DELETE FROM h1_links WHERE ${predicates}`, keyValues(context, key));
        await c.query(`DELETE FROM h1_resources WHERE ${predicates}`, keyValues(context, key));
      } else {
        const body: JsonObject = { ...old, hasHadVisual: old.hasHadVisual === true || replacement.hasHadVisual === true, definition: replacement.definition, datasets: replacement.datasets, updatedAt: new Date().toISOString() };
        // Server-owned prepared links cannot adopt another user's owner scope.
        for (const ref of resourceLinks(key, body)) if (ref.kind === 'prepared-dataset' && ref.ownerId !== context.userId) missing();
        if (!prior) await insertResource(c, context, key, body);
        else {
          await c.query(`DELETE FROM h1_links WHERE ${predicates}`, keyValues(context, key));
          await c.query(`UPDATE h1_resources SET body = ?, version = version + 1 WHERE ${predicates}`, [JSON.stringify(body), ...keyValues(context, key)]);
          await insertLinks(c, context, key, resourceLinks(key, body));
        }
      }
      // Working-definition CAS is independent of security/data revisions.
      // Advancing those would revoke both concurrent writers' bearer sessions
      // and turn the required stale-version 409 into authentication failures.
      // Reads always check current asset/folder grants and dataset admission.
      await appendMetadataEvent(c, context, replacement ? 'analysis.saved' : 'analysis.deleted');
      await receipt?.persist?.(c);
    }, true);
  }
  /** D-97: stage the original bundle/report and admit bound working analyses atomically.
   * No unresolved metadata links, copied grants, publication or source credentials. */
  async importBundle(context: TenantContext, write: MigrationWrite, expected: Revisions, receipt?: RetryCommit): Promise<void> {
    const input = structuredClone(write);
    await this.checked(context, async (c, revisions, user) => {
      if (!hasCapability(user.role as Parameters<typeof hasCapability>[0], 'build')) throw new MetadataError('METADATA_WRITE_FORBIDDEN', 403);
      if (JSON.stringify(revisions) !== JSON.stringify(expected)) throw new MetadataError('METADATA_REVISED', 403);
      const key = this.key(context, { kind: 'migration-import', id: input.id, ownerId: context.userId });
      if ((await c.query(`SELECT version FROM h1_resources WHERE ${predicates}`, keyValues(context, key))).length) throw new MetadataError('MIGRATION_IMPORT_CONFLICT', 409);
      migrationRecord(input.record as unknown as JsonObject);
      for (const analysis of input.analyses) {
        const target = resourceKey({ kind: 'analysis', id: analysis.id });
        if ((await c.query(`SELECT version FROM h1_resources WHERE ${predicates}`, keyValues(context, target))).length) throw new MetadataError('MIGRATION_IMPORT_CONFLICT', 409);
        const body: JsonObject = { definition: { AnalysisId: analysis.id, Name: analysis.name, Definition: projectDefinition(analysis.definition) },
          folderId: null, grants: [{ principal: { type: 'user', id: context.userId }, role: 'co-owner' }],
          hasHadVisual: !!analysis.definition.sheets?.some(s => s.visuals?.length),
          datasets: analysis.definition.dataSetIdentifierDeclarations.map(d => {
            const ref = analysis.datasetBindings[d.identifier]!;
            return { ...ref, ...(ref.kind === 'prepared-dataset' ? { ownerId: context.userId } : {}) };
          }) };
        await insertResource(c, context, target, body);
      }
      await insertResource(c, context, key, input.record as unknown as JsonObject);
      await appendMetadataEvent(c, context, 'migration.imported');
      await receipt?.persist?.(c);
    }, true);
  }
  async importReport(context: TenantContext, id: string) {
    const record = await this.get(context, { kind: 'migration-import', id, ownerId: context.userId });
    return migrationRecord(record.body).report;
  }
  /** Publication, latest-version CAS, grants and source checks share one transaction. */
  async mutateDashboard(context: TenantContext, id: string, change: DashboardChange, expected: Revisions, receipt?: (record: DashboardRecord | null) => RetryCommit): Promise<DashboardRecord | null> {
    return this.checked(context, async (c, revisions, user) => {
      if (JSON.stringify(revisions) !== JSON.stringify(expected)) throw new MetadataError('METADATA_REVISED', 403);
      const key = resourceKey({ kind: 'dashboard', id });
      const row = (await c.query(`SELECT * FROM h1_resources WHERE ${predicates}`, keyValues(context, key)))[0];
      const old: JsonObject = row ? resource(row).body : { folderId: null, grants: [{ principal: { type: 'user', id: context.userId }, role: 'co-owner' }] };
      if (change.kind === 'share') {
        if (user.role !== 'administrator') throw new MetadataError('METADATA_WRITE_FORBIDDEN', 403);
      } else {
        if (!hasCapability(user.role as Parameters<typeof hasCapability>[0], 'build')) throw new MetadataError('METADATA_WRITE_FORBIDDEN', 403);
        if (change.kind === 'publish') {
          const source = (await c.query(`SELECT * FROM h1_resources WHERE ${predicates}`, keyValues(context, { kind: 'analysis', id: change.source.id })))[0];
          if (!source) missing();
          await this.analysisWriteAccess(c, context, user, resource(source).body);
          checkPublishSource(change, Number(source.version));
        } else await this.analysisWriteAccess(c, context, user, old);
      }
      if (row && !old.published) throw new MetadataError('DASHBOARD_SOURCE_MISMATCH', 409);
      const next = changeDashboard(old.published as DashboardRecord | undefined, change, context.userId);
      if (row) await c.query(`DELETE FROM h1_links WHERE ${predicates}`, keyValues(context, key));
      if (!next) await c.query(`DELETE FROM h1_resources WHERE ${predicates}`, keyValues(context, key));
      else {
        const v = dashboardVersion(next);
        const body: JsonObject = { ...old, updatedAt: new Date().toISOString(), published: next, definition: describeDashboard(next), datasets: v.definition.dataSetIdentifierDeclarations.map(d => {
          const b = v.datasetBindings[d.identifier]!;
          return { ...b, ...(b.kind === 'prepared-dataset' ? { ownerId: v.bindingOwnerId } : {}) };
        }) };
        if (old.inputGrants !== undefined) {
          const retained = [...inputGrants(old.inputGrants)].filter(([version]) => next.versions.some(v => v.version === version));
          if (retained.length) body.inputGrants = Object.fromEntries(retained);
          else delete body.inputGrants;
        }
        if (change.kind === 'share') body.grants = changeDashboardGrants(old.grants as AssetGrant[] | undefined, change);
        if (!row) await insertResource(c, context, key, body);
        else {
          await c.query(`UPDATE h1_resources SET body = ?, version = version + 1 WHERE ${predicates}`, [JSON.stringify(body), ...keyValues(context, key)]);
          await insertLinks(c, context, key, resourceLinks(key, body));
        }
      }
      if (old.inputGrants !== undefined) await c.query('UPDATE h1_revisions SET configuration = configuration + 1 WHERE tenant_id = ? AND namespace_id = ?', scopeValues(context));
      await appendMetadataEvent(c, context, `dashboard.${change.kind}`);
      await receipt?.(next).persist?.(c);
      return next;
    }, true);
  }
  /** Trusted metric consumers only; dataset/data admission remains the caller's responsibility. */
  async metricExecution(context: TenantContext, ref: MetricDataset, pins?: DashboardPins): Promise<MetricResolution> {
    return this.readMetrics(context, ref, !pins, (catalog, dataset) => catalog.execution(dataset, pins));
  }
  async metricVocabulary(context: TenantContext, ref: MetricDataset, pins?: DashboardPins): Promise<PublishedMetric[]> {
    return this.readMetrics(context, ref, false, (catalog, dataset) => catalog.vocabulary(dataset, pins));
  }
  /** List shared dataset descriptors, then authorize only the requested page
   * using namespace principals, policies and that page's physical sources. */
  async metricDiscovery(context: TenantContext, paging: () => { offset: number; limit: number }): Promise<MetricDiscoveryPage> {
    return this.checked(context, async (c, _revisions, user) => {
      const rows = await c.query("SELECT * FROM h1_resources WHERE tenant_id = ? AND namespace_id = ? AND kind IN ('dataset','prepared-dataset')", scopeValues(context));
      const datasets = rows.map(resource);
      const userResource: MetadataResource = { kind: 'user', id: context.userId, version: 1, body: user };
      // Authorization precedes paging validation, as on the catalog path.
      new AssetCatalog(context, [userResource, ...datasets]).build();
      const page = paging();
      const descriptors = datasets.map(r => {
        const dataset = metricDataset({ kind: r.kind, id: r.id, ...(r.ownerId ? { ownerId: r.ownerId } : {}) });
        const wire = object(r.body.definition ?? r.body.resource), name = r.kind === 'dataset' ? object(wire.DataSet ?? wire).Name : wire.name;
        // canPublish consults only the user and this dataset, so a two-row
        // catalog per descriptor keeps the pass linear instead of re-scanning
        // the dataset array for every row.
        const canPublish = new MetricCatalog(new AssetCatalog(context, [userResource, r])).canPublish(dataset);
        return { dataset, name: String(name ?? r.id), canPublish, owned: r.ownerId === context.userId };
      }).sort((a, b) => a.name.localeCompare(b.name) || JSON.stringify(a.dataset).localeCompare(JSON.stringify(b.dataset)));
      const items: MetricDiscoveryItem[] = [];
      const slice = descriptors.slice(page.offset, page.offset + page.limit);
      if (slice.length) {
        const security = await c.query("SELECT * FROM h1_resources WHERE tenant_id = ? AND namespace_id = ? AND kind IN ('policy','user','group')", scopeValues(context));
        const assets = new AssetCatalog(context, [...security.map(resource), ...datasets]);
        const catalog = new MetricCatalog(assets);
        for (const descriptor of slice) {
          try {
            const ref = descriptor.dataset;
            if (ref.kind === 'prepared-dataset') {
              const { sourceIds } = catalog.preparedInputs(ref);
              const ids = [...sourceIds].filter(id => !assets.find('source', id, ref.ownerId));
              if (ids.length) {
                const sources = await c.query(`SELECT * FROM h1_resources WHERE tenant_id = ? AND namespace_id = ? AND kind = 'source' AND owner_id = ? AND resource_id IN (${ids.map(() => '?').join(',')})`, [...scopeValues(context), ref.ownerId!, ...ids]);
                assets.resources.push(...sources.map(resource));
              }
            }
            items.push(catalog.discoveryItem(descriptor));
          } catch (error) { items.push(metricDiscoveryError(descriptor, error)); }
        }
      }
      return { total: descriptors.length, offset: page.offset, items };
    });
  }
  /** #434: the paged summary implementation below is the fast path. A stored
   * body the SQL JSON extraction cannot read (Postgres jsonb rejects a
   * \\u0000 escape or a lone surrogate that JSON.parse — and therefore the
   * pre-#434 list — accepts) falls back to the legacy full-body read in a
   * fresh transaction, so such a body degrades performance for its tenant
   * instead of breaking the list. */
  async metricList(context: TenantContext, filter: MetricDataset | undefined, paging: () => { offset: number; limit: number }): Promise<MetricListPage> {
    try { return await this.metricListPaged(context, filter, paging); }
    catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      const message = error instanceof Error ? error.message : '';
      if (code !== '22P02' && !/malformed JSON|JSON path|Unicode escape|invalid input syntax for type json/i.test(message)) throw error;
      return this.metricListLegacy(context, filter, paging);
    }
  }
  /** The pre-#434 list (#390): every metric and dataset body through the
   * catalog. Kept only as the extraction-failure fallback above. */
  private async metricListLegacy(context: TenantContext, filter: MetricDataset | undefined, paging: () => { offset: number; limit: number }): Promise<MetricListPage> {
    return this.checked(context, async (c, _revisions, user) => {
      const metricRows = filter
        ? await c.query(`SELECT r.* FROM h1_links l JOIN h1_resources r
            ON r.tenant_id = l.tenant_id AND r.namespace_id = l.namespace_id AND r.kind = l.kind AND r.owner_id = l.owner_id AND r.resource_id = l.resource_id
            WHERE l.tenant_id = ? AND l.namespace_id = ? AND l.kind = 'metric' AND l.target_kind = ? AND l.target_owner = ? AND l.target_id = ?
            ORDER BY r.resource_id`, [...scopeValues(context), filter.kind, filter.ownerId ?? '', filter.id])
        : await c.query("SELECT * FROM h1_resources WHERE tenant_id = ? AND namespace_id = ? AND kind = 'metric'", scopeValues(context));
      const datasetRows = await c.query("SELECT * FROM h1_resources WHERE tenant_id = ? AND namespace_id = ? AND kind IN ('dataset','prepared-dataset')", scopeValues(context));
      const catalog = new AssetCatalog(context, [{ kind: 'user', id: context.userId, version: 1, body: user }, ...metricRows.map(resource), ...datasetRows.map(resource)]);
      const metrics = new MetricCatalog(catalog);
      const records = metrics.list(filter).sort((a, b) => a.id.localeCompare(b.id));
      const page = paging();
      const slice = records.slice(page.offset, page.offset + page.limit);
      for (const r of slice) guardMetricView(metrics, r);
      return { total: records.length, offset: page.offset, items: slice.map(r => metricView(metrics, r)),
        ...(filter ? { canCreate: ['administrator', 'author', 'author_ai'].includes(String(user.role)), canPublish: metrics.canPublish(filter) } : {}) };
    });
  }
  /** #390/#434: governed-metric list without the catalog clone and without
   * loading full histories. SQL projects a summary of every metric (dataset
   * reference, creator, published version) — bodies, with their version
   * histories, are fetched only for the requested page. Dataset existence is
   * a keyed set over light key columns; dataset bodies are fetched only for
   * datasets a draft's publish check, the filter, or a page item needs.
   * Visibility mirrors MetricCatalog.get/canEdit/canPublish exactly, and
   * views are built — and their field-name PII guards run — for the page
   * only, exactly as the route's in-transaction path. */
  private async metricListPaged(context: TenantContext, filter: MetricDataset | undefined, paging: () => { offset: number; limit: number }): Promise<MetricListPage> {
    return this.checked(context, async (c, _revisions, user) => {
      const pg = this.tenantDatabase.dialect === 'postgres';
      // Postgres jsonb rejects the \\u0000 escape JSON.parse accepts; the
      // summary never reads free text, so neutralizing that one escape in
      // the projection is safe (identifiers cannot contain it). Anything
      // else extraction rejects is the caller's legacy fallback above.
      const doc = pg ? `(replace(r.body, '\\u0000', '\\ufffd')::jsonb)` : 'r.body';
      const summary = pg
        ? `r.resource_id AS metric_id, (${doc} -> 'dataset' ->> 'kind') AS dataset_kind, (${doc} -> 'dataset' ->> 'id') AS dataset_id, (${doc} -> 'dataset' ->> 'ownerId') AS dataset_owner, CASE WHEN (${doc} -> 'dataset' -> 'ownerId') IS NULL THEN NULL WHEN (${doc} -> 'dataset' ->> 'ownerId') IS NULL THEN 'null' ELSE 'text' END AS dataset_owner_state, (${doc} ->> 'createdBy') AS created_by, (${doc} ->> 'publishedVersion') AS published_version, CASE WHEN (${doc} -> 'publishedVersion') IS NULL THEN NULL WHEN (${doc} ->> 'publishedVersion') IS NULL THEN 'null' ELSE 'value' END AS published_state`
        : `r.resource_id AS metric_id, json_extract(r.body, '$.dataset.kind') AS dataset_kind, json_extract(r.body, '$.dataset.id') AS dataset_id, json_extract(r.body, '$.dataset.ownerId') AS dataset_owner, json_type(r.body, '$.dataset.ownerId') AS dataset_owner_state, json_extract(r.body, '$.createdBy') AS created_by, json_extract(r.body, '$.publishedVersion') AS published_version, json_type(r.body, '$.publishedVersion') AS published_state`;
      // A filtered list reads only the metrics linked to that dataset (the
      // h1_links join readMetrics uses); an unfiltered list is scoped to the
      // metric rows themselves.
      const summaryRows = filter
        ? await c.query(`SELECT ${summary} FROM h1_links l JOIN h1_resources r
            ON r.tenant_id = l.tenant_id AND r.namespace_id = l.namespace_id AND r.kind = l.kind AND r.owner_id = l.owner_id AND r.resource_id = l.resource_id
            WHERE l.tenant_id = ? AND l.namespace_id = ? AND l.kind = 'metric' AND l.target_kind = ? AND l.target_owner = ? AND l.target_id = ?
            ORDER BY r.resource_id`, [...scopeValues(context), filter.kind, filter.ownerId ?? '', filter.id])
        : await c.query(`SELECT ${summary} FROM h1_resources r WHERE r.tenant_id = ? AND r.namespace_id = ? AND r.kind = 'metric'`, scopeValues(context));
      const summaries = summaryRows.map(row => ({
        id: String(row.metric_id),
        // A JSON-null ownerId is a malformed reference the catalog lookup
        // can never match (stored rows carry no ownerId key for it), so the
        // dataset stays undefined and fails/skips exactly as it did there.
        dataset: (typeof row.dataset_kind === 'string' && typeof row.dataset_id === 'string' && row.dataset_owner_state !== 'null'
          ? { kind: row.dataset_kind, id: row.dataset_id, ...(typeof row.dataset_owner === 'string' ? { ownerId: row.dataset_owner } : {}) }
          : undefined) as MetricDataset | undefined,
        createdBy: typeof row.created_by === 'string' ? row.created_by : '',
        // Absent publishedVersion is not JSON null: the catalog path tests
        // `=== null`, so an absent field reads as published, not as a draft.
        publishedVersion: row.published_state == null ? undefined : row.published_state === 'null' ? null : Number(row.published_version),
      }));
      // Dataset existence over key columns only — no dataset body is parsed
      // to answer it. A metric whose dataset is gone fails the whole list,
      // exactly as MetricCatalog.dataset() does on the catalog path.
      const datasetKeyRows = await c.query("SELECT kind, owner_id, resource_id FROM h1_resources WHERE tenant_id = ? AND namespace_id = ? AND kind IN ('dataset','prepared-dataset')", scopeValues(context));
      const datasetKeys = new Set(datasetKeyRows.map(row => assetKey({ kind: row.kind as MetadataKind, id: String(row.resource_id), ...(row.owner_id ? { ownerId: String(row.owner_id) } : {}) })));
      const datasetBodies = new Map<string, MetadataResource>();
      const loadDataset = async (ref: MetricDataset): Promise<MetadataResource> => {
        const key = assetKey(ref), cached = datasetBodies.get(key);
        if (cached) return cached;
        if (!datasetKeys.has(key)) throw new MetadataError('METRIC_DATASET_NOT_FOUND', 404);
        const rows = await c.query(`SELECT * FROM h1_resources WHERE ${predicates}`, keyValues(context, ref));
        if (!rows[0]) throw new MetadataError('METRIC_DATASET_NOT_FOUND', 404);
        const entry = resource(rows[0]); datasetBodies.set(key, entry); return entry;
      };
      // MetricCatalog.canPublish, keyed: administrator, then build
      // capability, then dataset ownership or all-owned sources.
      const canPublish = async (ref: MetricDataset): Promise<boolean> => {
        if (String(user.role) === 'administrator') return true;
        if (!hasCapability(user.role as Parameters<typeof hasCapability>[0], 'build')) return false;
        if (ref.ownerId) return ref.ownerId === context.userId;
        const sources = (await loadDataset(ref)).body.sources as { ownerId?: string }[] | undefined;
        return !!sources?.length && sources.every(s => s.ownerId === context.userId);
      };
      if (filter && !datasetKeys.has(assetKey(filter))) throw new MetadataError('METRIC_DATASET_NOT_FOUND', 404);
      const visible: typeof summaries = [];
      for (const entry of summaries) {
        // The catalog list filters on the metric body's own dataset
        // reference, so a stale link to a different dataset neither lists
        // the metric under the filter nor fails the list over it.
        if (filter && (!entry.dataset || assetKey(entry.dataset) !== assetKey(filter))) continue;
        if (!entry.dataset || !datasetKeys.has(assetKey(entry.dataset))) throw new MetadataError('METRIC_DATASET_NOT_FOUND', 404);
        if (entry.publishedVersion !== null) { visible.push(entry); continue; }
        // MetricCatalog.get hides a draft the caller cannot edit:
        // canEdit = build capability && (canPublish || own draft).
        if (hasCapability(user.role as Parameters<typeof hasCapability>[0], 'build')
          && (entry.createdBy === context.userId || await canPublish(entry.dataset))) visible.push(entry);
      }
      visible.sort((a, b) => a.id.localeCompare(b.id));
      // Lookup/validation errors precede paging errors, as on the catalog path.
      const page = paging();
      const slice = visible.slice(page.offset, page.offset + page.limit);
      const items: unknown[] = [];
      if (slice.length) {
        const ids = slice.map(entry => entry.id);
        const metricRows = await c.query(`SELECT * FROM h1_resources WHERE tenant_id = ? AND namespace_id = ? AND kind = 'metric' AND resource_id IN (${ids.map(() => '?').join(',')})`, [...scopeValues(context), ...ids]);
        const byId = new Map(metricRows.map(row => { const entry = resource(row); return [entry.id, entry] as const; }));
        const pageDatasets = new Map<string, MetadataResource>();
        for (const entry of slice) pageDatasets.set(assetKey(entry.dataset!), await loadDataset(entry.dataset!));
        const catalog = new AssetCatalog(context, [{ kind: 'user', id: context.userId, version: 1, body: user },
          ...slice.map(entry => byId.get(entry.id)!), ...pageDatasets.values()]);
        const metrics = new MetricCatalog(catalog);
        for (const entry of slice) {
          const record = byId.get(entry.id)!;
          guardMetricView(metrics, record);
          items.push(metricView(metrics, record));
        }
      }
      return { total: visible.length, offset: page.offset, items,
        ...(filter ? { canCreate: ['administrator', 'author', 'author_ai'].includes(String(user.role)), canPublish: await canPublish(filter) } : {}) };
    });
  }
  /** Targeted digest authorization (#231): the same checks digestMetricAccess
   * always ran inside assetTransaction — published state, folder existence and
   * metric/dataset grants for one principal — over only the rows those checks
   * read: the principal, every group (grant evaluation needs memberships), the
   * metric, its dataset and the dataset's folder chain. Audience resolution
   * calls this once per recipient, so it must never clone the workspace
   * catalog the way assetTransaction does (#172's scaling problem). */
  async digestMetricAccess(context: TenantContext, metricId: string): Promise<MetricDataset> {
    return this.checked(context, async (c, _revisions, user) => {
      const resources: MetadataResource[] = [{ kind: 'user', id: context.userId, version: 1, body: user }];
      const groups = await c.query("SELECT * FROM h1_resources WHERE tenant_id = ? AND namespace_id = ? AND kind = 'group'", scopeValues(context));
      resources.push(...groups.map(resource));
      const load = async (key: ResourceKey): Promise<MetadataResource | undefined> => {
        const rows = await c.query(`SELECT * FROM h1_resources WHERE ${predicates}`, keyValues(context, key));
        if (!rows[0]) return undefined;
        const entry = resource(rows[0]); resources.push(entry); return entry;
      };
      const metric = await load({ kind: 'metric', id: metricId });
      const ref = metric ? (metric.body as { dataset?: unknown }).dataset : undefined;
      const datasetKey = ref && typeof ref === 'object' && !Array.isArray(ref) ? ref as { kind?: unknown; id?: unknown; ownerId?: unknown } : undefined;
      const dataset = datasetKey && typeof datasetKey.kind === 'string' && typeof datasetKey.id === 'string'
        ? await load({ kind: datasetKey.kind as MetadataKind, id: datasetKey.id, ...(typeof datasetKey.ownerId === 'string' ? { ownerId: datasetKey.ownerId } : {}) })
        : undefined;
      // Folder chain: folder() also resolves each ancestor folder's grants.
      const seen = new Set<string>();
      for (let folderId = dataset?.body.folderId; folderId != null && !seen.has(String(folderId)); ) {
        seen.add(String(folderId));
        const folder = await load({ kind: 'folder', id: String(folderId) });
        folderId = folder?.body.folderId;
      }
      const a = new AssetCatalog(context, resources), catalog = new MetricCatalog(a), record = catalog.get(metricId), b = metricRecord(record);
      if (b.publishedVersion === null) throw new MetadataError('METRIC_NOT_PUBLISHED', 409);
      const loaded = catalog.dataset(b.dataset);
      if (loaded.body.folderId != null) a.folder(String(loaded.body.folderId));
      if (!a.allows(record.body.grants) || !a.allows(loaded.body.grants)) throw new MetadataError('DIGEST_VIEW_FORBIDDEN', 403);
      return b.dataset;
    });
  }
  private async readMetrics<T>(context: TenantContext, ref: MetricDataset, execution: boolean, read: (catalog: MetricCatalog, dataset: MetricDataset) => T): Promise<T> {
    const dataset = { ...ref };
    return this.checked(context, async (c, _revisions, user) => {
      // execution/vocabulary -> published/list/get need only the current user,
      // the exact dataset and ALL its linked metrics (including hidden drafts).
      // canEdit/canPublish inspect that user's role and dataset ownership/source
      // references, never source bodies, creator users, groups or folders. The
      // synthetic user version is unused: checked() already read its current body.
      // execution additionally walks prepared input/append dataset references;
      // joins terminate that walk, and vocabulary never walks it or calls schema().
      // Keep absent rows absent and cycles in the catalog so MetricCatalog retains
      // its own named errors/short circuits, including vocabulary's empty result.
      const resources: MetadataResource[] = [{ kind: 'user', id: context.userId, version: 1, body: user }];
      const seen = new Set<string>();
      const load = async (ref: MetricDataset): Promise<void> => {
        const key = assetKey(ref); if (seen.has(key)) return; seen.add(key);
        const rows = await c.query(`SELECT * FROM h1_resources WHERE ${predicates}`, keyValues(context, ref));
        if (!rows[0]) return;
        const entry = resource(rows[0]); resources.push(entry);
        if (!execution || ref.kind !== 'prepared-dataset') return;
        const pipeline = object(object(entry.body.resource).opensightPrep) as unknown as import('@opensight/bundle-parser/prep').PrepPipeline;
        if (pipeline.steps.some(step => step.kind === 'join')) return;
        for (const input of [pipeline.input, ...pipeline.steps.flatMap(step => step.kind === 'append' ? [step.config.source] : [])]) {
          if (input && typeof input === 'object' && 'dataset' in input) await load({ ...ref, id: String(input.dataset) });
        }
      };
      await load(dataset);
      const rows = await c.query(`SELECT r.* FROM h1_links l JOIN h1_resources r
        ON r.tenant_id = l.tenant_id AND r.namespace_id = l.namespace_id AND r.kind = l.kind AND r.owner_id = l.owner_id AND r.resource_id = l.resource_id
        WHERE l.tenant_id = ? AND l.namespace_id = ? AND l.kind = 'metric' AND l.target_kind = ? AND l.target_owner = ? AND l.target_id = ?
        ORDER BY r.resource_id`, [...scopeValues(context), dataset.kind, dataset.ownerId ?? '', dataset.id]);
      resources.push(...rows.map(resource));
      return read(new MetricCatalog(new AssetCatalog(context, resources)), dataset);
    });
  }
  /** The server-resolved dataset key also identifies its ordered registry.
   * A prepared binding carries its owner, including on a shared dashboard. */
  async verifiedAnswerTransaction<T>(context: TenantContext, dataset: MetricDataset, stamp: Revisions, write: boolean,
    work: (store: VerifiedAnswerStore) => T, receipt?: (result: T) => RetryCommit | undefined): Promise<T> {
    const ref = resourceKey(dataset);
    const key: ResourceKey = { ...ref, kind: 'verified-answers' };
    return this.checked(context, async (c, current, user) => {
      if (current.authorization !== stamp.authorization || current.policy !== stamp.policy || current.configuration !== stamp.configuration) {
        throw new MetadataError('METADATA_REVISED', 403);
      }
      if (write) {
        requireSourceCapability(user, 'build');
        this.key(context, key);
      }
      const args = keyValues(context, key);
      const [row] = await c.query(`SELECT body FROM h1_resources WHERE ${predicates}`, args);
      const entries = row ? verifiedAnswerRegistry(JSON.parse(String(row.body)), ref.id) : [];
      const result = work(new VerifiedAnswerStore(entries, ref.id, context.userId));
      if (write) {
        if (!entries.length) await c.query(`DELETE FROM h1_resources WHERE ${predicates}`, args);
        else if (!row) await insertResource(c, context, key, { entries });
        else await c.query(`UPDATE h1_resources SET body = ?, version = version + 1 WHERE ${predicates}`, [JSON.stringify({ entries }), ...args]);
        await appendMetadataEvent(c, context, 'verified-answers.changed');
        await receipt?.(result)?.persist?.(c);
      }
      return result;
    }, write);
  }

  /** A dataset was resolved through HostedAI before this short transaction.
   * Fence changes to the principal, inputs or policy since that resolution. */
  async benchmarkTransaction<T>(context: TenantContext, dataset: BenchmarkDataset, stamp: Revisions, write: boolean,
    work: (store: BenchmarkStore) => Promise<T>, receipt?: (result: T) => RetryCommit | undefined): Promise<T> {
    return this.checked(context, async (c, current, user) => {
      if (current.authorization !== stamp.authorization || current.policy !== stamp.policy || current.configuration !== stamp.configuration) {
        throw new MetadataError('METADATA_REVISED', 403);
      }
      requireSourceCapability(user, 'ai');
      requireSourceCapability(user, 'build');
      const result = await work(new BenchmarkStore(c, context, dataset, current));
      if (write) {
        await appendMetadataEvent(c, context, 'benchmarks.changed');
        await receipt?.(result)?.persist?.(c);
      }
      return result;
    }, write);
  }

  /** Assets use the same tenant lock, links, quota accounting and durable rows as authoring. */
  async assetTransaction<T>(context: TenantContext, write: boolean, work: (catalog: AssetCatalog) => T, receipt?: (result: T) => RetryCommit): Promise<T> {
    return this.checked(context, async c => {
      const rows = await c.query("SELECT * FROM h1_resources WHERE tenant_id = ? AND namespace_id = ? AND kind IN ('user','group','folder','analysis','dashboard','prepared-dataset','dataset','metric','prep-template','source')", scopeValues(context));
      const before = rows.map(resource), catalog = new AssetCatalog(context, structuredClone(before));
      const result = work(catalog);
      if (!write) return result;
      const old = new Map(before.map(r => [assetKey(r), r])), next = new Map(catalog.resources.map(r => [assetKey(r), r]));
      const changed = catalog.resources.filter(r => JSON.stringify(r) !== JSON.stringify(old.get(assetKey(r))));
      const removed = before.filter(r => !next.has(assetKey(r)));
      for (const r of [...changed, ...removed]) {
        if (r.ownerId && r.ownerId !== context.userId) missing();
        if (!['analysis', 'dashboard', 'folder', 'prepared-dataset', 'metric', 'prep-template'].includes(r.kind)) throw new MetadataError('METADATA_WRITE_FORBIDDEN', 403);
        await c.query(`DELETE FROM h1_links WHERE ${predicates}`, keyValues(context, r));
      }
      for (const r of changed) {
        const key: ResourceKey = { kind: r.kind, id: r.id, ...(r.ownerId ? { ownerId: r.ownerId } : {}) };
        const links = resourceLinks(key, r.body);
        const prior = old.get(assetKey(r));
        if (!prior) await insertResource(c, context, key, r.body, r.version);
        else {
          // A local user may have retired since an earlier version. Keep
          // that actor in immutable history without recreating a live FK.
          // New authors and current owners still require a real user.
          const historical = new Set<string>();
          if (r.kind === 'metric' || r.kind === 'prep-template') {
            for (const version of prior.body.versions as { actor: string }[]) {
              if (version.actor !== r.body.owner && !old.has(assetKey({ kind: 'user', id: version.actor }))) historical.add(version.actor);
            }
          }
          await c.query(`UPDATE h1_resources SET body = ?, version = ? WHERE ${predicates}`, [JSON.stringify(r.body), r.version, ...keyValues(context, r)]);
          await insertLinks(c, context, key, links.filter(ref => ref.kind !== 'user' || !historical.has(ref.id)));
        }
      }
      for (const r of removed) {
        const refs = await c.query('SELECT kind FROM h1_links WHERE tenant_id = ? AND namespace_id = ? AND target_kind = ? AND target_owner = ? AND target_id = ?', [...scopeValues(context), r.kind, r.ownerId ?? '', r.id]);
        if (refs.length) throw new MetadataError('ASSET_DELETE_REFERENCED', 409);
        if (r.kind === 'prepared-dataset') await this.retainDeletedGeneration(c, context, r, r.body);
        await c.query(`DELETE FROM h1_resources WHERE ${predicates}`, keyValues(context, r));
      }
      if (removed.some(r => r.kind === 'prepared-dataset') || changed.some(r => r.kind === 'metric' || r.kind === 'prep-template')) await c.query('UPDATE h1_revisions SET configuration = configuration + 1 WHERE tenant_id = ? AND namespace_id = ?', scopeValues(context));
      // Fail in-flight reads, cached results and retries closed when input or
      // surrounding asset access changes, including the last grant's removal.
      const affected = [...changed, ...removed];
      if (affected.some(r => r.kind === 'dashboard' && (r.body.inputGrants || old.get(assetKey(r))?.body.inputGrants)
        || r.kind === 'folder' && before.some(d => d.kind === 'dashboard' && d.body.inputGrants && d.body.folderId === r.id))) {
        await c.query('UPDATE h1_revisions SET configuration = configuration + 1 WHERE tenant_id = ? AND namespace_id = ?', scopeValues(context));
      }
      if (changed.length || removed.length) await appendMetadataEvent(c, context, 'assets.changed');
      await receipt?.(result).persist?.(c);
      return result;
    }, write);
  }
  private async retainDeletedGeneration(c: SqlConnection, scope: Scope, key: ResourceKey, body: JsonObject): Promise<void> {
    if (body.materialization === undefined) return;
    const { generation, bytes } = storedMaterialization(body.materialization);
    await retainGeneration(c, scope, key.ownerId!, key.id, generation, bytes);
  }
  async batch(context: TenantContext, edits: readonly MetadataEdit[], expectedRevisions?: Revisions, receipt?: RetryCommit): Promise<void> {
    this.assertContext(context);
    // Snapshot before awaiting; caller mutation cannot change a checked write mid-transaction.
    const changes = structuredClone(edits);
    await this.checked(context, async (c, _revisions, user) => {
      if (expectedRevisions && Object.keys(expectedRevisions).some(k => expectedRevisions[k as keyof Revisions] !== _revisions[k as keyof Revisions])) throw new MetadataError('METADATA_REVISED', 403);
      const seen = new Set<string>();
      let sourcePolicyChanged = false;
      for (const edit of changes) {
        const key = this.key(context, edit.key), encoded = JSON.stringify(keyValues(context, key));
        if (seen.has(encoded) || !Number.isSafeInteger(edit.expectedVersion) || edit.expectedVersion < 0) throw new MetadataError('METADATA_INVALID', 400);
        seen.add(encoded);
        const capability = key.ownerId ? 'build' : 'admin';
        if (!hasCapability(user.role as Parameters<typeof hasCapability>[0], capability)) throw new MetadataError('METADATA_WRITE_FORBIDDEN', 403);
        // A personal connection is accessible only to its owner. A new one,
        // credential rotation or retirement invalidates results through the
        // configuration revision. Policy changes still revoke sessions.
        const personal = key.kind === 'source' && key.ownerId === context.userId && edit.body && isPersonalVersion(object(edit.body.binding).version);
        const removingSource = key.kind === 'source' && key.ownerId === context.userId && edit.body === null;
        if (key.kind === 'source' && !personal && !removingSource) sourcePolicyChanged = true;
        if (edit.expectedVersion === 0 && edit.body !== null) await insertResource(c, context, key, edit.body);
        else {
          const columns = key.kind === 'prepared-dataset' || personal || removingSource ? 'version, body' : 'version';
          const [existing] = await c.query(`SELECT ${columns} FROM h1_resources WHERE ${predicates}`, keyValues(context, key));
          if (!existing) missing();
          if (Number(existing.version) !== edit.expectedVersion) throw new MetadataError('METADATA_CONFLICT');
          if (personal) {
            const old = object(JSON.parse(String(existing.body)));
            if (!isPersonalVersion(object(old.binding).version) || !isDeepStrictEqual(old.policy, edit.body?.policy)) sourcePolicyChanged = true;
          }
          if (removingSource) {
            // Like the expiry sweep, removing an already unusable upload only
            // advances configuration. Check the stored binding under the lock.
            const old = object(JSON.parse(String(existing.body)));
            const version = object(old.binding).version;
            if ((version !== 3 && version !== 4) || !expiredUpload(sourceBody(old).binding, Date.now())) sourcePolicyChanged = true;
          }
          await c.query(`DELETE FROM h1_links WHERE ${predicates}`, keyValues(context, key));
          if (edit.body === null) {
            if (key.kind === 'prepared-dataset') await this.retainDeletedGeneration(c, context, key, object(JSON.parse(String(existing.body))));
            await c.query(`DELETE FROM h1_resources WHERE ${predicates}`, keyValues(context, key));
          } else {
            const body = object(edit.body);
            if (key.kind === 'prepared-dataset') {
              // A refresh can change both fields without advancing the recipe version.
              // Read them from the current row under the tenant lock.
              const current = object(JSON.parse(String(existing.body)));
              body.materialization = current.materialization;
              body.storedReservationBytes = current.storedReservationBytes;
            }
            const links = resourceLinks(key, body);
            await c.query(`UPDATE h1_resources SET body = ?, version = version + 1 WHERE ${predicates}`, [JSON.stringify(body), ...keyValues(context, key)]);
            await insertLinks(c, context, key, links);
          }
        }
      }
      if (changes.length) {
        // Check the final graph, including forward references in this batch, before commit.
        if (changes.some(e => e.key.kind === 'group')) await loadGroups(c, context);
        const authorization = changes.some(e => ['user', 'group', 'folder', 'analysis', 'dashboard', 'policy', 'invitation'].includes(e.key.kind)) ? 1 : 0;
        const policy = sourcePolicyChanged || changes.some(e => e.key.kind === 'policy') ? 1 : 0;
        const configuration = changes.some(e => ['dataset', 'prepared-dataset', 'source', 'secret', 'ai-config'].includes(e.key.kind)) ? 1 : 0;
        await c.query('UPDATE h1_revisions SET "authorization" = "authorization" + ?, policy = policy + ?, configuration = configuration + ? WHERE tenant_id = ? AND namespace_id = ?',
          [authorization, policy, configuration, ...scopeValues(context)]);
        await appendMetadataEvent(c, context, 'metadata.changed');
      }
      // A caller-owned idempotency receipt persists in this same transaction
      // (#430, following mutateAnalysis): a capacity failure or interruption
      // rolls the edits back with it instead of leaving a durable write whose
      // retry receipt records failure.
      await receipt?.persist?.(c);
    }, true);
  }
}
