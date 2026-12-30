import { disabledAnalytics, type Analytics } from './analytics.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { hasCapability, isRole, type Role } from '@opensight/query-engine';
import { MetadataError, missing, type Database, type SqlConnection } from './metadata-db.js';
import { identifier, insertResource } from './metadata-resources.js';
import { moveOwnedResources } from './member-assets.js';
import { checksum, MetadataOperator, type TenantOperation } from './metadata-operator.js';
import { appendMetadataEvent } from './metadata-outbox.js';
import type { HostedConfig } from './hosted-config.js';
import type { MailTransport, MailMessage } from './mail.js';
import { digest, seal, unseal } from './auth-crypto.js';
import { escapeHtml } from './reports.js';
import { normalizedEmail, resolveIdentityByEmail } from './hosted-auth.js';
import { appendOperatorAudit } from './operator-audit.js';
import { applyDisposition, disposition, type JobDisposition, type JobOwnership } from './job-ownership.js';
import { deriveWorkspaceSlug, parseWorkspaceSlug, workspaceLabel } from './workspace-naming.js';
import { cloneTenantDefinitions } from './tenant-template.js';
import type { HostedUsage } from './hosted-usage.js';
import type { TenantContext } from './metadata.js';
import type { AssetGrant } from './organization.js';
import { parseHearAbout, type HearAboutInput } from './hear-about.js';

export interface OnboardingInput extends HearAboutInput { name: string; displayName: string; slug?: string; administrator: { email: string; name: string } }
interface SignupLifecycle { via: 'self_serve_signup'; beforeCreate(c: SqlConnection): Promise<void>; onCreated(c: SqlConnection, tenantId: string): Promise<void> }
export interface InvitationInput { email: string; name: string; role: Role }
export interface PendingInvitation { id: string; namespaceId: string; email: string; name: string; role: Role; expiresAt: string }
export interface RemovedMember {
  userId: string; namespaceId: string; name: string; role: Role;
  ownedAssetCount: number; grantCount: number; groupCount: number;
}
export interface InvitationDispatch {
  readonly configured: boolean;
  create<T>(context: TenantContext, invitationId: string, requestHash: string, work: (c: SqlConnection) => Promise<T>): Promise<T | undefined>;
}
export function invitationMessage(origin: string, tenantId: string, workspaceName: unknown, email: string, token: string): MailMessage {
  const tenantLine = workspaceName ? `<p>Workspace: ${escapeHtml(workspaceLabel(workspaceName, tenantId))}</p>` : `<p>Tenant: ${escapeHtml(tenantId)}</p>`;
  return { to: [email], subject: 'OpenSight invitation', html: `<p>You have been invited to OpenSight.</p>${tenantLine}<p><a href="${escapeHtml(origin)}/#invite=${token}">Set up your OpenSight account</a> in your browser: choose a password and register your authenticator app. If you already have an account, sign in to accept the invitation.</p><p>This invitation is single-use. Operators and automation can also use the enrollment API with this token:</p><code>${token}</code>` };
}
function label(value: unknown, field?: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || /[\x00-\x1f\x7f-\x9f]/.test(value)) throw new MetadataError('METADATA_INVALID', 400, field ? { field } : undefined);
  return value;
}
/** The deployment has one operator identity, separate from all tenant identities. */
export const operatorOperationId = (key: string): string => checksum(['deployment-operator', identifier(key)]);

