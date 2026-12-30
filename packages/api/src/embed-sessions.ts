import { initializeReaderBookmarks, ReaderBookmarks } from './embed-bookmarks.js';
import { isDeepStrictEqual } from 'node:util';
import type { EmbedSurface } from '@opensight/embedding-sdk/surface';
import { embedOriginFilter } from '@opensight/embedding-sdk/origins';
import { currentEmbedShellVersion, EMBED_SHELL_VERSIONS, resolveEmbedShellVersion, type EmbedShellVersion } from './embed-shell.js';
import { resolveEmbedSurface } from './embed-surface.js';
import { createHmac, randomBytes } from 'node:crypto';
import { hasCapability } from '@opensight/query-engine';
import { digest, equal } from './auth-crypto.js';
import { embedOrigin, initializeEmbedUrls } from './embedding.js';
import { defaultEmbedConfig, validateEmbedConfig, type EmbedPolicy, type ResolvedEmbedAppearance, type TenantEmbedConfig } from './embedding-config.js';
import { MetadataError, type Database, type SqlConnection, type SqlRow } from './metadata-db.js';
import { identifier, object } from './metadata-resources.js';
import { type TenantContext, TenantMetadata, type Revisions } from './metadata.js';
import { appendOperatorAudit, initializeAudit } from './operator-audit.js';
import { tryAppendWorkspaceAudit } from './workspace-audit.js';
import { fullAppLocation, appFeature, appRole, type AppFeatures } from './embed-app-profile.js';

export function embedFailure(code = 'EMBED_REQUEST_INVALID', status = 400): never { throw new MetadataError(code, status); }
export type EmbedExperience = { kind: 'dashboard' | 'visual'; dashboardId: string; visualId?: string; sheetId?: string }
  | { kind: 'q'; datasetId: string } | { kind: 'console'; analysisId?: string }
  | { kind: 'full-app'; landingRoute: string };
export type EmbedInteractionFeatures = Pick<TenantEmbedConfig['features'], 'filtering' | 'parameterControls'>;
export interface SessionGrant {
  surface?: EmbedSurface;
  shellVersion?: string;
  appearancePreset?: { name: string; appearance: ResolvedEmbedAppearance };
  appFeatures?: AppFeatures;
  interactionFeatures?: EmbedInteractionFeatures;
  tenantId: string; namespaceId: string; issuerId: string; userId: string; anonymous: boolean;
  virtualNamespace?: string; tags: Record<string, string>; authorizedResources: string[];
  experience: EmbedExperience; allowedDomains: string[]; origin: string; configRevision: number;
  revisions: Revisions; durationMinutes: number; request: Record<string, unknown>;
}
export interface EmbedSession extends SessionGrant { id: string; expiresAt: number; parentOrigin: string; channelId: string }

/** Project only identities and the target asset. Grants also contain claims and the original request. */
function sessionAuditDetail({ namespaceId, issuerId, userId, anonymous, experience }: SessionGrant) {
  const detail = { namespaceId: identifier(namespaceId), issuerId: identifier(issuerId), userId: identifier(userId),
    anonymous: anonymous === true, experienceKind: experience.kind };
  switch (experience.kind) {
    case 'dashboard': return { ...detail, dashboardId: identifier(experience.dashboardId) };
    case 'visual': return { ...detail, dashboardId: identifier(experience.dashboardId), visualId: identifier(experience.visualId) };
    case 'q': return { ...detail, datasetId: identifier(experience.datasetId) };
    case 'console': return experience.analysisId === undefined ? detail : { ...detail, analysisId: identifier(experience.analysisId) };
    case 'full-app': {
      const { area, id } = fullAppLocation(experience.landingRoute, true);
      if (area === 'dashboard' && id) return { ...detail, dashboardId: id };
      if (area === 'author' && id) return { ...detail, analysisId: id };
      return detail;
    }
  }
}

