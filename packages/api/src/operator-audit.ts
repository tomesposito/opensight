import { createHash, randomUUID } from 'node:crypto';
import { hasCapability } from '@opensight/query-engine';
import { MetadataError, type Database, type SqlConnection, type SqlRow } from './metadata-db.js';

/** The deployment has one operator identity; every operator-plane mutation is attributed to it. */
export const OPERATOR_ACTOR = 'deployment-operator';

/** Marker replacing any secret-bearing value before it reaches the audit log. */
export const AUDIT_REDACTED = '[redacted]';

/**
 * Version of the audit schema managed by this code. Bumped only with an explicit
 * additive upgrade path in initializeAudit; the marker mismatch then fails closed.
 */
export const AUDIT_SCHEMA_VERSION = 1;

/** Canonical DDL the checksum contract covers. Column names are fixed constants, never caller input. */
const AUDIT_SCHEMA_STATEMENTS = [
  'CREATE TABLE h8_audit (event_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, action TEXT NOT NULL)',
  `ALTER TABLE h8_audit ADD COLUMN actor TEXT NOT NULL DEFAULT '${OPERATOR_ACTOR}'`,
  'ALTER TABLE h8_audit ADD COLUMN tenant_id TEXT',
  'ALTER TABLE h8_audit ADD COLUMN subject TEXT',
  'ALTER TABLE h8_audit ADD COLUMN detail TEXT',
];
export const auditSchemaChecksum = createHash('sha256').update(AUDIT_SCHEMA_STATEMENTS.join('\n')).digest('hex');

/**
 * Composite index for the workspace history read path (#388): tenant filter
 * plus cursor order (created_at, event_id). Deliberately NOT part of
 * AUDIT_SCHEMA_STATEMENTS — see initializeAudit.
 */
const AUDIT_TENANT_INDEX_DDL = 'CREATE INDEX IF NOT EXISTS h8_audit_tenant_history ON h8_audit (tenant_id, created_at, event_id)';

/** EmbedSessions.withExpiryAudit checks for an earlier expiry by tenant, action and session ID (#572). */
const AUDIT_TENANT_ACTION_SUBJECT_INDEX_DDL = 'CREATE INDEX IF NOT EXISTS h8_audit_tenant_action_subject ON h8_audit (tenant_id, action, subject)';

/** Detail keys whose values must never appear in the audit log, matched case-insensitively. */
const SECRET_DETAIL_KEY = /token|secret|password|fingerprint|credential|totp|seal|signingkey|privatekey|authorization/i;

export interface OperatorAuditInput {
  actor?: string;
  action: string;
  tenantId?: string;
  subject?: string;
  detail?: unknown;
}
export interface OperatorAuditEntry {
  eventId: string;
  createdAt: string;
  actor: string;
  action: string;
  tenantId: string | null;
  subject: string | null;
  detail: unknown;
}

/**
 * Recursively replace secret-bearing detail fields with a marker. Safe on
 * circular structures and never throws; conservative by design — an over-wide
 * key match only costs a detail field, never a secret.
 */
export function redactAuditDetail(value: unknown, seen = new Set<unknown>()): unknown {
  if (Array.isArray(value)) return value.map(item => redactAuditDetail(item, seen));
  if (value !== null && typeof value === 'object') {
    if (seen.has(value)) return AUDIT_REDACTED;
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = SECRET_DETAIL_KEY.test(key) ? AUDIT_REDACTED : redactAuditDetail(item, seen);
    return out;
  }
  return value;
}

function text(value: unknown, field: string, max: number): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !value || value.length > max) throw new MetadataError('METADATA_INVALID', 400);
  return value;
}

async function addColumn(c: SqlConnection, column: string, definition: string): Promise<void> {
  // Column names are fixed constants, never caller input. The savepoint keeps a
  // duplicate-column failure from aborting the caller's transaction on Postgres.
  await c.query('SAVEPOINT opensight_audit_migrate');
  try {
    await c.query(`ALTER TABLE h8_audit ADD COLUMN ${column} ${definition}`);
    await c.query('RELEASE SAVEPOINT opensight_audit_migrate');
  } catch (error) {
    await c.query('ROLLBACK TO SAVEPOINT opensight_audit_migrate');
    await c.query('RELEASE SAVEPOINT opensight_audit_migrate');
    const code = error !== null && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    const message = error instanceof Error ? error.message : '';
    if (code === '42701' || /duplicate column/i.test(message)) return; // already migrated
    throw error;
  }
}

/**
 * OWNER MIGRATION PATH ONLY. Applies the audit schema idempotently and records
 * the version/checksum marker in h8_audit_schema. Must run inside the caller's
 * serialized owner migration transaction (advisory lock held by
 * migrateRuntime/migrateServerless) — it is the only place audit DDL happens.
 * Runtime append/read paths never call this; they do no DDL.
 *
 * Additive migration over the H8 audit table. Legacy rows keep their original
 * action and timestamp and are attributed to the single deployment operator
 * identity, which is the only actor that could have written them.
 */
