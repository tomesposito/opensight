import { verifiedAnswerRegistry, type VerifiedAnswer } from './verified-answer-model.js';
import { VerifiedAnswerStore } from './verified-answer-store.js';
import { randomUUID } from 'node:crypto';
import { resourceLinks } from './metadata-resources.js';
import { isRole, hasCapability, validateGroupGraph, type Role, type Capability } from '@opensight/query-engine';
import { validateOrganization, type Folder, type OrganizedAsset } from './organization.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { QueryEngineError, validatePolicy, validateRowRule, validateColumnGrant, type BoundColumn, type DatasetPolicy, type SecurityContext, type SecurityGroup, type SecurityUser } from '@opensight/query-engine';
import { AutomationStore } from './automation-store.js';
import { method, routeId, send } from './automation-routes.js';
import { id, record, invalid } from './schedule.js';
import { readBody, RequestError, SecurityError } from './query.js';

export interface Identity { namespaceId: string; userId: string; /** True when the caller acts under a scoped delegation (e.g. an MCP access token), not as the member directly. Delegated callers never inherit administrator-only projections. */ delegated?: boolean }
export interface User extends SecurityUser { name: string; role: Role }
export interface Group extends SecurityGroup { name: string }
export interface Invitation { id: string; namespaceId: string; name: string; role: Role; invitedBy: string; expiresAt: string; tokenHash: string }
export interface SecurityState {
  version: 1;
  invitations?: Invitation[];
  rendererScopes?: { namespaceId: string; tenantId: string }[];
  folders?: Folder[];
  assets?: OrganizedAsset[];
  templates?: { namespaceId: string; resource: import('./metadata-resources.js').MetadataResource }[];
  verifiedAnswers?: { namespaceId: string; entries: VerifiedAnswer[] }[];
  metrics?: { namespaceId: string; resource: import('./metadata-resources.js').MetadataResource }[];
  namespaces: { id: string; name: string }[];
  users: User[];
  groups: Group[];
  datasets: (DatasetPolicy & { datasetId: string })[];
}
export interface SecurityOptions {
  /** Verify credentials server-side. Never resolve identity from user/group headers or query bodies. */
  authenticate(request: IncomingMessage): Identity | undefined | Promise<Identity | undefined>;
  initialState: Omit<SecurityState, 'users'> & { users: (Omit<User, 'role'> & { role: Role | 'admin' })[] };
  storePath?: string;
}
export { SecurityError } from './query.js';
export const emptySecurityState = (): SecurityState => ({ version: 1, namespaces: [{ id: 'default', name: 'Default' }], users: [], groups: [], datasets: [] });
function name(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 512 || /[\x00-\x1f]/.test(raw)) invalid('$.name', 'expected a name');
  return raw;
}
function rows(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw) || raw.length > 256) invalid('$', 'expected at most 256 resources');
  return raw as Record<string, unknown>[];
}
export function groupFields(r: Record<string, unknown>): Pick<Group, 'name' | 'userIds' | 'groupIds'> {
  if (!Array.isArray(r.userIds) || r.userIds.length > 256) invalid('$.userIds', 'expected user IDs');
  const fields = { name: name(r.name), userIds: r.userIds.map(v => id(v, '$.userIds')) };
  if (r.groupIds === undefined) return fields;
  if (!Array.isArray(r.groupIds) || r.groupIds.length > 256) invalid('$.groupIds', 'expected group IDs');
  return { ...fields, groupIds: r.groupIds.map(v => id(v, '$.groupIds')) };
}
export function validateSecurityState(raw: unknown, columns: readonly BoundColumn[]): SecurityState {
  const s = record(raw, ['version', 'namespaces', 'users', 'groups', 'datasets', 'folders', 'assets', 'invitations', 'metrics', 'templates', 'rendererScopes', 'verifiedAnswers']);
  if (s.version !== 1) invalid('$.version', 'expected 1');
  const namespaces = rows(s.namespaces).map(r => { record(r, ['id', 'name']); return { id: id(r.id, '$.id'), name: name(r.name) }; });
  const users = rows(s.users).map(r => {
    record(r, ['id', 'namespaceId', 'name', 'role']);
    // Legacy admin is accepted only when loading trusted state, never through user mutation routes.
    if (r.role === 'admin') r = { ...r, role: 'administrator' };
    if (!isRole(r.role)) invalid('$.role', 'expected a supported role');
    return { id: id(r.id, '$.id'), namespaceId: id(r.namespaceId, '$.namespaceId'), name: name(r.name), role: r.role } as User;
  });
  const invitations = rows(s.invitations ?? []).map(r => {
    record(r, ['id', 'namespaceId', 'name', 'role', 'invitedBy', 'expiresAt', 'tokenHash']);
    if (!isRole(r.role) || typeof r.tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(r.tokenHash) || typeof r.expiresAt !== 'string' || !Number.isFinite(Date.parse(r.expiresAt))) invalid('$.invitations', 'invalid invitation');
    return { id: id(r.id, '$.id'), namespaceId: id(r.namespaceId, '$.namespaceId'), name: name(r.name), role: r.role, invitedBy: id(r.invitedBy, '$.invitedBy'), expiresAt: r.expiresAt, tokenHash: r.tokenHash } as Invitation;
  });
  for (const invite of invitations) {
    if (!namespaces.some(n => n.id === invite.namespaceId) || !users.some(u => u.id === invite.invitedBy && u.namespaceId === invite.namespaceId) || users.some(u => u.id === invite.id && u.namespaceId === invite.namespaceId)) invalid('$.invitations', 'unresolved inviter or existing user');
  }
  if (new Set(invitations.map(i => `${i.namespaceId}/${i.id}`)).size !== invitations.length || new Set(invitations.map(i => i.tokenHash)).size !== invitations.length) invalid('$.invitations', 'duplicate invitation');
  const groups = rows(s.groups).map(r => {
    record(r, ['id', 'namespaceId', 'name', 'userIds', 'groupIds']);
    return { id: id(r.id, '$.id'), namespaceId: id(r.namespaceId, '$.namespaceId'), ...groupFields(r) };
  });
  const datasets = rows(s.datasets).map(r => {
    const { datasetId, ...policy } = r;
    return { datasetId: id(datasetId, '$.datasetId'), ...validatePolicy(policy, columns) };
  });
  for (const list of [namespaces, users, groups, datasets]) {
    const keys = list.map(r => `${'namespaceId' in r ? r.namespaceId : ''}/${'id' in r ? r.id : r.datasetId}`);
    if (new Set(keys).size !== keys.length) invalid('$', 'duplicate resource');
  }
  for (const r of [...users, ...groups, ...datasets]) if (!namespaces.some(n => n.id === r.namespaceId)) invalid('$.namespaceId', 'unknown namespace');
  for (const g of groups) if (new Set(g.userIds).size !== g.userIds.length || g.userIds.some(id => !users.some(u => u.id === id && u.namespaceId === g.namespaceId))) invalid('$.userIds', 'unresolved or duplicate user');
  try { validateGroupGraph(groups); }
  catch (error) {
    if (error instanceof QueryEngineError) throw new SecurityError(400, error.code, error.message);
    throw error;
  }
  for (const d of datasets) for (const rule of [...d.rowRules, ...(d.columnGrants ?? [])]) for (const p of rule.principals) {
    if (!(p.type === 'user' ? users : groups).some(v => v.id === p.id && v.namespaceId === d.namespaceId)) invalid('$.principals', 'unresolved principal');
  }
  const result: SecurityState = { version: 1, ...(s.invitations === undefined ? {} : { invitations }), namespaces, users, groups, datasets, ...(s.folders === undefined ? {} : { folders: s.folders as Folder[] }), ...(s.assets === undefined ? {} : { assets: s.assets as OrganizedAsset[] }) };
  if (s.rendererScopes !== undefined) {
    const scopes = rows(s.rendererScopes).map(r => {
      record(r, ['namespaceId', 'tenantId']);
      if (typeof r.tenantId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(r.tenantId)
        || !namespaces.some(n => n.id === r.namespaceId)) invalid('$.rendererScopes', 'invalid renderer scope');
      return { namespaceId: id(r.namespaceId, '$.namespaceId'), tenantId: r.tenantId };
    });
    if (new Set(scopes.map(r => r.namespaceId)).size !== scopes.length || new Set(scopes.map(r => r.tenantId)).size !== scopes.length) invalid('$.rendererScopes', 'duplicate renderer scope');
    result.rendererScopes = scopes;
  }
  if (s.verifiedAnswers !== undefined) {
    const seen = new Set<string>();
    result.verifiedAnswers = rows(s.verifiedAnswers).map(r => {
      const { namespaceId, ...registry } = record(r, ['namespaceId', 'entries']);
      if (typeof namespaceId !== 'string' || seen.has(namespaceId) || !namespaces.some(n => n.id === namespaceId)) invalid('$.verifiedAnswers', 'Invalid workspace');
      seen.add(namespaceId);
      return { namespaceId, entries: verifiedAnswerRegistry(registry, 'sales') };
    });
  }
  if (s.metrics !== undefined) {
    if (!Array.isArray(s.metrics)) invalid('$.metrics', 'Expected metrics');
    result.metrics = s.metrics as NonNullable<SecurityState['metrics']>;
    const seen = new Set<string>();
    for (const m of result.metrics) {
      if (!namespaces.some(n => n.id === m.namespaceId) || m.resource.kind !== 'metric' || m.resource.ownerId !== undefined) invalid('$.metrics', 'Invalid metric scope');
      resourceLinks({ kind: 'metric', id: m.resource.id }, m.resource.body);
      if (m.resource.version !== (m.resource.body.versions as unknown[]).length || seen.has(`${m.namespaceId}/${m.resource.id}`)) invalid('$.metrics', 'Invalid metric version or duplicate');
      seen.add(`${m.namespaceId}/${m.resource.id}`);
    }
  }
  if (s.templates !== undefined) {
    if (!Array.isArray(s.templates)) invalid('$.templates', 'Expected templates');
    result.templates = s.templates as NonNullable<SecurityState['templates']>;
    const seen = new Set<string>();
    for (const m of result.templates) {
      if (!namespaces.some(n => n.id === m.namespaceId) || m.resource.kind !== 'prep-template' || m.resource.ownerId !== undefined) invalid('$.templates', 'Invalid metric scope');
      resourceLinks({ kind: 'prep-template', id: m.resource.id }, m.resource.body);
      if (m.resource.version !== (m.resource.body.versions as unknown[]).length || seen.has(`${m.namespaceId}/${m.resource.id}`)) invalid('$.templates', 'Invalid metric version or duplicate');
      seen.add(`${m.namespaceId}/${m.resource.id}`);
    }
  }
  validateOrganization(result);
  return result;
}
export class SecurityService {
  hasAssets: (namespaceId: string) => boolean = () => false;
  private constructor(readonly store: AutomationStore<SecurityState>, private readonly options: SecurityOptions, readonly columns: readonly BoundColumn[], readonly dataSetArn: string) {}
  static async load(options: SecurityOptions, columns: readonly BoundColumn[], dataSetArn: string): Promise<SecurityService> {
    const validate = (raw: unknown) => validateSecurityState(raw, columns);
    const store = await AutomationStore.load(validate(options.initialState), options.storePath, validate);
    if (store.read().datasets.some(d => d.datasetId !== 'sales' || d.dataSetArn !== dataSetArn)) throw new Error('Unresolved security dataset binding');
    return new SecurityService(store, options, columns, dataSetArn);
  }
  async verify(request: IncomingMessage): Promise<Identity> {
    let identity: Identity | undefined;
    try { identity = await this.options.authenticate(request); }
    catch { throw new SecurityError(401, 'UNKNOWN_PRINCIPAL', 'Credentials could not be resolved'); }
    if (!identity) throw new SecurityError(401, request.headers.authorization ? 'UNKNOWN_PRINCIPAL' : 'PRINCIPAL_REQUIRED', 'Authenticated principal required');
    return { namespaceId: identity.namespaceId, userId: identity.userId };
  }
  async authenticate(request: IncomingMessage): Promise<Identity> {
    const identity = await this.verify(request);
    if (!this.store.read().users.some(u => u.id === identity.userId && u.namespaceId === identity.namespaceId)) throw new SecurityError(403, 'UNKNOWN_PRINCIPAL', 'Principal does not resolve');
    return { namespaceId: identity.namespaceId, userId: identity.userId };
  }
  user(identity: Identity, state = this.store.read()): User {
    const user = state.users.find(u => u.id === identity.userId && u.namespaceId === identity.namespaceId);
    if (!user) throw new SecurityError(403, 'SECURITY_UNKNOWN_PRINCIPAL', 'Registered principal required');
    return user;
  }
  require(identity: Identity, capability: Capability, state = this.store.read()): void {
    if (!hasCapability(this.user(identity, state).role, capability)) throw new SecurityError(403, `SECURITY_${capability.toUpperCase()}_REQUIRED`, `${capability} capability required`);
  }
  admin(identity: Identity, state = this.store.read()): void { this.require(identity, 'admin', state); }
  // Self-hosted settings share the renderer key. Namespace deletion retires it,
  // so reusing a namespace ID never restores the previous tenant's settings.
  settingsScope(namespaceId: string): string | undefined {
    return this.store.project(state => state.rendererScopes?.find(s => s.namespaceId === namespaceId)?.tenantId);
  }
  createSettingsScope(identity: Identity): Promise<string> {
    return this.store.change(state => {
      this.admin(identity, state);
      const scopes = state.rendererScopes ??= [];
      const existing = scopes.find(s => s.namespaceId === identity.namespaceId);
      if (existing) return existing.tenantId;
      const tenantId = randomUUID();
      scopes.push({ namespaceId: identity.namespaceId, tenantId });
      return tenantId;
    });
  }
  /** Local AI Assistant has exactly one dataset binding per namespace (sales). */
  async verifiedAnswerTransaction<T>(identity: Identity, write: boolean, work: (store: VerifiedAnswerStore) => T): Promise<T> {
    const run = (state: SecurityState) => {
      this.user(identity, state);
      if (write) this.require(identity, 'build', state);
      const { namespaceId, userId } = identity;
      const registry = state.verifiedAnswers?.find(r => r.namespaceId === namespaceId);
      const entries = registry?.entries ?? [];
      const result = work(new VerifiedAnswerStore(entries, 'sales', userId));
      if (write && !registry) (state.verifiedAnswers ??= []).push({ namespaceId, entries });
      return result;
    };
    return write ? this.store.change(run) : run(this.store.read());
  }
  context(identity?: Identity): SecurityContext {
    const state = this.store.read(), namespaceId = identity?.namespaceId ?? 'default';
    const stored = state.datasets.find(d => d.namespaceId === namespaceId && d.datasetId === 'sales');
    const policy = stored ? (({ datasetId, ...policy }) => policy)(stored) : { namespaceId, dataSetArn: this.dataSetArn, rowLevel: false, rowRules: [] };
    return { namespaceId, userId: identity?.userId, users: state.users.map(({ id, namespaceId }) => ({ id, namespaceId })), groups: state.groups.map(({ name, ...group }) => group),
      policy };
  }
  async route(request: IncomingMessage, response: ServerResponse, path: string, query: string, identity: Identity): Promise<boolean> {
    const match = /^\/api\/datasets\/([^/]+)\/(row-rules|column-grants)(?:\/([^/]+))?$/.exec(path);
    if (!match) return false;
    if (query) throw new RequestError(400, 'Query parameters are not supported');
    this.admin(identity);
    if (routeId(match[1]!) !== 'sales') throw new RequestError(404, 'Dataset not found');
    const columnMode = match[2] === 'column-grants';
    const ruleId = match[3] === undefined ? undefined : routeId(match[3]);
    const verb = method(request, response, ruleId ? ['GET', 'PUT', 'DELETE'] : ['GET']);
    const policy = this.context(identity).policy;
    if (verb === 'GET') {
      const resources = columnMode ? policy.columnGrants ?? [] : policy.rowRules;
      const result = ruleId ? resources.find(r => r.id === ruleId) : resources;
      if (!result) throw new RequestError(404, columnMode ? 'Column grant not found' : 'Row rule not found');
      send(response, 200, result); return true;
    }
    const raw = verb === 'PUT' ? record(await readBody(request), columnMode ? ['principals', 'column', 'effect'] : ['principals', 'predicate']) : undefined;
    try {
      const rule = raw && !columnMode ? validateRowRule({ ...raw, id: ruleId }, this.columns) : undefined;
      const grant = raw && columnMode ? validateColumnGrant({ ...raw, id: ruleId }, this.columns) : undefined;
      await this.store.change(state => {
        this.admin(identity, state);
        let dataset = state.datasets.find(d => d.namespaceId === identity.namespaceId && d.datasetId === 'sales');
        if (!dataset) { dataset = { ...policy, datasetId: 'sales' }; state.datasets.push(dataset); }
        if (columnMode) {
          if (!grant && !dataset.columnGrants?.some(g => g.id === ruleId)) throw new RequestError(404, 'Column grant not found');
          dataset.columnGrants = (dataset.columnGrants ?? []).filter(g => g.id !== ruleId);
          if (grant) {
            dataset.columnGrants.push(grant);
            dataset.protectedColumns = [...new Set([...(dataset.protectedColumns ?? []), grant.column])];
          }
        } else {
          if (!rule && !dataset.rowRules.some(r => r.id === ruleId)) throw new RequestError(404, 'Row rule not found');
          dataset.rowRules = dataset.rowRules.filter(r => r.id !== ruleId);
          dataset.rowLevel = true;
          if (rule) dataset.rowRules.push(rule);
        }
        validateSecurityState(state, this.columns);
      });
      send(response, 200, rule ?? grant ?? { deleted: true });
    } catch (error) {
      if (error instanceof QueryEngineError) throw new SecurityError(400, error.code, error.message);
      throw error;
    }
    return true;
  }
}