// Hosted handlers receive a fresh authenticated context on every frame request.
// Standalone requests for the same user have a different context.
type Viewer = Pick<TenantContext, 'tenantId' | 'namespaceId' | 'userId'>;
// A full-app frame can be authenticated without carrying any row tags.
// Personal credentials must stay out of both tagged and untagged embeds.
const embedContexts = new WeakSet<Viewer>();
export function isEmbedContext(context: Viewer) { return embedContexts.has(context); }
const claimedApps = new WeakMap<Viewer, Pick<EmbedSession, 'id' | 'tags' | 'anonymous'>>();
export function claimedAppSession(context: Viewer) { return claimedApps.get(context); }
export interface EmbedKey { id: string; secret: Buffer }
export function embedSessionKey(env: NodeJS.ProcessEnv): EmbedKey | undefined {
  if (env.OPENSIGHT_EMBED_SESSION_KEY_ID === undefined && env.OPENSIGHT_EMBED_SESSION_KEY === undefined) return undefined;
  try {
    const id = identifier(env.OPENSIGHT_EMBED_SESSION_KEY_ID), secret = Buffer.from(env.OPENSIGHT_EMBED_SESSION_KEY ?? '', 'base64');
    if (secret.length !== 32 || secret.toString('base64') !== env.OPENSIGHT_EMBED_SESSION_KEY) throw new Error();
    return { id, secret };
  } catch { return embedFailure('EMBED_KEY_CONFIG_INVALID', 503); }
}
export async function initializeEmbedSessions(database: Database): Promise<void> {
  await database.transaction(async c => {
    // Standalone setup needs audit storage too. Migrated serverless runtimes
    // skip this whole initializer. Session mutations never run DDL.
    await initializeAudit(c);
    await initializeEmbedUrls(c);
    await initializeReaderBookmarks(c);
    await c.query('CREATE TABLE IF NOT EXISTS h6_keys (key_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, active INTEGER NOT NULL)');
    await c.query(`CREATE TABLE IF NOT EXISTS h6_sessions (
      session_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, namespace_id TEXT NOT NULL, issuer_id TEXT NOT NULL,
      key_id TEXT NOT NULL REFERENCES h6_keys(key_id), grant_body TEXT NOT NULL, bootstrap_hash TEXT NOT NULL,
      bootstrap_expires_at BIGINT NOT NULL, redeemed INTEGER NOT NULL DEFAULT 0, credential_hash TEXT,
      expires_at BIGINT, parent_origin TEXT, channel_id TEXT, revoked INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (tenant_id, namespace_id) REFERENCES h1_namespaces(tenant_id, namespace_id))`);
  });
}
/** Explicit operator rotation. Retired key IDs cannot be reactivated by stale nodes. */
export async function activateEmbedKey(database: Database, key: EmbedKey): Promise<void> {
  await database.transaction(async c => {
    await c.query('UPDATE h2_control SET id = id WHERE id = 1');
    const prior = (await c.query('SELECT * FROM h6_keys WHERE key_id = ?', [key.id]))[0];
    if (prior) {
      if (prior.fingerprint !== digest(key.secret) || Number(prior.active) !== 1) embedFailure('EMBED_KEY_REUSED', 503);
      return;
    }
    await c.query('UPDATE h6_keys SET active = 0 WHERE active = 1');
    await c.query('INSERT INTO h6_keys VALUES (?,?,1)', [key.id, digest(key.secret)]);
  });
}
function boundedString(value: unknown, max = 256): string {
  if (typeof value !== 'string' || !value.length || value.length > max || /[\x00-\x1f]/.test(value)) embedFailure();
  return value;
}
function resolveAppearancePreset(config: TenantEmbedConfig, requested: unknown) {
  const preset = config.appearance.presets?.find(p => p.name === requested);
  if (!preset) return undefined;
  const { name, ...appearance } = preset;
  return { name, appearance };
}
function sessionTags(raw: unknown): Record<string, string> {
  const tags: Record<string, string> = Object.create(null) as Record<string, string>;
  if (raw === undefined) return tags;
  if (!Array.isArray(raw) || raw.length > 50) embedFailure();
  for (const entry of raw) {
    const tag = object(entry, ['Key', 'Value']), name = boundedString(tag.Key, 128);
    if (Object.hasOwn(tags, name)) embedFailure();
    tags[name] = boundedString(tag.Value);
  }
  return tags;
}
function signedBootstrap(key: EmbedKey, id: string, nonce: string, grantBody: string): string {
  const payload = `${key.id}.${id}.${nonce}`;
  const signature = createHmac('sha256', key.secret).update(`OpenSight:embed:v2:${payload}:${digest(grantBody)}`).digest('base64url');
  return `${payload}.${signature}`;
}
/** A grant carries claims when its tag map is non-empty or SessionTags was
 * present in the request. An explicitly empty SessionTags still counts. */
