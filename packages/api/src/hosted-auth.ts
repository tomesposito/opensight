import { disabledAnalytics } from './analytics.js';
import { mergeIdentities, moveMembership } from './identity-merge.js';
import { appendMetadataEvent } from './metadata-outbox.js';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { SecurityOptions, Identity } from './security.js';
import { MetadataError, type Database, type SqlConnection, type SqlRow } from './metadata-db.js';
import type { HostedConfig } from './hosted-config.js';
import { base32, digest, equal, hashPassword, passwordInput, seal, unseal, verifyPassword, verifyTotp } from './auth-crypto.js';
import { identifier } from './metadata-resources.js';
import { emailAddress } from './mail.js';
import { appendOperatorAudit } from './operator-audit.js';
import { workspaceLabel } from './workspace-naming.js';
import type { TenantContext } from './metadata.js';
import { mcpRouteAllowed } from '@opensight/mcp-server/http';

export interface MemberDelegation {
  subject: string; tenantId: string; namespaceId: string; userId: string; membershipVersion: number; keyId: string; origin: string; issuer: string; audience: string;
}

/** A workspace picker challenge lives at most five minutes and is single-use. */
export const LOGIN_SELECTION_MS = 5 * 60 * 1000;
const ACTIVITY_THROTTLE_MS = 5 * 60 * 1000;
export interface LoginReset {
  resetRequired: true; resetToken: string; secret: string; uri: string;
}

function authenticatorSetup(secret: string, email: string) {
  const encoded = base32(Buffer.from(secret, 'base64'));
  return { secret: encoded, uri: `otpauth://totp/${encodeURIComponent(`OpenSight:${email}`)}?secret=${encoded}&issuer=OpenSight&algorithm=SHA1&digits=6&period=30` };
}

export interface LoginSession { token: string; expiresAt: number; tenantId: string }
export interface BrowserSession extends LoginSession { refreshToken: string }
export interface LoginWorkspace { tenantId: string; name: string; slug: string | null }
export interface LoginSelection {
  selectionRequired: true; email: string; workspaces: LoginWorkspace[];
  selectionToken: string; selectionExpiresAt: number;
}

function denied(): never { throw new MetadataError('AUTHENTICATION_FAILED', 401); }
function mismatch(): never { throw new MetadataError('SECURITY_INVITATION_PRINCIPAL_MISMATCH', 403); }

/** Issue #383: the member a scope denial was decided against, captured at
 * verification time (tenant included, from the delegation binding). It rides
 * the thrown error as a dedicated property — never in `detail`, which some
 * error handlers serialize into responses. */
export interface VerifiedScopeActor { namespaceId: string; userId: string; tenantId: string }
export function verifiedScopeActor(error: unknown): VerifiedScopeActor | undefined {
  if (!(error instanceof MetadataError) || error.code !== 'MCP_SCOPE_REQUIRED') return undefined;
  const actor = (error as { verifiedActor?: unknown }).verifiedActor;
  if (!actor || typeof actor !== 'object') return undefined;
  const { namespaceId, userId, tenantId } = actor as Record<string, unknown>;
  if (typeof namespaceId !== 'string' || typeof userId !== 'string' || typeof tenantId !== 'string') return undefined;
  return { namespaceId, userId, tenantId };
}
function scopeDenied(actor: VerifiedScopeActor): MetadataError {
  const error = new MetadataError('MCP_SCOPE_REQUIRED', 403);
  (error as { verifiedActor?: VerifiedScopeActor }).verifiedActor = actor;
  return error;
}
export function normalizedEmail(value: unknown): string {
  if (!emailAddress(value)) throw new MetadataError('EMAIL_INVALID', 400);
  return value.toLowerCase();
}
/** Never let a scalar subquery choose an arbitrary legacy primary. An alias
 * is eligible only when there are no primary matches anywhere. */
async function identitiesByEmail(c: SqlConnection, email: string, tenantId?: string): Promise<SqlRow[]> {
  const address = normalizedEmail(email);
  return c.query(`WITH primaries AS (SELECT subject FROM h2_identities WHERE lower(email) = ?)
    SELECT i.*, CASE WHEN EXISTS (SELECT 1 FROM h2_identities peer
      WHERE lower(peer.email) = lower(i.email) AND peer.subject <> i.subject) THEN 1 ELSE 0 END AS shared_email
    FROM h2_identities i WHERE i.subject IN (
      SELECT subject FROM primaries UNION ALL SELECT subject FROM h2_identity_aliases
      WHERE alias_email = ? AND NOT EXISTS (SELECT 1 FROM primaries))
    ${tenantId ? "AND ((SELECT COUNT(*) FROM primaries) < 2 OR EXISTS (SELECT 1 FROM h2_memberships m WHERE m.subject = i.subject AND m.tenant_id = ? AND m.status = 'active'))" : ''}`,
  [address, address, ...(tenantId ? [tenantId] : [])]);
}
function principal(row: SqlRow | undefined, email: string): string {
  if (!row) return email;
  return Number(row.shared_email) ? `subject:${row.subject}` : String(row.email).toLowerCase();
}
export async function resolveIdentityByEmail(c: SqlConnection, email: string): Promise<SqlRow | undefined> {
  const rows = await identitiesByEmail(c, email);
  if (rows.length > 1) denied();
  return rows[0];
}
export class DuplicateSignIn extends MetadataError {
  constructor() {
    super('AUTHENTICATION_FAILED', 401, 'Duplicate sign-ins exist for your email address. Sign in with a workspace ID, then choose Link another sign-in in Account and prove both sign-ins.');
  }
}
export function tokenInput(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) denied();
  return value;
}
const membershipSelect = `SELECT m.*, t.state, r."authorization", r.policy, r.configuration, u.body FROM h2_memberships m
  JOIN h1_tenants t ON t.tenant_id = m.tenant_id
  JOIN h1_revisions r ON r.tenant_id = m.tenant_id AND r.namespace_id = m.namespace_id
  JOIN h1_resources u ON u.tenant_id = m.tenant_id AND u.namespace_id = m.namespace_id AND u.kind = 'user' AND u.owner_id = '' AND u.resource_id = m.user_id`;

/** Trusted operator action. A retired key ID can never be reactivated by an old process. */
export async function activateAuthKey(database: Database, config: HostedConfig): Promise<void> {
  await database.transaction(async c => {
    await c.query('UPDATE h2_control SET id = id WHERE id = 1');
    const prior = (await c.query('SELECT * FROM h2_keys WHERE key_id = ?', [config.keyId]))[0];
    const fingerprint = digest(config.signingKey);
    if (prior) {
      if (prior.fingerprint !== fingerprint || Number(prior.active) !== 1) throw new MetadataError('AUTH_KEY_REUSED', 503);
      return;
    }
    await c.query('UPDATE h2_keys SET active = 0 WHERE active = 1');
    await c.query('INSERT INTO h2_keys VALUES (?,?,1)', [config.keyId, fingerprint]);
    // The log names the new key ID only: the signing key and its fingerprint never leave the key store.
    await appendOperatorAudit(c, { action: 'auth.key-rotated', detail: { keyId: config.keyId } });
  });
}