export async function initializeAudit(c: SqlConnection): Promise<void> {
  await c.query('CREATE TABLE IF NOT EXISTS h8_audit_schema (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, checksum TEXT NOT NULL)');
  const marker = (await c.query('SELECT version, checksum FROM h8_audit_schema WHERE id = 1'))[0];
  if (marker) {
    if (Number(marker.version) !== AUDIT_SCHEMA_VERSION || String(marker.checksum) !== auditSchemaChecksum)
      throw new MetadataError('AUDIT_SCHEMA_MISMATCH', 503);
    // The #388 and #572 indexes are physical tuning outside the version /
    // checksum contract. Snapshots and markers carry rows only, and a checksum
    // change would invalidate every deployed v1 marker. The owner migration
    // adds missing indexes to existing deployments idempotently.
    await c.query(AUDIT_TENANT_INDEX_DDL);
    await c.query(AUDIT_TENANT_ACTION_SUBJECT_INDEX_DDL);
    return;
  }
  await c.query('CREATE TABLE IF NOT EXISTS h8_audit (event_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, action TEXT NOT NULL)');
  await addColumn(c, 'actor', `TEXT NOT NULL DEFAULT '${OPERATOR_ACTOR}'`);
  await addColumn(c, 'tenant_id', 'TEXT');
  await addColumn(c, 'subject', 'TEXT');
  await addColumn(c, 'detail', 'TEXT');
  await c.query(AUDIT_TENANT_INDEX_DDL);
  await c.query(AUDIT_TENANT_ACTION_SUBJECT_INDEX_DDL);
  await c.query('INSERT INTO h8_audit_schema VALUES (1,?,?)', [AUDIT_SCHEMA_VERSION, auditSchemaChecksum]);
}

function schemaMissing(error: unknown): boolean {
  const code = error !== null && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  if (code === '42P01' || code === '42703') return true; // postgres: undefined_table / undefined_column
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /no such table|no such column|relation .* does not exist/i.test(message); // sqlite / text fallback
}

/**
 * Runs the audit DML with no DDL. A missing or legacy table surfaces as
 * AUDIT_SCHEMA_NOT_MIGRATED (fail-closed: the operator migration must run)
 * instead of attempting schema changes the runtime role is not privileged for.
 */
async function withoutDdl<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (error) {
    if (error instanceof MetadataError) throw error;
    if (schemaMissing(error)) throw new MetadataError('AUDIT_SCHEMA_NOT_MIGRATED', 503);
    throw error;
  }
}

/** Append within the mutation's own transaction: a rolled-back mutation leaves no entry. */
export async function appendOperatorAudit(c: SqlConnection, input: OperatorAuditInput, now = Date.now()): Promise<void> {
  const action = text(input.action, 'action', 128);
  if (action === null) throw new MetadataError('METADATA_INVALID', 400);
  // Hosted member identifiers use the metadata identifier bound (512).
  const actor = text(input.actor ?? OPERATOR_ACTOR, 'actor', 512) ?? OPERATOR_ACTOR;
  const detail = input.detail === undefined ? null : JSON.stringify(redactAuditDetail(input.detail));
  await withoutDdl(() => c.query('INSERT INTO h8_audit (event_id, created_at, actor, action, tenant_id, subject, detail) VALUES (?,?,?,?,?,?,?)',
    [randomUUID(), new Date(now).toISOString(), actor, action,
      text(input.tenantId, 'tenantId', 512), text(input.subject, 'subject', 512), detail]));
}

function stored(row: SqlRow): OperatorAuditEntry {
  let detail: unknown = null;
  if (row.detail !== null) { try { detail = JSON.parse(String(row.detail)); } catch { detail = AUDIT_REDACTED; } }
  return { eventId: String(row.event_id), createdAt: String(row.created_at), actor: String(row.actor), action: String(row.action),
    tenantId: row.tenant_id === null ? null : String(row.tenant_id), subject: row.subject === null ? null : String(row.subject), detail };
}

/** Verify the owner migration before serving requests; runtime never repairs audit DDL. */
export async function assertAuditReady(db: Database): Promise<void> {
  await db.transaction(c => withoutDdl(async () => {
    const marker = (await c.query('SELECT version, checksum FROM h8_audit_schema WHERE id = 1'))[0];
    if (!marker) throw new MetadataError('AUDIT_SCHEMA_NOT_MIGRATED', 503);
    if (Number(marker.version) !== AUDIT_SCHEMA_VERSION || marker.checksum !== auditSchemaChecksum)
      throw new MetadataError('AUDIT_SCHEMA_MISMATCH', 503);
    await c.query('SELECT event_id, created_at, actor, action, tenant_id, subject, detail FROM h8_audit WHERE 1 = 0');
  }));
}

/** Operator review read path: newest first, bounded. Operator authentication is the caller's job. */
export async function readOperatorAudit(db: Database, options: { limit?: number } = {}): Promise<OperatorAuditEntry[]> {
  const limit = options.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new MetadataError('METADATA_INVALID', 400);
  return db.transaction(async c => withoutDdl(async () => {
    const rows = await c.query('SELECT event_id, created_at, actor, action, tenant_id, subject, detail FROM h8_audit ORDER BY created_at DESC LIMIT ?', [limit]);
    return rows.map(stored);
  }));
}