function claimedGrant(grant: SessionGrant): boolean {
  return Object.keys(grant.tags).length > 0 || grant.request.SessionTags !== undefined;
}
function claimedCredentialHash(credential: string, verifier: string): string {
  return digest(`OpenSight:embed:claims:${verifier}:${credential}`);
}
function credentialHash(credential: string, grant: SessionGrant, row: SqlRow): string {
  // A pre-338 node checks only digest(credential) and would ignore registered
  // claims. Its credential check must fail even after a newer node redeems.
  if (!grant.anonymous && claimedGrant(grant)) return claimedCredentialHash(credential, String(row.bootstrap_hash));
  return digest(credential);
}
export function resourceArn(namespaceId: string, kind: string, id: string): string { return `urn:opensight:${namespaceId}:${kind}/${id}`; }
function arn(value: unknown, namespaceId: string, kind: string): string {
  const prefix = `urn:opensight:${namespaceId}:${kind}/`;
  if (typeof value !== 'string' || !value.startsWith(prefix)) embedFailure('EMBED_SUBJECT_UNRESOLVED', 403);
  return identifier(value.slice(prefix.length));
}
export function parseExperience(value: unknown): EmbedExperience {
  const r = object(value, ['Dashboard', 'DashboardVisual', 'QSearchBar', 'QuickSightConsole', 'FullApp']);
  if (Object.keys(r).length !== 1) embedFailure();
  if (r.FullApp) return { kind: 'full-app', landingRoute: fullAppLocation(object(r.FullApp, ['InitialPath']).InitialPath, true).path };
  if (r.Dashboard) return { kind: 'dashboard', dashboardId: identifier(object(r.Dashboard, ['InitialDashboardId']).InitialDashboardId) };
  if (r.DashboardVisual) {
    const v = object(object(r.DashboardVisual, ['InitialDashboardVisualId']).InitialDashboardVisualId, ['DashboardId', 'SheetId', 'VisualId']);
    return { kind: 'visual', dashboardId: identifier(v.DashboardId), sheetId: identifier(v.SheetId), visualId: identifier(v.VisualId) };
  }
  if (r.QSearchBar) return { kind: 'q', datasetId: identifier(object(r.QSearchBar, ['InitialTopicId']).InitialTopicId) };
  const path = object(r.QuickSightConsole, ['InitialPath']).InitialPath ?? '/start';
  if (path === '/start') return { kind: 'console' };
  const match = typeof path === 'string' && /^\/start\/analyses\/([A-Za-z0-9_-]{1,512})$/.exec(path);
  if (!match) embedFailure();
  return { kind: 'console', analysisId: match[1]! };
}
export type AuthorizeEmbed = (context: TenantContext, grant: SessionGrant) => Promise<void>;
export class EmbedSessions {
  constructor(readonly database: Database, readonly metadata: TenantMetadata, readonly policy: EmbedPolicy,
    private readonly key: EmbedKey | undefined, private readonly authorize: AuthorizeEmbed, readonly clock = Date.now,
    private readonly shellVersions: readonly EmbedShellVersion[] = EMBED_SHELL_VERSIONS) {}
  async initialize(initialize = true): Promise<void> {
    if (initialize) await initializeEmbedSessions(this.database);
    if (!this.key) return;
    await this.database.transaction(async c => {
      await c.query('UPDATE h2_control SET id = id WHERE id = 1');
      if (initialize && !(await c.query('SELECT key_id FROM h6_keys')).length) await c.query('INSERT INTO h6_keys VALUES (?,?,1)', [this.key!.id, digest(this.key!.secret)]);
      await this.checkKey(c, this.key!.id);
    });
  }
  private configured(): EmbedKey { return this.key ?? embedFailure('EMBEDDING_NOT_CONFIGURED', 503); }
  private async checkKey(c: SqlConnection, id: string): Promise<void> {
    const key = this.configured(), row = (await c.query('SELECT * FROM h6_keys WHERE key_id = ? AND active = 1', [id]))[0];
    if (!row || key.id !== id || !equal(String(row.fingerprint), digest(key.secret))) embedFailure('EMBED_KEY_REVOKED', 401);
  }
  private async membership(c: SqlConnection, tenantId: string, namespaceId: string, userId: string) {
    const row = (await c.query(`SELECT u.body FROM h2_memberships m JOIN h1_resources u
      ON u.tenant_id = m.tenant_id AND u.namespace_id = m.namespace_id AND u.resource_id = m.user_id AND u.kind = 'user' AND u.owner_id = ''
      WHERE m.tenant_id = ? AND m.namespace_id = ? AND m.user_id = ? AND m.status = 'active' AND m.reset_pending = 0`, [tenantId, namespaceId, userId]))[0];
    if (!row) embedFailure('EMBED_SUBJECT_UNRESOLVED', 403);
    return object(JSON.parse(String(row.body)));
  }
  private async configuration(c: SqlConnection, context: Pick<TenantContext, 'tenantId' | 'namespaceId'>, lockTenant = true) {
    const active = await c.query(lockTenant ? "UPDATE h1_tenants SET version = version WHERE tenant_id = ? AND state = 'active' RETURNING version"
      : "SELECT version FROM h1_tenants WHERE tenant_id = ? AND state = 'active'", [context.tenantId]);
    if (!active.length) embedFailure('EMBED_SESSION_REVOKED', 401);
    const row = (await c.query('SELECT * FROM h5_embedding_config WHERE tenant_id = ? AND namespace_id = ?', [context.tenantId, context.namespaceId]))[0];
    const config = validateEmbedConfig(row ? JSON.parse(String(row.body)) : defaultEmbedConfig(), context.tenantId, this.policy);
    if (!config.enabled) embedFailure('EMBEDDING_NOT_CONFIGURED', 503);
    const r = (await c.query('SELECT "authorization", policy, configuration FROM h1_revisions WHERE tenant_id = ? AND namespace_id = ?', [context.tenantId, context.namespaceId]))[0]!;
    return { config, revision: Number(row!.revision), revisions: { authorization: Number(r.authorization), policy: Number(r.policy), configuration: Number(r.configuration) } };
  }
  private features(config: TenantEmbedConfig, g: SessionGrant): void {
    const e = g.experience;
    if (e.kind === 'full-app') {
      if (g.anonymous) embedFailure('EMBED_FEATURE_UNSUPPORTED', 422);
      appFeature(config.features, fullAppLocation(e.landingRoute, true).area);
    }
    if (g.anonymous && !config.features.anonymous || e.kind === 'console' && !config.features.authoring
      || !g.anonymous && (e.kind === 'dashboard' && !config.features.registeredDashboards || e.kind === 'visual' && !config.features.registeredVisuals)) embedFailure('EMBED_FEATURE_UNSUPPORTED', 422);
  }
  private async check(c: SqlConnection, row: SqlRow, lockTenant = true): Promise<SessionGrant & { surface: EmbedSurface }> {
    await this.checkKey(c, String(row.key_id));
    if (Number(row.revoked)) embedFailure('EMBED_SESSION_REVOKED', 401);
    const g = this.readGrant(row), current = await this.configuration(c, g, lockTenant);
    if (current.revision !== g.configRevision || JSON.stringify(current.revisions) !== JSON.stringify(g.revisions)) embedFailure('EMBED_SESSION_REVOKED', 401);
    await this.membership(c, g.tenantId, g.namespaceId, g.issuerId);
    const user = await this.membership(c, g.tenantId, g.namespaceId, g.userId);
    if (g.experience.kind === 'full-app') appRole(user.role, fullAppLocation(g.experience.landingRoute, true).area);
    if (g.experience.kind === 'console' && (g.anonymous || !hasCapability(user.role as Parameters<typeof hasCapability>[0], 'build'))) embedFailure('EMBED_AUTHOR_REQUIRED', 403);
    if (g.allowedDomains.some(o => !this.policy.tenants.get(g.tenantId)?.allowedParentOrigins.includes(o))) embedFailure('EMBED_ORIGIN_DENIED', 403);
    this.features(current.config, g);
    const surface = resolveEmbedSurface(current.config, g.experience, user.role, g.request.Surface);
    // Pre-337 grants have neither field. New grants must match the bound profile.
    if ((g.surface !== undefined || g.request.Surface !== undefined) && !isDeepStrictEqual(g.surface, surface)) embedFailure('EMBED_SESSION_REVOKED', 401);
    if (g.appearancePreset !== undefined || g.request.AppearancePreset !== undefined) {
      const preset = resolveAppearancePreset(current.config, g.request.AppearancePreset);
      if (!preset || !isDeepStrictEqual(g.appearancePreset, preset)) embedFailure('EMBED_SESSION_REVOKED', 401);
    }
    if (g.shellVersion !== undefined && !this.shellVersions.some(entry => entry.version === g.shellVersion)) embedFailure('EMBED_SHELL_VERSION_UNSUPPORTED', 401);
    if (g.request.ShellVersion !== undefined && g.request.ShellVersion !== g.shellVersion) embedFailure('EMBED_SESSION_REVOKED', 401);
    // Authority comes from current validated config, including grants issued before #335.
    return { ...g, surface, ...(g.experience.kind === 'full-app' ? { appFeatures: { authoring: current.config.features.authoring, registeredDashboards: current.config.features.registeredDashboards } } : {}), interactionFeatures: { filtering: current.config.features.filtering, parameterControls: current.config.features.parameterControls } };
  }
  private readGrant(row: SqlRow): SessionGrant {
    const body = String(row.grant_body), verifier = String(row.bootstrap_hash);
    const legacy = /^[a-f0-9]{64}$/.test(verifier);
    if (!legacy) {
      // The nonce alone is not a credential. Keeping it with the digest lets
      // every read verify the original HMAC without storing the bootstrap.
      const match = /^([A-Za-z0-9_-]{43}):([a-f0-9]{64})$/.exec(verifier);
      if (!match || !equal(digest(signedBootstrap(this.configured(), String(row.session_id), match[1]!, body)), match[2]!)) embedFailure('INVALID_EMBED_TOKEN', 401);
    }
    const grant = JSON.parse(body) as SessionGrant;
    // A legacy body whose claims fields are not even shaped like a grant
    // cannot be authenticated either — fail with the reissuance error, not
    // a type error. Authentic legacy grants always carry both fields.
    if (legacy && (grant.tags === null || typeof grant.tags !== 'object' || grant.request === null || typeof grant.request !== 'object')) embedFailure('INVALID_EMBED_TOKEN', 401);
    const claimed = claimedGrant(grant);
    // #397: a legacy row carries no HMAC, so its stored claims cannot be
    // authenticated. Registered claimed grants are rejected outright (a
    // pre-338 node would ignore the claims). Anonymous claimed grants are
    // tolerated only while pending — redemption verifies the original
    // bootstrap and upgrades the stored verifier (see redeem). Once
    // redeemed, a legacy claimed grant must be reissued by the backend.
    if (legacy && claimed && (!grant.anonymous || Number(row.redeemed))) embedFailure('INVALID_EMBED_TOKEN', 401);
    return grant;
  }
  private async context(g: SessionGrant): Promise<TenantContext> {
    const context = await this.metadata.authenticate(null, async () => ({ namespaceId: g.namespaceId, userId: g.userId }));
    if (context.tenantId !== g.tenantId || context.authorizationRevision !== g.revisions.authorization) embedFailure('EMBED_SESSION_REVOKED', 401);
    embedContexts.add(context);
    return context;
  }
  private async load(c: SqlConnection, id: string): Promise<SqlRow> {
    const row = (await c.query('SELECT * FROM h6_sessions WHERE session_id = ?', [identifier(id)]))[0];
    return row ?? embedFailure('INVALID_EMBED_TOKEN', 401);
  }
  private async tenantSession(c: SqlConnection, context: TenantContext, id: string): Promise<SqlRow> {
    const [row] = await c.query('SELECT * FROM h6_sessions WHERE session_id = ? AND tenant_id = ? AND namespace_id = ?',
      [identifier(id), context.tenantId, context.namespaceId]);
    return row ?? embedFailure('RESOURCE_NOT_FOUND', 404);
  }
  private async retireSession(c: SqlConnection, id: string): Promise<boolean> {
    // Only the original frame may learn that its session was revoked. Retain
    // the verifier for that denial. check() rejects revoked rows unconditionally.
    const rows = await c.query('UPDATE h6_sessions SET revoked = 1 WHERE session_id = ? AND revoked = 0 RETURNING session_id', [id]);
    return rows.length > 0;
  }
  async issue(context: TenantContext, raw: unknown, anonymous = false) {
    return this.issueSession(context, raw, anonymous);
  }
  private async issueSession(context: TenantContext, raw: unknown, anonymous: boolean, replacing?: { id: string; grant: SessionGrant }) {
    this.metadata.assertContext(context); this.configured();
    const input = object(structuredClone(raw), anonymous
      ? ['Namespace', 'AuthorizedResourceArns', 'ExperienceConfiguration', 'SessionLifetimeInMinutes', 'SessionTags', 'AllowedDomains', 'Surface', 'AppearancePreset', 'ShellVersion']
      : ['UserArn', 'ExperienceConfiguration', 'SessionLifetimeInMinutes', 'SessionTags', 'AllowedDomains', 'Surface', 'AppearancePreset', 'ShellVersion']);
    const shellVersion = resolveEmbedShellVersion(input.ShellVersion, this.shellVersions);
    const experience = parseExperience(input.ExperienceConfiguration);
    if (anonymous && experience.kind === 'full-app') embedFailure('EMBED_FEATURE_UNSUPPORTED', 422);
    const minutes = input.SessionLifetimeInMinutes === undefined ? 600 : input.SessionLifetimeInMinutes;
    if (!Number.isSafeInteger(minutes) || Number(minutes) < 15 || Number(minutes) > 600) embedFailure('EMBED_SESSION_LIMIT_EXCEEDED', 422);
    const userId = anonymous ? context.userId : input.UserArn === undefined ? context.userId : arn(input.UserArn, context.namespaceId, 'user');
    let authorizedResources: string[] = [], virtualNamespace: string | undefined;
    if (anonymous) {
      virtualNamespace = identifier(input.Namespace);
      if (!Array.isArray(input.AuthorizedResourceArns) || !input.AuthorizedResourceArns.length || input.AuthorizedResourceArns.length > 25) embedFailure();
      authorizedResources = input.AuthorizedResourceArns.map(v => resourceArn(context.namespaceId, 'dashboard', arn(v, context.namespaceId, 'dashboard')));
      if (experience.kind === 'console' || experience.kind === 'q' || experience.kind === 'full-app') embedFailure('EMBED_FEATURE_UNSUPPORTED', 422);
      if (!authorizedResources.includes(resourceArn(context.namespaceId, 'dashboard', experience.dashboardId))) embedFailure('EMBED_SCOPE_DENIED', 403);
    }
    const tags = sessionTags(input.SessionTags);
    const snapshot = await this.database.transaction(async c => {
      const current = await this.configuration(c, context);
      if (current.revisions.authorization !== context.authorizationRevision) embedFailure('EMBED_SESSION_REVOKED', 401);
      const issuer = await this.membership(c, context.tenantId, context.namespaceId, context.userId);
      if ((anonymous || userId !== context.userId) && !hasCapability(issuer.role as Parameters<typeof hasCapability>[0], 'admin')) embedFailure('SECURITY_ADMIN_REQUIRED', 403);
      const user = await this.membership(c, context.tenantId, context.namespaceId, userId);
      if (experience.kind === 'full-app') appRole(user.role, fullAppLocation(experience.landingRoute, true).area);
      if (experience.kind === 'console' && !hasCapability(user.role as Parameters<typeof hasCapability>[0], 'build')) embedFailure('EMBED_AUTHOR_REQUIRED', 403);
      if (Number(minutes) * 60 > current.config.maxSessionSeconds!) embedFailure('EMBED_SESSION_LIMIT_EXCEEDED', 422);
      let domains = current.config.allowedParentOrigins;
      if (input.AllowedDomains !== undefined) {
        if (!Array.isArray(input.AllowedDomains) || !input.AllowedDomains.length || input.AllowedDomains.length > 3) embedFailure('EMBED_ORIGIN_DENIED', 403);
        domains = input.AllowedDomains.map(embedOrigin);
        if (new Set(domains).size !== domains.length || domains.some(o => !this.policy.tenants.get(context.tenantId)?.allowedParentOrigins.includes(o))) embedFailure('EMBED_ORIGIN_DENIED', 403);
      }
      const grant: SessionGrant = { tenantId: context.tenantId, namespaceId: context.namespaceId, issuerId: context.userId, userId, anonymous,
        ...(virtualNamespace ? { virtualNamespace } : {}), tags, authorizedResources, experience, allowedDomains: domains,
        origin: this.policy.origins.get(current.config.embedOriginId!)!, configRevision: current.revision, revisions: current.revisions, durationMinutes: Number(minutes), request: input };
      if (domains.includes(grant.origin)) embedFailure('EMBED_ORIGIN_DENIED', 403);
      this.features(current.config, grant);
      // Only an explicit pin survives a change to the current shell.
      if (input.ShellVersion !== undefined) grant.shellVersion = shellVersion;
      if (Object.hasOwn(input, 'AppearancePreset')) {
        grant.appearancePreset = resolveAppearancePreset(current.config, input.AppearancePreset) ?? embedFailure('EMBED_APPEARANCE_PRESET_UNKNOWN', 422);
      }
      return { ...grant, surface: resolveEmbedSurface(current.config, experience, user.role, input.Surface) };
    });
    await this.authorize(await this.context(snapshot), snapshot);
    const id = randomBytes(24).toString('base64url'), nonce = randomBytes(32).toString('base64url'), key = this.configured();
    const grantBody = JSON.stringify(snapshot), bootstrap = signedBootstrap(key, id, nonce, grantBody);
    // #398 kept untagged grants redeemable on pre-338 nodes during rollout.
    // That window has closed (sessions last at most 600 minutes). Renewal
    // reuses the stored request, so #427 requires an HMAC check on every
    // newly issued grant body, including those issued without claims.
    const verifier = `${nonce}:${digest(bootstrap)}`, bootstrapExpiresAt = this.clock() + 300000;
    await this.database.transaction(async c => {
      // Claim the old session before taking the tenant lock, as guarded writes
      // do. Only the winner commits a replacement and the two audit entries.
      if (replacing && !await this.retireSession(c, replacing.id)) embedFailure('EMBED_SESSION_REVOKED', 401);
      const row = { session_id: id, key_id: key.id, revoked: 0, grant_body: grantBody, bootstrap_hash: verifier };
      await this.check(c, row);
      await c.query('INSERT INTO h6_sessions (session_id, tenant_id, namespace_id, issuer_id, key_id, grant_body, bootstrap_hash, bootstrap_expires_at) VALUES (?,?,?,?,?,?,?,?)',
        [id, snapshot.tenantId, snapshot.namespaceId, snapshot.issuerId, key.id, grantBody, verifier, bootstrapExpiresAt]);
      await appendOperatorAudit(c, { action: 'embed.session.issued', actor: context.userId,
        tenantId: context.tenantId, subject: id, detail: sessionAuditDetail(snapshot) }, this.clock());
      if (replacing) await appendOperatorAudit(c, { action: 'embed.session.renewed', actor: context.userId,
        tenantId: context.tenantId, subject: replacing.id,
        detail: { ...sessionAuditDetail(replacing.grant), replacementSessionId: id } }, this.clock());
    });
    return { sessionId: id, EmbedUrl: `${snapshot.origin}/embed/sessions/${id}#bootstrap=${bootstrap}`, bootstrapExpiresAt: new Date(bootstrapExpiresAt).toISOString(),
      SessionLifetimeInMinutes: snapshot.durationMinutes, configRevision: snapshot.configRevision, ShellVersion: shellVersion,
      ...(input.Surface === undefined ? {} : { Surface: input.Surface }),
      ...(snapshot.appearancePreset ? { AppearancePreset: snapshot.appearancePreset.name } : {}) };
  }
  private async sessionAppearance(c: SqlConnection, grant: SessionGrant): Promise<ResolvedEmbedAppearance> {
    if (grant.appearancePreset) return grant.appearancePreset.appearance;
    // The tenant's preset list belongs to the configuration API only.
    const { presets, ...base } = (await this.configuration(c, grant)).config.appearance;
    return base;
  }
  async shell(id: string) {
    return this.database.transaction(async c => {
      const row = await this.load(c, id), grant = await this.check(c, row);
      if (Number(row.redeemed)) embedFailure('EMBED_BOOTSTRAP_REPLAY', 401);
      if (Number(row.bootstrap_expires_at) <= this.clock()) embedFailure('EMBED_BOOTSTRAP_EXPIRED', 401);
      const appearance = await this.sessionAppearance(c, grant);
      // #400: only the appearance-selected images travel with the shell. Every
      // registered asset may be 64 KiB before base64 and fixed shells are
      // served uncompressed under a 2 MiB envelope, so shipping the tenant's
      // whole registry could make a valid branding policy fail to load; the
      // frame consumes only the selected logo and favicon.
      // #436: the selected images do not travel inline either — even two
      // largest supported assets overflow the gateway's uncompressed wire
      // bound when gzip is unavailable. The shell carries per-session asset
      // URLs and the route below serves the bytes separately.
      const selected = [appearance.logoAssetId, appearance.faviconAssetId].filter(id => id !== null);
      // #450: allowedDomains is returned for the route's CSP header only and
      // is stripped before serialization — the payload carries the compact
      // origin filter instead, so the exact list crosses the wire once.
      return { sessionId: id, shellVersion: grant.shellVersion ?? currentEmbedShellVersion(this.shellVersions),
        surface: grant.surface, allowedDomains: grant.allowedDomains, allowedDomainFilter: embedOriginFilter(grant.allowedDomains), appearance,
        ...(grant.experience.kind === 'full-app' ? { fullApp: { landingRoute: grant.experience.landingRoute } } : {}),
        assets: Object.fromEntries(selected.flatMap(assetId => { const asset = this.policy.assets.get(assetId); return asset && asset.tenantId === grant.tenantId ? [[assetId, `/embed/sessions/${id}/assets/${assetId}`]] : []; })) };
    });
  }
  /** Both branding and renderer assets load before and after redemption. */
  private async assetGrant(c: SqlConnection, id: string) {
    const row = await this.load(c, id), grant = await this.check(c, row);
    if (Number(row.redeemed)) {
      if (Number(row.expires_at) <= this.clock()) embedFailure('EMBED_SESSION_EXPIRED', 401);
    } else if (Number(row.bootstrap_expires_at) <= this.clock()) embedFailure('EMBED_BOOTSTRAP_EXPIRED', 401);
    return grant;
  }
  /** Bind the whole relative module graph to this session, including when
   * two live FullApp sessions use the same build and identical filenames. */
  rendererAssetScope(id: string): string {
    return createHmac('sha256', this.configured().secret).update(`OpenSight:embed:renderer:${id}`).digest('base64url');
  }
  async authorizeRendererAsset(id: string, scope: string): Promise<void> {
    await this.withExpiryAudit(id, async c => {
      const grant = await this.assetGrant(c, id);
      if (grant.experience.kind !== 'full-app' || !equal(scope, this.rendererAssetScope(id))) embedFailure('EMBED_ASSET_NOT_FOUND', 404);
    });
  }
  /** Only the appearance-selected branding of the session's tenant is served. */
  async asset(id: string, assetId: string): Promise<Buffer> {
    return this.withExpiryAudit(id, async c => {
      const grant = await this.assetGrant(c, id);
      const appearance = await this.sessionAppearance(c, grant);
      const selected = [appearance.logoAssetId, appearance.faviconAssetId].filter(selectedId => selectedId !== null);
      const asset = selected.includes(assetId) ? this.policy.assets.get(assetId) : undefined;
      if (!asset || asset.tenantId !== grant.tenantId) embedFailure('EMBED_ASSET_NOT_FOUND', 404);
      return Buffer.from(asset.dataUrl.slice('data:image/png;base64,'.length), 'base64');
    });
  }
  async redeem(id: string, raw: unknown) {
    const r = object(raw, ['bootstrap', 'parentOrigin', 'channelId']), parentOrigin = embedOrigin(r.parentOrigin), channelId = boundedString(r.channelId, 128);
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(channelId) || typeof r.bootstrap !== 'string' || r.bootstrap.length > 2048) embedFailure();
    // Check before spending a bootstrap, then serialize the final revision check and consume.
    const grant = await this.database.transaction(async c => {
      const row = await this.load(c, id);
      if (!equal(digest(String(r.bootstrap)), String(row.bootstrap_hash).split(':').at(-1)!)) embedFailure('INVALID_EMBED_TOKEN', 401);
      return this.check(c, row);
    });
    await this.authorize(await this.context(grant), grant);
    return this.database.transaction(async c => {
      const row = await this.load(c, id), g = await this.check(c, row);
      const nonce = String(r.bootstrap).split('.')[2] ?? '';
      if (!equal(String(r.bootstrap), signedBootstrap(this.configured(), id, nonce, String(row.grant_body))) ||
          !equal(digest(String(r.bootstrap)), String(row.bootstrap_hash).split(':').at(-1)!)) embedFailure('INVALID_EMBED_TOKEN', 401);
      if (!g.allowedDomains.includes(parentOrigin)) embedFailure('EMBED_ORIGIN_DENIED', 403);
      if (Number(row.redeemed)) embedFailure('EMBED_BOOTSTRAP_REPLAY', 401);
      if (Number(row.bootstrap_expires_at) <= this.clock()) embedFailure('EMBED_BOOTSTRAP_EXPIRED', 401);
      const credential = randomBytes(32).toString('base64url'), expiresAt = this.clock() + g.durationMinutes * 60000;
      // #397: the presented bootstrap was just verified against the stored
      // body, so a legacy row's verifier is upgraded to the signed format in
      // the same atomic consume — every later read then verifies the HMAC.
      const consumed = /^[a-f0-9]{64}$/.test(String(row.bootstrap_hash))
        ? await c.query('UPDATE h6_sessions SET redeemed = 1, credential_hash = ?, expires_at = ?, parent_origin = ?, channel_id = ?, bootstrap_hash = ? WHERE session_id = ? AND redeemed = 0 AND revoked = 0 RETURNING session_id', [credentialHash(credential, g, row), expiresAt, parentOrigin, channelId, `${nonce}:${digest(String(r.bootstrap))}`, id])
        : await c.query('UPDATE h6_sessions SET redeemed = 1, credential_hash = ?, expires_at = ?, parent_origin = ?, channel_id = ? WHERE session_id = ? AND redeemed = 0 AND revoked = 0 RETURNING session_id', [credentialHash(credential, g, row), expiresAt, parentOrigin, channelId, id]);
      if (!consumed.length) embedFailure('EMBED_BOOTSTRAP_REPLAY', 401);
      return { credential, expiresAt, sessionId: id, experience: g.experience };
    });
  }
  /** Wait for validation (including guarded writes) to roll back before opening
   * a separate audit transaction. SQLite serializes it with BEGIN IMMEDIATE. */
  private async withExpiryAudit<T>(id: string, work: (c: SqlConnection) => Promise<T>): Promise<T> {
    try { return await this.database.transaction(work); }
    catch (error) {
      if (error instanceof MetadataError && error.code === 'EMBED_SESSION_EXPIRED') {
        await tryAppendWorkspaceAudit(this.database, async c => {
          // Lock before the history lookup so concurrent Postgres observers
          // see the first committed entry even across service instances.
          const now = this.clock(), lock = this.database.dialect === 'postgres' ? ' FOR UPDATE' : '';
          const [row] = await c.query(`SELECT * FROM h6_sessions WHERE session_id = ? AND redeemed = 1 AND expires_at <= ?${lock}`, [id, now]);
          if (!row) return;
          const tenantId = String(row.tenant_id), action = 'embed.session.expired';
          const prior = await c.query('SELECT event_id FROM h8_audit WHERE tenant_id = ? AND action = ? AND subject = ? LIMIT 1', [tenantId, action, id]);
          if (!prior.length) await appendOperatorAudit(c, { action, tenantId, subject: id,
            detail: sessionAuditDetail(this.readGrant(row)) }, now);
        });
      }
      throw error;
    }
  }
  private async activeSession(c: SqlConnection, id: string, credential: string): Promise<EmbedSession> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(credential)) embedFailure('INVALID_EMBED_TOKEN', 401);
    // A session ID alone must not trigger grant, tenant or membership checks.
    // Do the same bounded work on a miss. Only the verified grant below can
    // decide which credential format actually authorizes the request.
    const [proof] = await c.query('SELECT credential_hash, bootstrap_hash FROM h6_sessions WHERE session_id = ?', [identifier(id)]);
    const stored = String(proof?.credential_hash ?? '');
    const plain = equal(digest(credential), stored);
    const claimed = equal(claimedCredentialHash(credential, String(proof?.bootstrap_hash ?? '')), stored);
    if (!plain && !claimed) embedFailure('INVALID_EMBED_TOKEN', 401);
    const row = await this.load(c, id), g = await this.check(c, row);
    if (!row.credential_hash || !equal(credentialHash(credential, g, row), String(row.credential_hash))) embedFailure('INVALID_EMBED_TOKEN', 401);
    if (!Number(row.redeemed) || Number(row.expires_at) <= this.clock()) embedFailure('EMBED_SESSION_EXPIRED', 401);
    return { ...g, id, expiresAt: Number(row.expires_at), parentOrigin: String(row.parent_origin), channelId: String(row.channel_id) };
  }
  async verify(id: string, credential: string): Promise<{ session: EmbedSession; context: TenantContext }> {
    const session = await this.withExpiryAudit(id, c => this.activeSession(c, id, credential));
    const context = await this.context(session);
    if (session.experience.kind === 'full-app' && Object.keys(session.tags).length) {
      claimedApps.set(context, { id, tags: Object.freeze({ ...session.tags }), anonymous: false });
    }
    await this.authorize(context, session); return { session, context };
  }
  private async lockSession(c: SqlConnection, id: string): Promise<void> {
    await c.query(this.database.dialect === 'postgres' ? 'SELECT key_id FROM h6_keys WHERE key_id = ? FOR SHARE'
      : 'UPDATE h6_keys SET active = active WHERE key_id = ?', [this.configured().id]);
    await c.query('UPDATE h6_sessions SET revoked = revoked WHERE session_id = ?', [id]);
  }
  /** After asset authorization, serialize the mutation with key retirement,
   * revocation and tenant revisions. An expiry during the write rolls it back. */
  async writeBookmarks<T>(id: string, credential: string, write: (store: ReaderBookmarks) => Promise<T>): Promise<T> {
    return this.withExpiryAudit(id, async c => {
      await this.lockSession(c, id);
      const session = await this.activeSession(c, id, credential);
      const result = await write(new ReaderBookmarks(c, session));
      if (session.expiresAt <= this.clock()) embedFailure('EMBED_SESSION_EXPIRED', 401);
      return result;
    });
  }
  /** Full-app author writes use the standalone CAS path (no security revision
   * bump). Still check embed revocation/config/key/expiry in the commit transaction;
   * a request admitted before revocation cannot commit afterwards. Immediately
   * before the tenant transaction commits, a narrow recheck re-reads only the
   * locked session row's deadline (#392): the key/session locks already
   * serialize explicit revocation, but time can advance during the mutation,
   * and a full re-validation would falsely reject writes that legitimately
   * advance the tenant revisions the admission check compares against. */
  protectAppWrites(context: TenantContext, id: string, credential: string): void {
    this.metadata.guardWrites(context, write => this.withExpiryAudit(id, async c => {
      // Hold the operator-owned key/session rows until the tenant write commits.
      // The real metadata mutation still uses the restricted tenant pool on PG.
      await this.lockSession(c, id);
      const validate = async () => {
        // checked() already holds the tenant row lock. Reacquiring it through the
        // operator pool would deadlock; all validation predicates remain identical.
        const row = await this.load(c, id), grant = await this.check(c, row, false);
        if (grant.experience.kind !== 'full-app' || grant.anonymous || grant.tenantId !== context.tenantId || grant.namespaceId !== context.namespaceId || grant.userId !== context.userId) embedFailure('EMBED_SCOPE_DENIED', 403);
        if (!/^[A-Za-z0-9_-]{43}$/.test(credential) || !row.credential_hash || !equal(credentialHash(credential, grant, row), String(row.credential_hash))) embedFailure('INVALID_EMBED_TOKEN', 401);
        if (!Number(row.redeemed) || Number(row.expires_at) <= this.clock()) embedFailure('EMBED_SESSION_EXPIRED', 401);
      };
      const recheck = async () => {
        const row = await this.load(c, id);
        if (Number(row.revoked)) embedFailure('EMBED_SESSION_REVOKED', 401);
        if (!Number(row.redeemed) || Number(row.expires_at) <= this.clock()) embedFailure('EMBED_SESSION_EXPIRED', 401);
      };
      // SQLite has one serialized connection and no SQL role boundary.
      return write(validate, this.database.dialect === 'sqlite' ? c : undefined, recheck);
    }));
  }
  async revoke(context: TenantContext, id: string): Promise<void> {
    this.metadata.assertContext(context);
    await this.metadata.revisions(context);
    await this.database.transaction(async c => {
      const row = await this.tenantSession(c, context, id);
      const issuer = await this.membership(c, context.tenantId, context.namespaceId, context.userId);
      if (row.issuer_id !== context.userId && !hasCapability(issuer.role as Parameters<typeof hasCapability>[0], 'admin')) embedFailure('EMBED_SCOPE_DENIED', 403);
      if (!await this.retireSession(c, id)) return;
      // Revocation must still work after key rotation. Only the row and current
      // membership authorize it. Project identifiers from the grant for audit only.
      const grant = JSON.parse(String(row.grant_body)) as SessionGrant;
      await appendOperatorAudit(c, { action: 'embed.session.revoked', actor: context.userId,
        tenantId: context.tenantId, subject: id, detail: sessionAuditDetail(grant) }, this.clock());
    });
  }
  async renew(context: TenantContext, id: string) {
    this.metadata.assertContext(context);
    const row = await this.database.transaction(c => this.tenantSession(c, context, id));
    if (row.issuer_id !== context.userId) embedFailure('RESOURCE_NOT_FOUND', 404);
    if (Number(row.revoked)) embedFailure('EMBED_SESSION_REVOKED', 401);
    // A bare digest cannot authenticate whether the original grant carried
    // claims. The backend must issue a fresh session from a trusted request.
    if (/^[a-f0-9]{64}$/.test(String(row.bootstrap_hash))) embedFailure('INVALID_EMBED_TOKEN', 401);
    const grant = this.readGrant(row);
    return this.issueSession(context, grant.request, grant.anonymous, { id, grant });
  }
}