export class HostedAuth {
  analytics = disabledAnalytics;
  private constructor(private readonly database: Database, private readonly config: HostedConfig, private readonly clock: () => number) {}
  static async create(database: Database, config: HostedConfig, clock = Date.now, initializeKey = true): Promise<HostedAuth> {
    if (database.durable !== true) throw new MetadataError('DURABLE_MEMBERSHIP_STORE_REQUIRED', 503);
    const auth = new HostedAuth(database, config, clock);
    await database.transaction(async c => {
      await c.query('UPDATE h2_control SET id = id WHERE id = 1');
      if (initializeKey && !(await c.query('SELECT * FROM h2_keys')).length) await c.query('INSERT INTO h2_keys VALUES (?,?,1)', [config.keyId, digest(config.signingKey)]);
      await auth.key(c);
    });
    return auth;
  }
  private async key(c: SqlConnection, shared = false): Promise<void> {
    const sql = shared ? 'SELECT * FROM h2_keys WHERE key_id = ? AND active = 1 FOR SHARE'
      : 'UPDATE h2_keys SET active = active WHERE key_id = ? AND active = 1 RETURNING *';
    const key = (await c.query(sql, [this.config.keyId]))[0];
    if (!key || Number(key.active) !== 1 || !equal(String(key.fingerprint), digest(this.config.signingKey))) throw new MetadataError('AUTH_KEY_REVOKED', 401);
  }
  /** Reserve attempts before expensive crypto; durable buckets survive restarts and serialize nodes. */
  async limit(principal: string, peer: string, target?: string): Promise<void> {
    const now = this.clock(), window = 900000;
    const allowed = await this.database.transaction(async c => {
      await c.query('DELETE FROM h2_attempts WHERE window_start <= ?', [now - window]);
      let allowed = true;
      // Charge the narrowest buckets first (#410): a peer or principal denial
      // breaks out before the global increment commits, so one unauthenticated
      // peer cannot exhaust the deployment-wide bucket. Distributed abuse
      // still trips global, which is charged last. When a later bucket denies,
      // the narrower buckets that passed are refunded, so a global denial does
      // not consume a peer's or principal's own quota; the denying bucket
      // keeps its increment, which is what holds the cap.
      const charged: string[] = [];
      for (const [name, maximum] of [[`peer:${peer}`, 50], [`principal:${principal}`, 10], ...(target ? [[`principal:${target}`, 10] as const] : []), ['global', 200]] as const) {
        const bucket = digest(name);
        const row = (await c.query(`INSERT INTO h2_attempts VALUES (?,?,1)
          ON CONFLICT (bucket) DO UPDATE SET attempts = h2_attempts.attempts + 1 RETURNING attempts`, [bucket, now]))[0]!;
        if (Number(row.attempts) > maximum) {
          allowed = false;
          // A refunded bucket that reaches zero is deleted in the same
          // transaction (#433): a zero-count row carries no quota, and a
          // bucket minted by this very attempt would otherwise linger for
          // the whole window — under a saturated global bucket, each fresh
          // principal would leave one behind, growing the table without
          // bound. Deleting it also means the refunded attempt never
          // started that bucket's window.
          for (const prior of charged) {
            await c.query('UPDATE h2_attempts SET attempts = attempts - 1 WHERE bucket = ?', [prior]);
            await c.query('DELETE FROM h2_attempts WHERE bucket = ? AND attempts <= 0', [prior]);
          }
          break;
        }
        charged.push(bucket);
      }
      return allowed;
    });
    if (!allowed) throw new MetadataError('AUTH_RATE_LIMITED', 429);
  }
  private async membership(c: SqlConnection, subject: string, tenantId: string, { invited, shared }: { invited?: boolean; shared?: boolean } = {}): Promise<SqlRow> {
    // Same lock order as H1 admission: tenant first. A committed suspension wins subsequent admission.
    const sql = shared ? "SELECT version FROM h1_tenants WHERE tenant_id = ? AND state = 'active' FOR SHARE"
      : "UPDATE h1_tenants SET version = version WHERE tenant_id = ? AND state = 'active' RETURNING version";
    const lock = await c.query(sql, [tenantId]);
    if (!lock.length) denied();
    const row = (await c.query(`${membershipSelect} WHERE m.subject = ? AND m.tenant_id = ?`, [subject, tenantId]))[0];
    if (!row || Number(row.reset_pending) !== 0 || row.state !== 'active' || row.status !== 'active' && !(invited && row.status === 'invited')) denied();
    return row;
  }
  private async findInvitation(c: SqlConnection, token: string): Promise<SqlRow | undefined> {
    const hash = digest(token);
    return (await c.query('SELECT * FROM h2_invitations WHERE token_hash = ?', [hash]))[0]
      ?? (await c.query('SELECT * FROM h2_invitations WHERE copy_token_hash = ?', [hash]))[0];
  }
  private async invitation(c: SqlConnection, token: string): Promise<SqlRow> {
    const row = await this.findInvitation(c, token);
    if (!row || Number(row.expires_at) <= this.clock()) denied();
    await this.membership(c, String(row.subject), String(row.tenant_id), { invited: true });
    // The lookup above can precede a concurrent revocation's tenant lock. Read
    // again while holding that lock so enrollment/acceptance cannot use stale state.
    const current = await this.findInvitation(c, token);
    if (!current || current.subject !== row.subject || Number(current.expires_at) <= this.clock()) denied();
    return current;
  }
  async enroll(tokenValue: unknown, passwordValue: unknown, peer: string): Promise<{ enrollmentRequired: boolean; secret?: string; uri?: string }> {
    const token = tokenInput(tokenValue), password = passwordInput(passwordValue);
    await this.limit(`invite:${digest(token)}`, peer);
    const invite = await this.database.transaction(c => this.invitation(c, token));
    const subject = String(invite.subject);
    // Do memory-hard work outside the database transaction; compare state again before storing.
    const existing = (await this.database.transaction(c => c.query('SELECT * FROM h2_identities WHERE subject = ?', [subject])))[0];
    if (!existing) denied();
    if (existing.status === 'active') return { enrollmentRequired: false };
    const passwordHash = existing.password_hash ? String(existing.password_hash) : await hashPassword(password);
    if (existing.password_hash && !await verifyPassword(password, passwordHash)) denied();
    const secret = existing.totp_secret ? unseal(String(existing.totp_secret), this.config.encryptionKey, `totp:${subject}`) : randomBytes(20).toString('base64');
    return this.database.transaction(async c => {
      if ((await this.invitation(c, token)).subject !== subject) denied();
      const changed = await c.query(`UPDATE h2_identities SET password_hash = ?, totp_secret = ?, status = 'enrolling'
        WHERE subject = ? AND status = ? AND COALESCE(password_hash, '') = ? RETURNING subject`,
        [passwordHash, seal(secret, this.config.encryptionKey, `totp:${subject}`), subject, String(existing.status), String(existing.password_hash ?? '')]);
      if (!changed.length) throw new MetadataError('AUTH_ENROLLMENT_CONFLICT', 409);
      return { enrollmentRequired: true, ...authenticatorSetup(secret, String(existing.email)) };
    });
  }
  private async credentials(subject: string, password: string): Promise<SqlRow> {
    const row = (await this.database.transaction(c => c.query('SELECT * FROM h2_identities WHERE subject = ?', [subject])))[0];
    if (!row?.password_hash || !await verifyPassword(password, String(row.password_hash))) denied();
    return row;
  }
  private async consumeTotp(c: SqlConnection, credentials: SqlRow, code: string, replay = false): Promise<number> {
    const subject = String(credentials.subject), encrypted = String(credentials.totp_secret);
    const secret = Buffer.from(unseal(encrypted, this.config.encryptionKey, `totp:${subject}`), 'base64');
    const step = verifyTotp(secret, code, this.clock(), replay ? -1 : Number(credentials.last_step));
    if (step === undefined) denied();
    if (replay) return step;
    const rows = await c.query(`UPDATE h2_identities SET last_step = ? WHERE subject = ? AND last_step < ? AND password_hash = ? AND totp_secret = ?
        AND COALESCE(reset_id, '') = ? RETURNING subject`,
      [step, subject, step, String(credentials.password_hash), encrypted, String(credentials.reset_id ?? '')]);
    if (!rows.length) denied();
    return step;
  }
  async accept(tokenValue: unknown, passwordValue: unknown, code: string, peer: string): Promise<{ accepted: true }> {
    const token = tokenInput(tokenValue), password = passwordInput(passwordValue);
    await this.limit(`invite:${digest(token)}`, peer);
    const invite = await this.database.transaction(c => this.invitation(c, token));
    const credentials = await this.credentials(String(invite.subject), password);
    const activated = await this.database.transaction(async c => {
      const current = await this.invitation(c, token);
      if (current.subject !== credentials.subject || credentials.reset_id !== null) denied();
      // Accepted replays only acknowledge completion. They never issue credentials or reset MFA.
      await this.consumeTotp(c, credentials, code, Number(current.accepted) === 1);
      if (Number(current.accepted) !== 1) {
        await c.query("UPDATE h2_identities SET status = 'active' WHERE subject = ?", [String(current.subject)]);
        await c.query("UPDATE h2_memberships SET status = 'active', version = version + 1 WHERE subject = ? AND tenant_id = ? AND status = 'invited'", [String(current.subject), String(current.tenant_id)]);
        const scope = (await c.query('SELECT namespace_id FROM h1_namespaces WHERE tenant_id = ?', [String(current.tenant_id)]))[0]!;
        await appendMetadataEvent(c, { tenantId: String(current.tenant_id), namespaceId: String(scope.namespace_id) }, 'membership.accepted');
        await c.query('UPDATE h2_invitations SET accepted = 1 WHERE invitation_id = ?', [String(current.invitation_id)]);
        return { tenantId: String(current.tenant_id), namespaceId: String(scope.namespace_id) };
      }
    });
    if (activated) this.analytics.track(activated, { name: 'user_activated' });
    return { accepted: true };
  }
  /** Called with both tenants locked. An address can move only from an
   * otherwise unused placeholder, never from another person's account. */
  private async linkInvitedAddress(c: SqlConnection, subject: string, invite: SqlRow, token: string): Promise<void> {
    // Before the upgrade the administrator and recipient had the same token.
    // Neither a legacy link nor an administrator's copy proves mailbox control.
    if (!invite.invited_email || !equal(String(invite.token_hash), digest(token))) mismatch();
    await c.query('UPDATE h2_control SET id = id WHERE id = 1');
    const placeholder = String(invite.subject), tenantId = String(invite.tenant_id);
    const [eligible] = await c.query(`SELECT p.email FROM h2_identities p
      JOIN h2_memberships m ON m.subject = p.subject AND m.tenant_id = ? AND m.status = 'invited'
      JOIN h2_identities person ON person.subject = ? AND person.status = 'active' AND person.reset_id IS NULL
        AND person.password_hash IS NOT NULL AND person.totp_secret IS NOT NULL
      WHERE p.subject = ? AND p.email = ? AND p.status = 'invited'
        AND p.password_hash IS NULL AND p.totp_secret IS NULL
        AND NOT EXISTS (SELECT 1 FROM h2_identities other WHERE lower(other.email) = lower(p.email) AND other.subject <> p.subject)
        AND NOT EXISTS (SELECT 1 FROM h2_memberships WHERE subject = p.subject AND tenant_id <> m.tenant_id)
        AND NOT EXISTS (SELECT 1 FROM h2_memberships WHERE subject = person.subject AND tenant_id = m.tenant_id)
        AND NOT EXISTS (SELECT 1 FROM h2_invitations WHERE subject = p.subject AND invitation_id <> ?)
        AND NOT EXISTS (SELECT 1 FROM h2_sessions WHERE subject = p.subject)
        AND NOT EXISTS (SELECT 1 FROM h2_login_selections WHERE subject = p.subject)
        AND NOT EXISTS (SELECT 1 FROM h2_mcp_grants WHERE subject = p.subject)
        AND NOT EXISTS (SELECT 1 FROM h2_identity_aliases WHERE subject = p.subject OR alias_email = p.email)`,
    [tenantId, subject, placeholder, invite.invited_email, String(invite.invitation_id)]);
    if (!eligible) mismatch();

    const invited = await this.membership(c, placeholder, tenantId, { invited: true });
    await moveMembership(c, invited, subject, String(eligible.email));
    await c.query('DELETE FROM h2_identities WHERE subject = ?', [placeholder]);
    await c.query('INSERT INTO h2_identity_aliases (alias_email, subject) VALUES (?,?)', [String(eligible.email), subject]);
  }
  /** Join another workspace using an already verified, MFA-backed session. */
  async acceptInvitation(context: TenantContext, tokenValue: unknown, peer: string): Promise<{ accepted: true }> {
    const token = tokenInput(tokenValue);
    await this.limit(`invite:${digest(token)}`, peer);
    const activated = await this.database.transaction(async c => {
      const source = (await c.query("SELECT subject FROM h2_memberships WHERE tenant_id = ? AND namespace_id = ? AND user_id = ? AND status = 'active'", [context.tenantId, context.namespaceId, context.userId]))[0];
      const target = await this.findInvitation(c, token);
      if (!source || !target) mismatch();
      if (source.subject !== target.subject && (context.delegated || !target.invited_email || target.token_hash !== digest(token)
        || !(await c.query("SELECT 1 FROM h2_identities WHERE subject = ? AND status = 'invited' AND password_hash IS NULL AND totp_secret IS NULL", [String(target.subject)])).length)) mismatch();
      // Serialize with removal/revocation in both workspaces, in stable order.
      for (const tenantId of [...new Set([context.tenantId, String(target.tenant_id)])].sort()) {
        const rows = await c.query("UPDATE h1_tenants SET version = version WHERE tenant_id = ? AND state = 'active' RETURNING tenant_id", [tenantId]);
        if (!rows.length) throw new MetadataError('TENANT_UNAVAILABLE', 403);
      }
      const member = await this.membership(c, String(source.subject), context.tenantId);
      if (Number(member.authorization) !== context.authorizationRevision) throw new MetadataError('AUTHORIZATION_REVISED', 403);
      const current = await this.findInvitation(c, token);
      if (!current || current.invitation_id !== target.invitation_id || current.tenant_id !== target.tenant_id) denied();
      if (current.subject !== source.subject && current.subject !== target.subject) mismatch();
      if (Number(current.accepted)) throw new MetadataError('INVITATION_USED', 409);
      if (Number(current.expires_at) === 0) throw new MetadataError('INVITATION_REVOKED', 409);
      if (Number(current.expires_at) <= this.clock()) throw new MetadataError('INVITATION_EXPIRED', 409);
      if (current.subject !== source.subject) await this.linkInvitedAddress(c, String(source.subject), current, token);
      const invited = await this.membership(c, String(source.subject), String(current.tenant_id), { invited: true });
      const changed = await c.query("UPDATE h2_memberships SET status = 'active', version = version + 1 WHERE subject = ? AND tenant_id = ? AND status = 'invited' RETURNING namespace_id", [String(source.subject), String(current.tenant_id)]);
      if (!changed.length) throw new MetadataError('INVITATION_USED', 409);
      await c.query('UPDATE h2_invitations SET accepted = 1 WHERE invitation_id = ?', [String(current.invitation_id)]);
      const scope = { tenantId: String(current.tenant_id), namespaceId: String(invited.namespace_id) };
      await appendMetadataEvent(c, scope, 'membership.accepted');
      return scope;
    });
    this.analytics.track(activated, { name: 'user_activated' });
    return { accepted: true };
  }
  /** Only live hosted bearers prove control of the surviving sign-in. A
   * failed proof must not even update the caller's workspace activity. */
  private async linkSession(c: SqlConnection, token: string): Promise<SqlRow> {
    if (typeof token !== 'string') denied();
    try { return (await this.session(c, token, true, false)).session; }
    catch (error) {
      if (error instanceof MetadataError && error.status === 401) denied();
      throw error;
    }
  }
  /** Match admission's key -> ordered tenants -> allocation lock order. */
  private async lockMerge(c: SqlConnection, retired: string, sessionTenant?: string): Promise<Set<string>> {
    await this.key(c);
    const tenants = await c.query('SELECT tenant_id FROM h2_memberships WHERE subject = ?', [retired]);
    const locked = new Set(tenants.map(row => String(row.tenant_id)));
    if (sessionTenant) locked.add(sessionTenant);
    for (const tenant of [...locked].sort()) {
      await c.query('UPDATE h1_tenants SET version = version WHERE tenant_id = ?', [tenant]);
    }
    if (!(await c.query('UPDATE h2_control SET id = id WHERE id = 1 RETURNING id')).length) denied();
    return locked;
  }
  /** Trusted operator action. Never select a pair by address or infer the
   * survivor from query order. Recheck the collision under the write locks. */
  async mergeCollision(survivingSubject: unknown, retiredSubject: unknown, reason: unknown): Promise<{ merged: true; mergeId: string }> {
    const survivor = identifier(survivingSubject), retired = identifier(retiredSubject);
    if (survivor === retired || typeof reason !== 'string' || !reason.trim() || reason.length > 1024
      || /[\x00-\x1f\x7f-\x9f]/.test(reason)) throw new MetadataError('METADATA_INVALID', 400);
    return this.database.transaction(async c => {
      const locked = await this.lockMerge(c, retired);
      const pair = await c.query('SELECT * FROM h2_identities WHERE subject IN (?,?)', [survivor, retired]);
      const person = pair.find(row => row.subject === survivor), duplicate = pair.find(row => row.subject === retired);
      if (!person || !duplicate || person.status !== 'active' || !person.password_hash || !person.totp_secret
        || String(person.email).toLowerCase() !== String(duplicate.email).toLowerCase()) denied();
      const mergeId = await mergeIdentities(c, person, duplicate, locked, this.config.encryptionKey.toString('base64'), this.clock(), reason.trim());
      return { merged: true, mergeId };
    });
  }
  /** A person signed in through a workspace can prove the other credential
   * at the same address. A third party cannot select between those rows. */
  private async linkTarget(c: SqlConnection, email: string, survivor: string, code: unknown): Promise<SqlRow | undefined> {
    const rows = await identitiesByEmail(c, email);
    if (rows.length <= 1) return rows[0];
    if (!rows.some(row => row.subject === survivor)) return;
    const others = rows.filter(row => row.subject !== survivor);
    if (others.length === 1) return others[0];
    const matches = others.filter(row => typeof code === 'string' && this.matchesCode(row, code));
    return matches.length === 1 ? matches[0] : undefined;
  }
  async linkIdentity(token: string, emailValue: unknown, passwordValue: unknown, code: unknown, peer: string): Promise<{ merged: true; mergeId: string }> {
    const session = await this.database.transaction(c => this.linkSession(c, token));
    const survivor = String(session.subject);
    let email: string, password: string;
    try { email = normalizedEmail(emailValue); password = passwordInput(passwordValue); }
    catch { denied(); }
    const target = await this.database.transaction(c => this.linkTarget(c, email, survivor, code));
    // Charge the caller and the other credential (including all its aliases)
    // together, charging the peer and global budgets just once.
    await this.limit(`link:${survivor}`, peer, `link-email:${principal(target, email)}`);
    if (!target?.password_hash) { await hashPassword(password); denied(); }
    const retired = String(target.subject);
    try {
      // As in login, keep the memory-hard password check outside the transaction.
      const proof = await this.credentials(retired, password);
      if (proof.status !== 'active' || survivor === retired) denied();
      return await this.database.transaction(async c => {
        const locked = await this.lockMerge(c, retired, String(session.tenant_id));
        const current = await this.linkSession(c, token);
        const [person] = await c.query("SELECT subject, email FROM h2_identities WHERE subject = ? AND status = 'active' AND reset_id IS NULL", [survivor]);
        const duplicate = await this.linkTarget(c, email, survivor, code);
        if (!person || current.subject !== survivor || duplicate?.status !== 'active' || duplicate.reset_id !== null || duplicate.subject !== retired
          || duplicate.subject === person.subject || duplicate.password_hash !== proof.password_hash
          || duplicate.totp_secret !== proof.totp_secret) denied();
        if (duplicate.totp_secret !== null) {
          if (typeof code !== 'string') denied();
          await this.consumeTotp(c, duplicate, code);
        }
        const mergeId = await mergeIdentities(c, person, duplicate, locked, this.config.encryptionKey.toString('base64'), this.clock());
        return { merged: true, mergeId };
      });
    } catch (error) {
      // Neither credential state nor tenant-local conflicts are a directory.
      if (error instanceof MetadataError && error.code !== 'AUTH_BUSY') denied();
      throw error;
    }
  }
  async listOwnMerges(token: string): Promise<{ mergeId: string; createdAt: number; actor: string; reason: string | null }[]> {
    return this.database.transaction(async c => {
      const session = await this.linkSession(c, token);
      const rows = await c.query(`SELECT merge_id, created_at, actor FROM h2_identity_merges
        WHERE surviving_subject = ? ORDER BY created_at DESC, merge_id`, [String(session.subject)]);
      return rows.map(row => ({ mergeId: String(row.merge_id), createdAt: Number(row.created_at),
        actor: String(row.actor), reason: null }));
    });
  }
  private matchesCode(row: SqlRow, code: string): boolean {
    if (row.status !== 'active' || !row.totp_secret || !row.password_hash) return false;
    try {
      const secret = unseal(String(row.totp_secret), this.config.encryptionKey, `totp:${row.subject}`);
      return verifyTotp(Buffer.from(secret, 'base64'), code, this.clock(), Number(row.last_step)) !== undefined;
    } catch { return false; }
  }
  async login(emailValue: unknown, passwordValue: unknown, code: string, tenantValue: unknown, peer: string, remember = false): Promise<BrowserSession | LoginSelection | LoginReset> {
    const email = normalizedEmail(emailValue), password = passwordInput(passwordValue);
    // An omitted workspace selects the picker flow below; an explicitly
    // supplied workspace keeps the exact historical behavior, including
    // validation order (identifier before the rate-limit reserve).
    const tenantId = tenantValue === undefined || tenantValue === null || tenantValue === '' ? undefined : identifier(tenantValue);
    const matches = await this.database.transaction(c => identitiesByEmail(c, email, tenantId));
    let identity = matches.length === 1 ? matches[0] : undefined;
    // An ambiguous deployment login has no resolved principal. In particular
    // it cannot exhaust either person's workspace-direct or alias budget.
    if (matches.length > 1) {
      // Check a single password even on a miss. Only a proved credential
      // gets guidance, never an address probe. Do not consume either code.
      const candidates = matches.filter(row => this.matchesCode(row, code));
      if (candidates.length === 1) identity = candidates[0];
    }
    await this.limit(principal(tenantId === undefined && matches.length > 1 ? undefined : identity, email), peer);
    // Unknown/uninitialized accounts still pay the same scrypt cost and return the same error.
    if (!identity?.password_hash) { await hashPassword(password); denied(); }
    const credentials = await this.credentials(String(identity.subject), password);
    if (credentials.status !== 'active') denied();
    if (tenantId === undefined && matches.length > 1) {
      if (!this.matchesCode(credentials, code)) denied();
      throw new DuplicateSignIn();
    }
    if (tenantId === undefined) return this.challenge(String(identity.subject), String(credentials.email), credentials, code, remember);
    return this.database.transaction(async c => {
      await this.key(c);
      const membership = await this.membership(c, String(identity.subject), tenantId);
      const step = await this.consumeTotp(c, credentials, code);
      if (credentials.reset_id !== null) return this.resetChallenge(credentials, step);
      return this.issueBrowserSession(c, membership, this.clock() + (remember ? 36000 : 900) * 1000);
    });
  }
  /** Issued only after the survivor's existing password and TOTP. The sealed
   * setup expires like a picker and is bound to this reset and proof. A
   * newer proof, another merge or an already completed reset invalidates it. */
  private resetChallenge(person: SqlRow, step: number): LoginReset {
    const secret = randomBytes(20).toString('base64');
    const resetToken = seal(JSON.stringify({ subject: person.subject, resetId: person.reset_id, step, secret,
      expiresAt: this.clock() + LOGIN_SELECTION_MS }), this.config.encryptionKey, `login-reset:${this.config.keyId}`);
    return { resetRequired: true, resetToken, ...authenticatorSetup(secret, String(person.email)) };
  }
  async completeReset(token: unknown, passwordValue: unknown, code: string, peer: string): Promise<{ reset: true }> {
    if (typeof token !== 'string' || token.length > 4096) denied();
    let proof: { subject: string; resetId: string; step: number; secret: string; expiresAt: number };
    try {
      proof = JSON.parse(unseal(token, this.config.encryptionKey, `login-reset:${this.config.keyId}`));
    } catch { denied(); }
    const { subject, resetId, step, secret, expiresAt } = proof;
    await this.limit(`reset:${subject}`, peer);
    let password: string;
    try { password = passwordInput(passwordValue); } catch { denied(); }
    const now = this.clock();
    if (expiresAt <= now || verifyTotp(Buffer.from(secret, 'base64'), code, now, -1) === undefined) denied();
    const [person] = await this.database.transaction(c => c.query(`SELECT password_hash FROM h2_identities
      WHERE subject = ? AND reset_id = ? AND last_step = ? AND status = 'active'`, [subject, resetId, step]));
    // As for enrollment, do memory-hard work outside the transaction.
    if (!person?.password_hash || await verifyPassword(password, String(person.password_hash))) denied();
    const hash = await hashPassword(password);
    return this.database.transaction(async c => {
      await this.key(c);
      const confirmed = verifyTotp(Buffer.from(secret, 'base64'), code, this.clock(), -1);
      if (confirmed === undefined || expiresAt <= this.clock()) denied();
      const updated = await c.query(`UPDATE h2_identities SET password_hash = ?, totp_secret = ?, last_step = ?, reset_id = NULL
        WHERE subject = ? AND reset_id = ? AND last_step = ? AND password_hash = ? AND status = 'active' RETURNING subject`,
      [hash, seal(secret, this.config.encryptionKey, `totp:${subject}`), confirmed, subject, resetId, step, person.password_hash!]);
      if (updated.length !== 1) denied();
      await c.query('UPDATE h2_memberships SET reset_pending = 0 WHERE subject = ? AND reset_pending = 1', [subject]);
      await appendOperatorAudit(c, { actor: subject, action: 'identity.credentials-reset', subject }, this.clock());
      return { reset: true };
    });
  }
  /**
   * Identity is already verified (rate limit, password, active status) and
   * the TOTP is consumed exactly once, in the same transaction that issues
   * the reset challenge, session or picker challenge.
   * A rollback leaves neither a session nor a reusable challenge.
   */
  private async challenge(subject: string, email: string, credentials: SqlRow, code: string, remember: boolean): Promise<BrowserSession | LoginSelection | LoginReset> {
    return this.database.transaction(async c => {
      await this.key(c);
      // Recovery grants no session. Requiring an admissible workspace here
      // would lock out a survivor whose only available workspace is on hold.
      if (credentials.reset_id !== null) return this.resetChallenge(credentials, await this.consumeTotp(c, credentials, code));
      const candidates = await c.query("SELECT tenant_id FROM h2_memberships WHERE subject = ? AND status = 'active' AND reset_pending = 0 ORDER BY tenant_id", [subject]);
      const admissible: SqlRow[] = [];
      for (const candidate of candidates) {
        // Admission semantics identical to membership(): tenant state
        // 'active' AND membership status 'active', tenant locked first. A
        // tenant suspended after an earlier login simply does not list.
        try { admissible.push(await this.membership(c, subject, String(candidate.tenant_id))); }
        catch (error) { if (!(error instanceof MetadataError && error.code === 'AUTHENTICATION_FAILED')) throw error; }
      }
      // Zero admissible memberships look exactly like a bad tenant (401, no
      // new enumeration signal); one membership never sees a picker.
      if (!admissible.length) denied();
      await this.consumeTotp(c, credentials, code);
      if (admissible.length === 1) return this.issueBrowserSession(c, admissible[0]!, this.clock() + (remember ? 36000 : 900) * 1000);
      const ids = admissible.map(m => String(m.tenant_id));
      const labels = await c.query(`SELECT tenant_id, display_name, slug FROM h1_tenants WHERE tenant_id IN (${ids.map(() => '?').join(',')})`, ids);
      const byId = new Map(labels.map(row => [String(row.tenant_id), row]));
      const workspaces = admissible.map(m => {
        const tenantId = String(m.tenant_id), info = byId.get(tenantId);
        return { tenantId, name: workspaceLabel(info?.display_name, tenantId), slug: typeof info?.slug === 'string' ? info.slug : null };
      }).sort((a, b) => a.name.localeCompare(b.name) || (a.tenantId < b.tenantId ? -1 : 1));
      const selectionToken = randomBytes(32).toString('base64url'), selectionExpiresAt = this.clock() + LOGIN_SELECTION_MS;
      // Issue #380: the lifetime chosen before MFA is stored on the challenge
      // as a ceiling. Completion may shorten it, never lengthen it.
      await c.query('INSERT INTO h2_login_selections (selection_id, subject, expires_at, consumed, remember) VALUES (?,?,?,0,?)',
        [digest(selectionToken), subject, selectionExpiresAt, remember ? 1 : 0]);
      return { selectionRequired: true as const, email, workspaces, selectionToken, selectionExpiresAt };
    });
  }
  /**
   * Completes a picker challenge. Unknown, consumed or expired selections,
   * suspended tenants and non-member tenants all fail closed with the same
   * AUTHENTICATION_FAILED — never revealing which check failed. Consume and
   * issue happen atomically, so a replayed token always loses the race.
   * The session lifetime is capped by the remember-me choice stored on the
   * challenge before MFA (issue #380): `remember` here can only shorten it.
   */
  async completeLogin(selectionValue: unknown, tenantValue: unknown, peer: string, remember = false): Promise<BrowserSession> {
    const selectionToken = tokenInput(selectionValue);
    let tenantId: string;
    try { tenantId = identifier(tenantValue); } catch { denied(); }
    const found = (await this.database.transaction(c => c.query('SELECT * FROM h2_login_selections WHERE selection_id = ?', [digest(selectionToken)])))[0];
    // Unknown tokens still reserve peer/global attempts; no principal is
    // disclosed, and all selection admission failures share the same error.
    try { await this.limit(found ? String(found.subject) : `selection:${digest(selectionToken)}`, peer); }
    catch (error) { if (error instanceof MetadataError && error.code === 'AUTH_RATE_LIMITED') denied(); throw error; }
    if (!found || Number(found.consumed) !== 0 || Number(found.expires_at) <= this.clock()) denied();
    const subject = String(found.subject);
    return this.database.transaction(async c => {
      try { await this.key(c); }
      catch (error) { if (error instanceof MetadataError && error.code === 'AUTH_KEY_REVOKED') denied(); throw error; }
      const membership = await this.membership(c, subject, tenantId);
      if (!(await c.query("SELECT subject FROM h2_identities WHERE subject = ? AND status = 'active' AND reset_id IS NULL", [subject])).length) denied();
      const consumed = await c.query('UPDATE h2_login_selections SET consumed = 1 WHERE selection_id = ? AND consumed = 0 AND expires_at > ? RETURNING selection_id',
        [digest(selectionToken), this.clock()]);
      if (!consumed.length) denied();
      // Issue #380: the stored pre-MFA choice is the ceiling — a completion
      // request can only shorten the lifetime, never lengthen it. Rows from
      // before the ceiling was stored read as unchecked (NULL/0).
      const stored = (await c.query('SELECT remember FROM h2_login_selections WHERE selection_id = ?', [digest(selectionToken)]))[0];
      const effectiveRemember = remember && Number(stored?.remember) === 1;
      return this.issueBrowserSession(c, membership, this.clock() + (effectiveRemember ? 36000 : 900) * 1000);
    });
  }