/**
 * Actions whose operator projection carries administrator-only invitation data.
 * Onboarding writes the administrator's invitation address as the subject of the
 * provisioning and activation events too (same operation), and legacy rows used
 * `tenant.onboarded`, so all of them are projected member-safely.
 */
const INVITATION_ACTIONS = new Set(['membership.invited', 'membership.invitation-revoked',
  'tenant.provisioned', 'tenant.activated', 'tenant.onboarded']);

/**
 * Member-safe projection of an invitation event (#382): the lifecycle event and
 * its actor stay visible, but the recipient address in `subject` and the assigned
 * role in `detail` belong to the administrator-only invitation workflow and are
 * redacted for anyone without the tenant's admin capability.
 */
function memberSafe(entry: OperatorAuditEntry): OperatorAuditEntry {
  if (!INVITATION_ACTIONS.has(entry.action)) return entry;
  const detail = entry.detail !== null && typeof entry.detail === 'object' && !Array.isArray(entry.detail)
    && 'role' in entry.detail ? { ...entry.detail, role: AUDIT_REDACTED } : entry.detail;
  return { ...entry, subject: entry.subject === null ? null : AUDIT_REDACTED, detail };
}

/** Tenant identity is supplied by authentication, never decoded from a cursor or request. */
export async function readWorkspaceAudit(db: Database, tenantId: string, options: { limit?: number; cursor?: string; viewer?: { namespaceId: string; userId: string; delegated?: boolean } } = {}): Promise<{
  items: OperatorAuditEntry[]; nextCursor: string | null;
}> {
  if (text(tenantId, 'tenantId', 512) === null) throw new MetadataError('METADATA_INVALID', 400);
  const limit = options.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new MetadataError('INVALID_PAGINATION', 400);
  let before: { createdAt: string; eventId: string } | undefined;
  if (options.cursor !== undefined) {
    try {
      if (!/^[A-Za-z0-9_-]{1,512}$/.test(options.cursor)) throw new Error();
      const value: unknown = JSON.parse(Buffer.from(options.cursor, 'base64url').toString('utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'createdAt,eventId') throw new Error();
      const { createdAt, eventId } = value as Record<string, unknown>;
      if (typeof createdAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(createdAt)
        || !Number.isFinite(Date.parse(createdAt)) || typeof eventId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(eventId)) throw new Error();
      before = { createdAt, eventId };
    } catch { throw new MetadataError('INVALID_PAGINATION', 400); }
  }
  return db.transaction(c => withoutDdl(async () => {
    // Only a directly authenticated, actively admitted tenant administrator
    // can see invitation addresses and roles.
    let administrator = false;
    const viewer = options.viewer;
    if (viewer && !viewer.delegated && typeof viewer.namespaceId === 'string' && viewer.namespaceId.length <= 512
      && typeof viewer.userId === 'string' && viewer.userId.length <= 512) {
      const rows = await c.query(`SELECT u.body FROM h1_resources u
        JOIN h2_memberships m ON m.tenant_id = u.tenant_id AND m.namespace_id = u.namespace_id AND m.user_id = u.resource_id AND m.status = 'active' AND m.reset_pending = 0
        WHERE u.tenant_id = ? AND u.namespace_id = ? AND u.kind = 'user' AND u.owner_id = '' AND u.resource_id = ?`,
      [tenantId, viewer.namespaceId, viewer.userId]);
      if (rows[0]) {
        try { administrator = hasCapability((JSON.parse(String(rows[0].body)) as { role?: unknown }).role, 'admin'); }
        catch { administrator = false; }
      }
    }
    const rows = await c.query(`SELECT event_id, created_at, actor, action, tenant_id, subject, detail FROM h8_audit
      WHERE tenant_id = ?${before ? ' AND (created_at < ? OR (created_at = ? AND event_id < ?))' : ''}
      ORDER BY created_at DESC, event_id DESC LIMIT ?`,
    [tenantId, ...(before ? [before.createdAt, before.createdAt, before.eventId] : []), limit + 1]);
    const items = rows.slice(0, limit).map(row => {
      const entry = stored(row);
      // A revocation's subject is the deployment identity, even for legacy
      // events. The local invitation ID in detail identifies the action.
      if (entry.action === 'membership.invitation-revoked') return memberSafe(entry);
      // Even workspace administrators see only the local transfer. Its
      // cause belongs exclusively to the operator's view of this event.
      if (entry.action === 'identity.merge-assets-transferred') return { ...entry, action: 'membership.assets-transferred' };
      return administrator ? entry : memberSafe(entry);
    }), last = items.at(-1);
    return { items, nextCursor: rows.length > limit && last
      ? Buffer.from(JSON.stringify({ createdAt: last.createdAt, eventId: last.eventId })).toString('base64url') : null };
  }));
}