export class HostedProvisioning {
  readonly operator: MetadataOperator;
  private readonly completing = new Map<string, Promise<TenantOperation>>();
  constructor(private readonly database: Database, private readonly config: HostedConfig, private readonly mail: MailTransport, private readonly clock = Date.now, private readonly jobs?: JobOwnership, private readonly analytics = disabledAnalytics, private readonly invitationDispatch?: InvitationDispatch, private readonly usage?: HostedUsage) {
    this.operator = new MetadataOperator(database);
  }
  private async reserveIn(c: SqlConnection, operationId: string, hash: string): Promise<void> {
    await c.query('INSERT INTO h2_requests VALUES (?,?) ON CONFLICT (operation_id) DO NOTHING', [operationId, hash]);
    const prior = (await c.query('SELECT request_hash FROM h2_requests WHERE operation_id = ?', [operationId]))[0]!;
    if (prior.request_hash !== hash) throw new MetadataError('OPERATION_ID_REUSED');
  }
  private async reserve(operationId: string, hash: string): Promise<void> {
    await this.database.transaction(c => this.reserveIn(c, operationId, hash));
  }
  async transition(key: string, tenantId: string, action: 'suspend' | 'resume' | 'delete', expectedVersion: number): Promise<TenantOperation> {
    identifier(tenantId);
    if (!['suspend', 'resume', 'delete'].includes(action) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw new MetadataError('METADATA_INVALID', 400);
    const operationId = operatorOperationId(key);
    await this.reserve(operationId, checksum({ action, tenantId, expectedVersion }));
    return this.operator.transition(operationId, tenantId, action, expectedVersion);
  }
  private async invite(c: SqlConnection, operationId: string, tenantId: string, namespaceId: string, userId: string, email: string, copyable = false): Promise<{ id: string; token: string; expiresAt: string }> {
    const identity = await resolveIdentityByEmail(c, email);
    const subject = identity ? String(identity.subject) : randomUUID();
    if (!identity) await c.query("INSERT INTO h2_identities (subject,email,status) VALUES (?,?,'invited')", [subject, email]);
    await c.query("INSERT INTO h2_memberships (subject,tenant_id,namespace_id,user_id,status) VALUES (?,?,?,?,'invited')", [subject, tenantId, namespaceId, userId]);
    const token = randomBytes(32).toString('base64url');
    // An administrator can share an enrollment link, but cannot prove control
    // of the recipient's mailbox. Only the sealed token goes into email.
    const copyToken = copyable ? randomBytes(32).toString('base64url') : undefined;
    const expiresAt = this.clock() + this.config.invitationSeconds * 1000;
    await c.query(`INSERT INTO h2_invitations (invitation_id,subject,tenant_id,token_hash,token_secret,expires_at,invited_email,copy_token_hash)
      VALUES (?,?,?,?,?,?,?,?)`, [operationId, subject, tenantId, digest(token), seal(token, this.config.encryptionKey, `invitation:${operationId}`), expiresAt, email, copyToken ? digest(copyToken) : null]);
    return { id: operationId, token: copyToken ?? token, expiresAt: new Date(expiresAt).toISOString() };
  }
  provision(key: string, raw: OnboardingInput, lifecycle?: SignupLifecycle): Promise<TenantOperation> {
    return this.onboard(key, raw, lifecycle);
  }
  async clone(key: string, sourceTenantId: string, raw: OnboardingInput): Promise<TenantOperation> {
    return this.onboard(key, raw, { via: 'tenant_template', sourceTenantId: identifier(sourceTenantId) });
  }
  private async onboard(key: string, raw: OnboardingInput, lifecycle?: SignupLifecycle | { via: 'tenant_template'; sourceTenantId: string }): Promise<TenantOperation> {
    const name = label(raw.name, 'name'), displayName = label(raw.displayName, 'displayName');
    const slug = parseWorkspaceSlug(raw.slug) ?? deriveWorkspaceSlug(displayName);
    const answers = parseHearAbout(raw, 'METADATA_INVALID');
    // Omitting unanswered fields preserves request hashes for retries across the upgrade.
    const input = { name, displayName, slug, ...(answers.hearAbout ? answers : {}),
      administrator: { email: normalizedEmail(raw.administrator.email), name: label(raw.administrator.name, 'administrator.name') } };
    const template = lifecycle?.via === 'tenant_template' ? lifecycle : undefined;
    const operationId = operatorOperationId(key), hash = checksum(template
      ? { action: 'clone', sourceTenantId: template.sourceTenantId, input } : { action: 'onboard', input });
    await this.database.transaction(async c => {
      // A validation/slug conflict creates nothing and leaves the form session retryable.
      // A committed tenant (including a later mail failure) retains the input checksum.
      await this.reserveIn(c, operationId, hash);
      // Member invitations and address linking lock existing tenants before
      // h2_control. A clone will also need the source tenant later in this transaction.
      if (template && this.database.dialect === 'postgres') {
        await c.query('SELECT tenant_id FROM h1_tenants WHERE tenant_id = ? FOR UPDATE', [template.sourceTenantId]);
      }
      await c.query('UPDATE h2_control SET id = id WHERE id = 1');
      const prior = (await c.query('SELECT * FROM h2_onboarding WHERE operation_id = ?', [operationId]))[0];
      if (prior) { if (prior.request_hash !== hash) throw new MetadataError('OPERATION_ID_REUSED'); return; }
      if (!this.mail.configured) throw new MetadataError('SMTP_NOT_CONFIGURED', 503);
      if (lifecycle?.via === 'self_serve_signup') await lifecycle.beforeCreate(c);
      const tenantId = randomUUID(), namespaceId = randomUUID(), userId = randomUUID();
      const inserted = await c.query(`INSERT INTO h1_tenants (tenant_id,state,version,display_name,slug,hear_about,hear_about_prompt)
        VALUES (?,'provisioning',1,?,?,?,?) ON CONFLICT (slug) DO NOTHING RETURNING tenant_id`,
      [tenantId, input.displayName, input.slug, answers.hearAbout, answers.hearAboutPrompt]);
      if (!inserted.length) throw new MetadataError('TENANT_SLUG_CONFLICT', 409);
      await c.query('INSERT INTO h1_namespaces VALUES (?,?,?)', [namespaceId, tenantId, input.name]);
      await c.query('INSERT INTO h1_revisions VALUES (?,?,1,1,1)', [tenantId, namespaceId]);
      await insertResource(c, { tenantId, namespaceId }, { kind: 'user', id: userId }, { name: input.administrator.name, role: 'administrator' });
      await c.query("INSERT INTO h1_operations VALUES (?,?,?,'provision',?,'pending','created')", [operationId, tenantId, namespaceId, hash]);
      const invitation = await this.invite(c, operationId, tenantId, namespaceId, userId, input.administrator.email);
      await c.query('INSERT INTO h2_onboarding VALUES (?,?,?,?)', [operationId, hash, tenantId, invitation.id]);
      if (lifecycle?.via === 'self_serve_signup') await lifecycle.onCreated(c, tenantId);
      if (template) {
        // Commit definitions, invitation and retry receipt together. A delivery
        // retry above skips the source entirely, even if it has since changed.
        await cloneTenantDefinitions(c, template.sourceTenantId, { tenantId, namespaceId, userId }, this.config.encryptionKey.toString('base64'));
        await this.usage?.storage(c, { tenantId, namespaceId }, 0);
      }
      await appendMetadataEvent(c, { tenantId, namespaceId }, 'tenant.provisioning');
      // The committed provisioning mutations are audited in the transaction that creates
      // them, so a later SMTP failure cannot leave them unaudited. Invitation tokens are
      // sealed in h2_invitations and mailed; only the recipient identity lands here.
      await appendOperatorAudit(c, { action: 'tenant.provisioned', tenantId, subject: input.administrator.email, detail: { operationId, name: input.name, slug: input.slug, ...(template ?? (lifecycle ? { via: lifecycle.via } : {})) } });
      await appendOperatorAudit(c, { action: 'membership.invited', tenantId, subject: input.administrator.email, detail: { operationId, userId, role: 'administrator', ...(lifecycle ? { via: lifecycle.via } : {}) } });
    });
    // Only coalesce after checking the persisted request hash. A concurrent
    // retry on this server must not start a second invitation delivery.
    const pending = this.completing.get(operationId);
    if (pending) return pending;
    const completion = this.completeProvision(operationId, input).finally(() => this.completing.delete(operationId));
    this.completing.set(operationId, completion);
    return completion;
  }
  private async deliver(invitationId: string, tenantMail = false): Promise<void> {
    const row = (await this.database.transaction(c => c.query(`SELECT v.*, COALESCE(v.invited_email, i.email) AS email, t.state, t.display_name FROM h2_invitations v
      JOIN h2_identities i ON i.subject = v.subject JOIN h1_tenants t ON t.tenant_id = v.tenant_id WHERE invitation_id = ?`, [invitationId])))[0];
    if (!row) missing();
    if (!['provisioning', 'active'].includes(String(row.state))) throw new MetadataError('TENANT_UNAVAILABLE', 403);
    if (Number(row.delivered) || Number(row.accepted)) return;
    if (!this.mail.configured) throw new MetadataError('SMTP_NOT_CONFIGURED', 503);
    if (Number(row.expires_at) <= this.clock()) throw new MetadataError('INVITATION_EXPIRED', 409);
    const token = unseal(String(row.token_secret), this.config.encryptionKey, `invitation:${invitationId}`);
    // Delivery belongs to the identity flow, never to operator metadata responses.
    await this.mail.send({ ...invitationMessage(this.config.origin, String(row.tenant_id), row.display_name, String(row.email), token),
      dedupeKey: invitationId, ...(tenantMail ? { tenantId: String(row.tenant_id) } : {}) });
    await this.database.transaction(c => c.query('UPDATE h2_invitations SET delivered = 1 WHERE invitation_id = ?', [invitationId]));
  }
  private async completeProvision(operationId: string, input: Pick<OnboardingInput, 'administrator'>): Promise<TenantOperation> {
    const op = await this.operator.inspect(operationId);
    if (op.status === 'complete') return op;
    await this.deliver(operationId);
    const activated = await this.database.transaction(async c => {
      const tenants = await c.query("UPDATE h1_tenants SET version = version WHERE tenant_id = ? AND state IN ('provisioning','active') RETURNING state", [op.tenantId]);
      if (!tenants.length) throw new MetadataError('TENANT_UNAVAILABLE', 403);
      if ((await c.query('SELECT status FROM h1_operations WHERE operation_id = ?', [operationId]))[0]!.status === 'complete') return;
      const rows = await c.query(`SELECT m.subject, u.body FROM h2_memberships m JOIN h2_invitations i ON i.subject = m.subject AND i.tenant_id = m.tenant_id
        JOIN h1_resources u ON u.tenant_id = m.tenant_id AND u.namespace_id = m.namespace_id AND u.resource_id = m.user_id AND u.kind = 'user'
        WHERE m.tenant_id = ? AND m.namespace_id = ? AND m.status = 'invited' AND i.delivered = 1 AND i.expires_at > ?`, [op.tenantId, op.namespaceId, this.clock()]);
      if (!rows.some(row => (JSON.parse(String(row.body)) as { role?: string }).role === 'administrator')) throw new MetadataError('AUTH_MAPPING_REQUIRED', 503);
      await c.query("UPDATE h1_tenants SET state = 'active', version = version + 1 WHERE tenant_id = ? AND state = 'provisioning'", [op.tenantId]);
      await c.query("UPDATE h1_operations SET status = 'complete', step = 'active' WHERE operation_id = ?", [operationId]);
      await appendMetadataEvent(c, op, 'tenant.active');
      // Activation is recorded separately from provisioning; the complete-status checks
      // above make it operation-deduplicated, so a retried provision activates (and audits)
      // exactly once. The invitation token is sealed in h2_invitations and mailed; only the
      // recipient identity lands here.
      await appendOperatorAudit(c, { action: 'tenant.activated', tenantId: op.tenantId, subject: input.administrator.email, detail: { operationId } });
      return true;
    });
    if (activated) { this.analytics.track(op, { name: 'tenant_provisioned' }); this.analytics.track(op, { name: 'user_invited' }); }
    return this.operator.inspect(operationId);
  }
  async inviteMember(key: string, tenantId: string, raw: InvitationInput): Promise<{ operationId: string; tenantId: string }> {
    await this.createMemberInvitation(key, tenantId, raw);
    return { operationId: operatorOperationId(key), tenantId };
  }
  /** Tenant creation discloses the fresh token once; lists and operator responses never do. */
  async inviteTenantMember(context: TenantContext, raw: InvitationInput): Promise<{ invitation: PendingInvitation; token: string }> {
    const created = await this.createMemberInvitation(randomUUID(), context.tenantId, raw, context);
    if (!created) throw new MetadataError('OPERATION_ID_REUSED');
    return { invitation: created.invitation, token: created.token };
  }
  private async createMemberInvitation(key: string, tenantId: string, raw: InvitationInput, context?: TenantContext) {
    identifier(tenantId);
    if (!isRole(raw.role)) throw new MetadataError('METADATA_INVALID', 400);
    const input = { email: normalizedEmail(raw.email), name: label(raw.name), role: raw.role }, operationId = operatorOperationId(key);
    const hash = checksum({ action: 'invite', tenantId, input });
    const delivery = context ? this.invitationDispatch : undefined;
    if (!(delivery?.configured ?? this.mail.configured)) throw new MetadataError('SMTP_NOT_CONFIGURED', 503);
    const work = async (c: SqlConnection) => {
      // A refused address must leave neither a placeholder nor a reservation.
      await this.reserveIn(c, operationId, hash);
      const rows = await c.query("UPDATE h1_tenants SET version = version WHERE tenant_id = ? AND state = 'active' RETURNING tenant_id", [tenantId]);
      if (!rows.length) throw new MetadataError('TENANT_UNAVAILABLE', 403);
      if (context) await this.tenantAdmin(c, context);
      // As in onboarding, serialize address allocation with placeholder conversion.
      await c.query('UPDATE h2_control SET id = id WHERE id = 1');
      const identity = await resolveIdentityByEmail(c, input.email).catch((error: unknown) => {
        // No sign-in guidance or authentication state on an admin surface.
        if (context && error instanceof MetadataError && error.code === 'AUTHENTICATION_FAILED') {
          throw new MetadataError('METADATA_INVALID', 400);
        }
        throw error;
      });
      const existing = identity && (await c.query('SELECT status FROM h2_memberships WHERE tenant_id = ? AND subject = ?',
        [tenantId, String(identity.subject)]))[0];
      // Even an operator retry must not deliver a pending invitation after removal.
      if (existing?.status === 'removed') throw new MetadataError('MEMBERSHIP_REMOVED', 409);
      const prior = (await c.query('SELECT * FROM h2_onboarding WHERE operation_id = ?', [operationId]))[0];
      if (prior) { if (prior.request_hash !== hash) throw new MetadataError('OPERATION_ID_REUSED'); return; }
      if (existing) throw new MetadataError('MEMBERSHIP_EXISTS', 409);
      const namespaceId = String((await c.query('SELECT namespace_id FROM h1_namespaces WHERE tenant_id = ?', [tenantId]))[0]!.namespace_id), userId = randomUUID();
      await insertResource(c, { tenantId, namespaceId }, { kind: 'user', id: userId }, { name: input.name, role: input.role });
      const invitation = await this.invite(c, operationId, tenantId, namespaceId, userId, input.email, !!context);
      await c.query('INSERT INTO h2_onboarding VALUES (?,?,?,?)', [operationId, hash, tenantId, operationId]);
      // Pending membership grants no admission and changes no active user's permissions.
      // Preserve tenant sessions for this workflow; operator invalidation stays unchanged.
      if (!context) await c.query('UPDATE h1_revisions SET "authorization" = "authorization" + 1 WHERE tenant_id = ?', [tenantId]);
      await appendMetadataEvent(c, { tenantId, namespaceId }, 'membership.invited');
      // The invitation token is sealed in h2_invitations and mailed; only the recipient identity lands here.
      await appendOperatorAudit(c, { ...(context ? { actor: context.userId } : {}), action: 'membership.invited', tenantId, subject: input.email, detail: { operationId, userId, role: input.role } });
      return { tenantId, namespaceId, invitation: { id: invitation.id, namespaceId, ...input, expiresAt: invitation.expiresAt }, token: invitation.token };
    };
    const invited = delivery && context ? await delivery.create(context, operationId, hash, work) : await this.database.transaction(work);
    if (invited) this.analytics.track(invited, { name: 'user_invited' });
    if (!delivery) await this.deliver(operationId, true);
    return invited;
  }
  /** Recheck admission under the same tenant lock used by acceptance/removal. */
  private async tenantAdmin(c: SqlConnection, context: TenantContext): Promise<void> {
    const tenant = await c.query("UPDATE h1_tenants SET version = version WHERE tenant_id = ? AND state = 'active' RETURNING tenant_id", [context.tenantId]);
    if (!tenant.length) throw new MetadataError('TENANT_UNAVAILABLE', 403);
    const row = (await c.query(`SELECT u.body, r."authorization" FROM h2_memberships m
      JOIN h1_resources u ON u.tenant_id = m.tenant_id AND u.namespace_id = m.namespace_id AND u.resource_id = m.user_id AND u.kind = 'user' AND u.owner_id = ''
      JOIN h1_revisions r ON r.tenant_id = m.tenant_id AND r.namespace_id = m.namespace_id
      WHERE m.tenant_id = ? AND m.namespace_id = ? AND m.user_id = ? AND m.status = 'active' AND m.reset_pending = 0`, [context.tenantId, context.namespaceId, context.userId]))[0];
    if (!row || !hasCapability((JSON.parse(String(row.body)) as { role: Role }).role, 'admin')) throw new MetadataError('SECURITY_ADMIN_REQUIRED', 403);
    if (Number(row.authorization) !== context.authorizationRevision) throw new MetadataError('AUTHORIZATION_REVISED', 403);
  }
  /** Membership data stays on the privileged pool, separate from tenant resources. */
  async listTenantActivity(context: TenantContext): Promise<Map<string, string>> {
    return this.database.transaction(async c => {
      await this.tenantAdmin(c, context);
      const rows = await c.query(`SELECT user_id, last_activity_at FROM h2_memberships
        WHERE tenant_id = ? AND namespace_id = ? AND last_activity_at IS NOT NULL`, [context.tenantId, context.namespaceId]);
      return new Map(rows.map(row => [String(row.user_id), new Date(Number(row.last_activity_at)).toISOString()]));
    });
  }
  async listRemovedMembers(context: TenantContext): Promise<RemovedMember[]> {
    return this.database.transaction(async c => {
      await this.tenantAdmin(c, context);
      const scope = [context.tenantId, context.namespaceId];
      const rows = await c.query(`SELECT m.user_id, u.body FROM h2_memberships m
        LEFT JOIN h1_resources u ON u.tenant_id = m.tenant_id AND u.namespace_id = m.namespace_id
          AND u.kind = 'user' AND u.owner_id = '' AND u.resource_id = m.user_id
        WHERE m.tenant_id = ? AND m.namespace_id = ? AND m.status = 'removed' ORDER BY m.user_id`, scope);
      if (!rows.length) return [];
      const members = new Map<string, RemovedMember>();
      for (const row of rows) {
        if (!row.body) missing();
        const userId = String(row.user_id), user = JSON.parse(String(row.body)) as { name: string; role: Role };
        members.set(userId, { userId, namespaceId: context.namespaceId, name: user.name, role: user.role,
          ownedAssetCount: 0, grantCount: 0, groupCount: 0 });
      }
      const owners = await c.query(`SELECT owner_id, COUNT(*) AS owned FROM h1_resources
        WHERE tenant_id = ? AND namespace_id = ? AND owner_id <> '' GROUP BY owner_id`, scope);
      for (const row of owners) {
        const member = members.get(String(row.owner_id));
        if (member) member.ownedAssetCount = Number(row.owned);
      }
      // User links also include authors and policy principals. Count only
      // explicit grants and group memberships, once per resource.
      const resources = await c.query(`SELECT kind, body FROM h1_resources WHERE tenant_id = ? AND namespace_id = ?
        AND kind IN ('folder','analysis','dashboard','group')`, scope);
      for (const row of resources) {
        const body = JSON.parse(String(row.body)) as { grants?: AssetGrant[]; userIds?: string[] };
        const group = row.kind === 'group';
        const ids = group ? body.userIds : body.grants?.filter(g => g.principal.type === 'user').map(g => g.principal.id);
        for (const id of new Set(ids)) {
          const member = members.get(id);
          if (member) member[group ? 'groupCount' : 'grantCount']++;
        }
      }
      return [...members.values()];
    });
  }
  async listTenantInvitations(context: TenantContext): Promise<PendingInvitation[]> {
    return this.database.transaction(async c => {
      await this.tenantAdmin(c, context);
      const rows = await c.query(`SELECT v.invitation_id, v.expires_at, COALESCE(v.invited_email, i.email) AS email, u.body FROM h2_invitations v
        JOIN h2_identities i ON i.subject = v.subject
        JOIN h2_memberships m ON m.subject = v.subject AND m.tenant_id = v.tenant_id
        JOIN h1_resources u ON u.tenant_id = m.tenant_id AND u.namespace_id = m.namespace_id AND u.resource_id = m.user_id AND u.kind = 'user' AND u.owner_id = ''
        WHERE v.tenant_id = ? AND m.namespace_id = ? AND m.status = 'invited' AND v.accepted = 0 AND v.expires_at > ?
        ORDER BY v.expires_at, v.invitation_id`, [context.tenantId, context.namespaceId, this.clock()]);
      return rows.map(row => {
        const user = JSON.parse(String(row.body)) as { name: string; role: Role };
        return { id: String(row.invitation_id), namespaceId: context.namespaceId, email: String(row.email), name: user.name, role: user.role, expiresAt: new Date(Number(row.expires_at)).toISOString() };
      });
    });
  }
  async revokeTenantInvitation(context: TenantContext, invitationId: string): Promise<void> {
    identifier(invitationId);
    await this.database.transaction(async c => {
      await this.tenantAdmin(c, context);
      // Keep the operation's FK history, but expire the token and erase its sealed copy.
      const rows = await c.query(`UPDATE h2_invitations SET expires_at = 0, token_secret = ''
        WHERE tenant_id = ? AND invitation_id = ? AND accepted = 0 AND expires_at > ? RETURNING subject`, [context.tenantId, invitationId, this.clock()]);
      if (!rows.length) missing();
      await appendMetadataEvent(c, context, 'membership.invitation-revoked');
      await appendOperatorAudit(c, { actor: context.userId, action: 'membership.invitation-revoked', tenantId: context.tenantId, subject: String(rows[0]!.subject), detail: { invitationId } });
    });
  }
  async reinstateMember(context: TenantContext, userId: string): Promise<void> {
    identifier(userId);
    await this.database.transaction(async c => {
      await this.tenantAdmin(c, context);
      const member = [context.tenantId, context.namespaceId, userId];
      // For older removals only, acceptance proves activation for this exact
      // membership. The same identity may be active in another workspace.
      const changed = await c.query(`UPDATE h2_memberships SET status = 'active', status_before_removal = NULL, version = version + 1
        WHERE tenant_id = ? AND namespace_id = ? AND user_id = ? AND status = 'removed'
          AND (status_before_removal = 'active' OR (status_before_removal IS NULL AND EXISTS (
            SELECT 1 FROM h2_invitations i WHERE i.subject = h2_memberships.subject
              AND i.tenant_id = h2_memberships.tenant_id AND i.accepted = 1
          ))) RETURNING user_id`, member);
      if (!changed.length) {
        const [row] = await c.query('SELECT status FROM h2_memberships WHERE tenant_id = ? AND namespace_id = ? AND user_id = ?', member);
        if (!row) missing();
        if (row.status === 'removed') throw new MetadataError('MEMBERSHIP_NOT_PREVIOUSLY_ACTIVE', 409);
        throw new MetadataError('MEMBERSHIP_NOT_REMOVED', 409);
      }
      await this.recordMemberChange(c, context, 'membership.reinstated', userId);
    });
  }
  async transferMemberAssets(context: TenantContext, fromUserId: string, toUserId: string): Promise<{ moved: number }> {
    identifier(fromUserId); identifier(toUserId);
    return this.database.transaction(async c => {
      await this.tenantAdmin(c, context);
      if (fromUserId === toUserId) throw new MetadataError('METADATA_INVALID', 400);
      const members = await c.query(`SELECT user_id, status FROM h2_memberships
        WHERE tenant_id = ? AND namespace_id = ? AND user_id IN (?,?)`, [context.tenantId, context.namespaceId, fromUserId, toUserId]);
      const source = members.find(m => m.user_id === fromUserId), target = members.find(m => m.user_id === toUserId);
      if (!source || source.status !== 'removed' && source.status !== 'active' || !target) missing();
      if (target.status !== 'active') throw new MetadataError('TRANSFER_TARGET_NOT_ACTIVE', 409);
      const moved = await moveOwnedResources(c, context, fromUserId, toUserId, this.config.encryptionKey.toString('base64'));
      await this.recordMemberChange(c, context, 'membership.assets-transferred', fromUserId, { fromUserId, toUserId, moved });
      return { moved };
    });
  }
  private async recordMemberChange(c: SqlConnection, context: TenantContext, action: string, subject: string, detail?: unknown): Promise<void> {
    await c.query('UPDATE h1_revisions SET "authorization" = "authorization" + 1 WHERE tenant_id = ? AND namespace_id = ?', [context.tenantId, context.namespaceId]);
    await appendMetadataEvent(c, context, action);
    await appendOperatorAudit(c, { actor: context.userId, action, tenantId: context.tenantId, subject, detail });
  }
  /** Removal is an admission tombstone, preserving referenced owners/assets until their lifecycle handles them. */
  async removeMember(tenantId: string, userId: string, raw?: JobDisposition): Promise<void> {
    identifier(tenantId); identifier(userId);
    const choice = disposition(raw);
    if (choice?.action === 'transfer') {
      // Completed removal is idempotent even with the original transfer request.
      const removed = await this.database.transaction(c => c.query("SELECT user_id FROM h2_memberships WHERE tenant_id = ? AND user_id = ? AND status = 'removed'", [tenantId, userId]));
      if (removed.length) return;
      if (!this.jobs) throw new MetadataError('JOB_TRANSFER_UNAVAILABLE', 503);
      await this.jobs.validateTransfer(tenantId, userId, choice);
    }
    await this.database.transaction(async c => {
      const tenant = await c.query("UPDATE h1_tenants SET version = version WHERE tenant_id = ? AND state = 'active' RETURNING tenant_id", [tenantId]);
      if (!tenant.length) throw new MetadataError('TENANT_UNAVAILABLE', 403);
      const namespace = (await c.query('SELECT namespace_id FROM h1_namespaces WHERE tenant_id = ?', [tenantId]))[0]!;
      await applyDisposition(c, { tenantId, namespaceId: String(namespace.namespace_id) }, userId, choice, new Date(this.clock()).toISOString());
      const rows = await c.query(`UPDATE h2_memberships SET status_before_removal = status, status = 'removed', version = version + 1
        WHERE tenant_id = ? AND user_id = ? AND status <> 'removed' RETURNING namespace_id`, [tenantId, userId]);
      if (!rows.length) {
        if (!(await c.query("SELECT user_id FROM h2_memberships WHERE tenant_id = ? AND user_id = ? AND status = 'removed'", [tenantId, userId])).length) missing();
        return;
      }
      await c.query('UPDATE h1_revisions SET "authorization" = "authorization" + 1 WHERE tenant_id = ?', [tenantId]);
      await c.query('UPDATE h2_refresh_tokens SET revoked = 1 WHERE session_id IN (SELECT session_id FROM h2_sessions WHERE tenant_id = ? AND user_id = ?)', [tenantId, userId]);
      await appendMetadataEvent(c, { tenantId, namespaceId: String(rows[0]!.namespace_id) }, 'membership.removed');
      await appendOperatorAudit(c, { action: 'membership.removed', tenantId, subject: userId, detail: { jobs: choice?.action ?? 'none' } });
    });
  }
}