  private signature(prefix: string): string {
    return createHmac('sha256', this.config.signingKey).update(JSON.stringify([prefix, this.config.issuer, this.config.audience, this.config.origin])).digest('base64url');
  }
  private async issue(c: SqlConnection, membership: SqlRow, expiresAtLimit = Infinity): Promise<{ token: string; expiresAt: number; tenantId: string }> {
    const opaque = randomBytes(32).toString('base64url'), prefix = `h2.${this.config.keyId}.${opaque}`;
    const expiresAt = Math.min(expiresAtLimit, this.clock() + this.config.sessionSeconds * 1000), tenantId = String(membership.tenant_id);
    await c.query(`INSERT INTO h2_sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`,
      [digest(opaque), String(membership.subject), tenantId, String(membership.namespace_id), String(membership.user_id), this.config.issuer, this.config.audience, this.config.origin,
        expiresAt, this.config.keyId, Number(membership.version), Number(membership.authorization), Number(membership.policy), Number(membership.configuration)]);
    return { token: `${prefix}.${this.signature(prefix)}`, expiresAt, tenantId };
  }
  /**
   * Issue #371: every browser sign-in owns a stable session family. Rotation
   * (restore, workspace switch) inherits the family; a fresh sign-in mints a
   * new one. Logout revokes by family, so a replacement credential issued by
   * a rotation that committed first cannot outlive the confirmed logout.
   * Rows minted before families existed have family_id NULL and are their
   * own family (see familyOf).
   */
  private familyOf(row: SqlRow): string { return String(row.family_id ?? row.session_id); }
  private async issueBrowserSession(c: SqlConnection, membership: SqlRow, expiresAtLimit: number, familyId?: string): Promise<BrowserSession> {
    const session = await this.issue(c, membership, expiresAtLimit);
    const refreshToken = randomBytes(32).toString('base64url');
    await c.query('INSERT INTO h2_refresh_tokens (token_hash, session_id, tenant_id, expires_at, revoked, family_id) VALUES (?,?,?,?,0,?)',
      [digest(refreshToken), digest(session.token.split('.')[2]!), session.tenantId, session.expiresAt, familyId ?? randomBytes(32).toString('base64url')]);
    return { ...session, refreshToken };
  }
  /** Revoke every session and refresh credential in one sign-in family. The
   * refresh-row updates take the same row locks rotation's compare-and-set
   * takes, so rotation and revocation serialize against the family: a
   * rotation that committed first leaves its new row in the family for this
   * revocation to catch; one that has not committed finds its presented row
   * revoked and fails closed. */
  private async revokeSessionFamily(c: SqlConnection, familyId: string): Promise<void> {
    // Refresh rows first: this update locks the very row a concurrent
    // restore must compare-and-set before it may issue a replacement, so
    // the rotation either committed before this statement (its replacement
    // row is in the family and revoked here) or blocks and then fails its
    // recheck. Sessions are revoked by subquery afterwards — never from a
    // member list read earlier — so a replacement session committed while
    // the refresh update waited is revoked too.
    await c.query('UPDATE h2_refresh_tokens SET revoked = 1 WHERE COALESCE(family_id, session_id) = ?', [familyId]);
    await c.query('UPDATE h2_sessions SET revoked = 1 WHERE session_id IN (SELECT session_id FROM h2_refresh_tokens WHERE COALESCE(family_id, session_id) = ?)', [familyId]);
  }
  private async familyForSession(c: SqlConnection, sessionId: string): Promise<string | undefined> {
    const row = (await c.query('SELECT family_id, session_id FROM h2_refresh_tokens WHERE session_id = ?', [sessionId]))[0];
    return row ? this.familyOf(row) : undefined;
  }
  private async session(c: SqlConnection, token: string, readOnly = false, activity = true): Promise<{ session: SqlRow; membership: SqlRow }> {
    const parts = token.split('.');
    if (parts.length !== 4 || parts[0] !== 'h2' || parts[1] !== this.config.keyId || !/^[A-Za-z0-9_-]{43}$/.test(parts[2]!) || !equal(parts[3]!, this.signature(parts.slice(0, 3).join('.')))) denied();
    // Concurrent previews and saves verify the same bearer. Shared locks
    // fence key rotation, suspension and logout in the usual lock order.
    const shared = readOnly && this.database.dialect === 'postgres';
    await this.key(c, shared);
    const session = (await c.query('SELECT * FROM h2_sessions WHERE session_id = ?', [digest(parts[2]!)]))[0];
    const admitted = await this.admitSession(c, session, shared);
    if (activity) await this.recordActivity(c, admitted.membership);
    return admitted;
  }
  private async recordActivity(c: SqlConnection, membership: SqlRow): Promise<void> {
    const now = this.clock(), cutoff = now - ACTIVITY_THROTTLE_MS;
    if (membership.last_activity_at != null && Number(membership.last_activity_at) > cutoff) return;
    // Shared admissions can race. Recheck the cutoff on the row being written.
    // A failed statement aborts a Postgres transaction until rolled back.
    await c.query('SAVEPOINT opensight_activity');
    try {
      await c.query(`UPDATE h2_memberships SET last_activity_at = ?
        WHERE subject = ? AND tenant_id = ? AND status = 'active'
          AND (last_activity_at IS NULL OR last_activity_at <= ?)`,
        [now, String(membership.subject), String(membership.tenant_id), cutoff]);
    } catch {
      await c.query('ROLLBACK TO SAVEPOINT opensight_activity');
    }
    await c.query('RELEASE SAVEPOINT opensight_activity');
  }
  private async admitSession(c: SqlConnection, session: SqlRow | undefined, shared = false): Promise<{ session: SqlRow; membership: SqlRow }> {
    if (!session || Number(session.revoked) || Number(session.expires_at) <= this.clock() || session.issuer !== this.config.issuer || session.audience !== this.config.audience || session.origin !== this.config.origin || session.key_id !== this.config.keyId) denied();
    const membership = await this.membership(c, String(session.subject), String(session.tenant_id), { shared });
    const sql = shared ? 'SELECT session_id FROM h2_sessions WHERE session_id = ? AND revoked = 0 FOR SHARE'
      : 'UPDATE h2_sessions SET revoked = revoked WHERE session_id = ? AND revoked = 0 RETURNING session_id';
    const admitted = await c.query(sql, [String(session.session_id)]);
    if (!admitted.length) denied();
    // Configuration revisions fence content freshness independently of H2 credentials.
    // Keep the issue-time value stored, but ordinary content edits must not end sessions.
    if (membership.namespace_id !== session.namespace_id || membership.user_id !== session.user_id || Number(membership.version) !== Number(session.membership_version)
      || Number(membership.authorization) !== Number(session.authorization_revision) || Number(membership.policy) !== Number(session.policy_revision)) denied();
    const identity = (await c.query("SELECT subject FROM h2_identities WHERE subject = ? AND status = 'active'", [String(session.subject)]))[0];
    if (!identity) denied();
    return { session, membership };
  }
  /** Cookie-only exchange. Tenant/session locks and compare-and-set make rotation single-use. */
  async restore(value: unknown): Promise<BrowserSession> {
    const token = tokenInput(value), hash = digest(token);
    return this.database.transaction(async c => {
      await this.key(c);
      const refresh = (await c.query('SELECT * FROM h2_refresh_tokens WHERE token_hash = ?', [hash]))[0];
      if (!refresh || Number(refresh.revoked) || Number(refresh.expires_at) <= this.clock()) denied();
      const { session, membership } = await this.admitSession(c,
        (await c.query('SELECT * FROM h2_sessions WHERE session_id = ?', [String(refresh.session_id)]))[0]);
      if (refresh.tenant_id !== session.tenant_id) denied();
      const consumed = await c.query('UPDATE h2_refresh_tokens SET revoked = 1 WHERE token_hash = ? AND revoked = 0 AND expires_at > ? RETURNING token_hash', [hash, this.clock()]);
      if (!consumed.length) denied();
      const result = await this.issueBrowserSession(c, membership, Math.min(Number(refresh.expires_at), Number(session.expires_at)), this.familyOf(refresh));
      await c.query('UPDATE h2_sessions SET revoked = 1 WHERE session_id = ?', [String(session.session_id)]);
      await c.query('UPDATE h2_refresh_tokens SET revoked = 1 WHERE session_id = ?', [String(session.session_id)]);
      // Only a completed restore counts. restoreSuperseded also probes admission.
      await this.recordActivity(c, membership);
      return result;
    });
  }
  /**
   * Issue #379: true when the presented refresh token was already consumed
   * by a rotation whose replacement credential is still live in the same
   * session family. A restore that fails only because of that race is stale,
   * not dead: the browser's cookie jar may already hold the replacement, so
   * the caller must not expire the cookie on its 401. Tokens that are
   * unknown, expired, or revoked with no live successor (logout revokes the
   * whole family, #371) are not superseded and still clear the cookie.
   */
  async restoreSuperseded(value: unknown): Promise<boolean> {
    let token: string;
    try { token = tokenInput(value); } catch { return false; }
    const hash = digest(token);
    return this.database.transaction(async c => {
      await this.key(c);
      const presented = (await c.query('SELECT * FROM h2_refresh_tokens WHERE token_hash = ?', [hash]))[0];
      // Consumption is the discriminator: rotation revokes the presented row
      // while it is still live. An expired token (revoked = 0, deadline
      // passed) or one denied before consumption was not superseded — and
      // the legacy backfill can group independent sign-ins into one family,
      // so a live family member alone proves nothing about this token.
      if (!presented || !Number(presented.revoked) || Number(presented.expires_at) <= this.clock()) return false;
      const candidates = await c.query(`SELECT * FROM h2_refresh_tokens
        WHERE COALESCE(family_id, session_id) = ? AND token_hash <> ? AND revoked = 0 AND expires_at > ?`,
        [this.familyOf(presented), hash, this.clock()]);
      for (const successor of candidates) {
        // A successor counts only if it would actually be admitted: run the
        // same session admission restore uses, so a replacement invalidated
        // by suspension, revocation, key rotation, or a membership/policy
        // revision change does not suppress clearing a dead cookie.
        try {
          const { session } = await this.admitSession(c,
            (await c.query('SELECT * FROM h2_sessions WHERE session_id = ?', [String(successor.session_id)]))[0]);
          if (successor.tenant_id === session.tenant_id) return true;
        } catch { /* this candidate is not usable; try the next one */ }
      }
      return false;
    });
  }
  bearer(request: IncomingMessage): string {
    const value = request.headers.authorization;
    if (!value || value.length > 1024 || !/^Bearer [A-Za-z0-9_.-]+$/.test(value)) denied();
    return value.slice(7);
  }
  /** The existing SecurityOptions.authenticate seam remains transport/verifier independent. */
  readonly authenticate: SecurityOptions['authenticate'] = async request => {
    const token = this.bearer(request);
    if (!token.startsWith('mcp_a_')) return this.verify(token);
    const access = await this.mcpAccess(token);
    // Issue #383: the member is verified at this point, so the scope denial
    // carries that actor for the audit layer (see verifiedScopeActor).
    // Unverified credentials throw before any actor exists.
    if (!mcpRouteAllowed(request.method ?? 'GET', request.url ?? '', access.scopes)) throw scopeDenied({ ...access.identity, tenantId: access.tenantId });
    return { ...access.identity, delegated: true };
  };
  /** Only an authenticated H2 browser session can create a delegation. */
  async delegate(c: SqlConnection, token: string): Promise<MemberDelegation> {
    const { session, membership } = await this.session(c, token);
    return { subject: String(session.subject), tenantId: String(session.tenant_id), namespaceId: String(session.namespace_id), userId: String(session.user_id),
      membershipVersion: Number(membership.version), keyId: this.config.keyId, origin: this.config.origin, issuer: this.config.issuer, audience: this.config.audience };
  }
  async checkDelegation(c: SqlConnection, binding: MemberDelegation): Promise<Identity> {
    await this.key(c);
    const membership = await this.membership(c, binding.subject, binding.tenantId);
    if (binding.origin !== this.config.origin || binding.issuer !== this.config.issuer || binding.audience !== this.config.audience || binding.keyId !== this.config.keyId || membership.namespace_id !== binding.namespaceId || membership.user_id !== binding.userId
      || Number(membership.version) !== binding.membershipVersion
      || !(await c.query("SELECT subject FROM h2_identities WHERE subject = ? AND status = 'active'", [binding.subject])).length) denied();
    return { namespaceId: binding.namespaceId, userId: binding.userId };
  }
  async mcpAccess(token: string): Promise<{ identity: Identity; scopes: string[]; id: string; expiresAt: number; tenantId: string }> {
    if (!/^mcp_a_[A-Za-z0-9_-]{43}$/.test(token)) denied();
    return this.database.transaction(async c => {
      const row = (await c.query(`SELECT t.expires_at AS access_expiry, g.* FROM h2_mcp_tokens t JOIN h2_mcp_grants g ON g.grant_id = t.grant_id
        WHERE t.token_hash = ? AND t.kind = 'access' AND t.consumed = 0`, [digest(token)]))[0];
      if (!row || Number(row.revoked) || Number(row.access_expiry) <= this.clock() || Number(row.expires_at) <= this.clock()) denied();
      const binding = JSON.parse(String(row.binding)) as MemberDelegation;
      const identity = await this.checkDelegation(c, binding);
      // Lock/recheck after the tenant lock, in the same order as refresh/revoke.
      const current = (await c.query('UPDATE h2_mcp_grants SET revoked = revoked WHERE grant_id = ? AND revoked = 0 RETURNING *', [String(row.grant_id)]))[0];
      if (!current) denied();
      return { identity, scopes: String(current.scopes).split(' '), id: String(row.grant_id), expiresAt: Number(row.access_expiry), tenantId: binding.tenantId };
    });
  }
  async verify(token: string): Promise<Identity> {
    return this.database.transaction(async c => {
      const { session } = await this.session(c, token, true);
      return { namespaceId: String(session.namespace_id), userId: String(session.user_id) };
    });
  }
  /** Internal result binding. It contains no credential and never reaches an API response. */
  async resultSession(request: IncomingMessage): Promise<{ kind: 'author'; id: string; expiresAt: number }> {
    if (this.bearer(request).startsWith('mcp_a_')) {
      const access = await this.mcpAccess(this.bearer(request));
      if (!mcpRouteAllowed(request.method ?? 'GET', request.url ?? '', access.scopes)) throw new MetadataError('MCP_SCOPE_REQUIRED', 403);
      return { kind: 'author', id: access.id, expiresAt: access.expiresAt };
    }
    return this.database.transaction(async c => {
      const { session } = await this.session(c, this.bearer(request), true);
      return { kind: 'author', id: String(session.session_id), expiresAt: Number(session.expires_at) };
    });
  }
  async switchTenant(token: string, tenantValue: unknown): Promise<BrowserSession> {
    const tenantId = identifier(tenantValue);
    return this.database.transaction(async c => {
      const { session } = await this.session(c, token);
      const membership = await this.membership(c, String(session.subject), tenantId);
      const result = await this.issueBrowserSession(c, membership, Number(session.expires_at), await this.familyForSession(c, String(session.session_id)));
      await c.query('UPDATE h2_sessions SET revoked = 1 WHERE session_id = ?', [String(session.session_id)]);
      await c.query('UPDATE h2_refresh_tokens SET revoked = 1 WHERE session_id = ?', [String(session.session_id)]);
      return result;
    });
  }
  /** Clear ambient authority even after bearer expiry, revocation or tenant suspension. */
  async logoutBrowser(refreshToken: string | undefined, bearer?: string): Promise<void> {
    if (bearer) {
      try { await this.logout(bearer); }
      catch (error) { if (!(error instanceof MetadataError && error.status === 401)) throw error; }
    }
    if (!refreshToken) return;
    await this.database.transaction(async c => {
      const refresh = (await c.query('SELECT * FROM h2_refresh_tokens WHERE token_hash = ?', [digest(refreshToken)]))[0];
      if (!refresh) return;
      // Same tenant -> session -> refresh lock order as restore. No active-state
      // admission is needed to remove authority, including already expired rows.
      // Issue #371: revoke the whole session family, not just the presented
      // row's session — a restore that committed first replaced this cookie
      // with a new session/refresh pair in the same family, and a confirmed
      // logout must deny those replacement credentials too.
      await c.query('UPDATE h1_tenants SET version = version WHERE tenant_id = ?', [String(refresh.tenant_id)]);
      await this.revokeSessionFamily(c, this.familyOf(refresh));
    });
  }
  async logout(token: string): Promise<void> {
    await this.database.transaction(async c => {
      // Issue #371: do not admit the session first. A rotation revokes the
      // preceding bearer, so admission would deny exactly the stale-bearer
      // logout that must still revoke the family (logoutBrowser swallows
      // that 401 and would falsely confirm success). Authenticate the token
      // by its signature and key instead, then resolve the stored session
      // row whatever its revoked/expired state.
      const parts = token.split('.');
      if (parts.length !== 4 || parts[0] !== 'h2' || parts[1] !== this.config.keyId || !/^[A-Za-z0-9_-]{43}$/.test(parts[2]!) || !equal(parts[3]!, this.signature(parts.slice(0, 3).join('.')))) denied();
      await this.key(c);
      const session = (await c.query('SELECT * FROM h2_sessions WHERE session_id = ?', [digest(parts[2]!)]))[0];
      if (!session) denied();
      // A bearer belongs to a session family through its refresh row;
      // revoking by family also denies a replacement pair a concurrent
      // rotation already issued. A session with no refresh row (never a
      // browser session) keeps the original session-scoped revocation.
      const familyId = await this.familyForSession(c, String(session.session_id));
      if (familyId) { await this.revokeSessionFamily(c, familyId); return; }
      await c.query('UPDATE h2_sessions SET revoked = 1 WHERE session_id = ?', [String(session.session_id)]);
      await c.query('UPDATE h2_refresh_tokens SET revoked = 1 WHERE session_id = ?', [String(session.session_id)]);
    });
  }
}
