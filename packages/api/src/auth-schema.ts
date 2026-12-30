import { initializeMcp } from './mcp/schema.js';
import { MetadataError, type Database, type SqlConnection, type SqlRow } from './metadata-db.js';
import { initializeJobs } from './job-schema.js';

/** A pending reset leaves the survivor's existing sessions intact. The hold
 * is separate from tenant-managed status so removal and reinstatement cannot
 * undo it, and completing a reset never activates an invitation or removal. */
export async function checkResetColumns(c: SqlConnection): Promise<void> {
  await c.query('SELECT reset_id FROM h2_identities WHERE 1 = 0');
  await c.query('SELECT reset_pending FROM h2_memberships WHERE 1 = 0');
}

/** Both fields are absent in pre-upgrade snapshots. Losing just one could
 * release access early or leave a membership permanently inaccessible. */
export function validResetSnapshot(identities: SqlRow[], members: SqlRow[]): boolean {
  const current = identities.some(i => Object.hasOwn(i, 'reset_id')) || members.some(m => Object.hasOwn(m, 'reset_pending'));
  if (!current) return true;
  const resetting = new Set(identities.filter(i => i.reset_id).map(i => i.subject));
  return identities.every(i => i.reset_id === null || typeof i.reset_id === 'string' && i.reset_id.length > 0)
    && members.every(m => m.reset_pending === 0 || m.reset_pending === 1 && resetting.has(m.subject));
}

/** Operator/membership database only. Never grant tenant SQL roles access to h2_* tables. */
export async function initializeAuth(database: Database, dialect: 'sqlite' | 'postgres' = database.dialect ?? 'sqlite'): Promise<void> {
  if (database.durable !== true) throw new MetadataError('DURABLE_MEMBERSHIP_STORE_REQUIRED', 503);
  await database.transaction(async c => {
    for (const sql of [
      `CREATE TABLE IF NOT EXISTS h2_control (id INTEGER PRIMARY KEY CHECK (id = 1))`,
      `INSERT INTO h2_control VALUES (1) ON CONFLICT (id) DO NOTHING`,
      `CREATE TABLE IF NOT EXISTS h2_identities (
        subject TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT, totp_secret TEXT,
        status TEXT NOT NULL CHECK (status IN ('invited','enrolling','active')), last_step BIGINT NOT NULL DEFAULT -1, reset_id TEXT)`,
      `CREATE INDEX IF NOT EXISTS h2_identity_email_lookup ON h2_identities(lower(email))`,
      `CREATE TABLE IF NOT EXISTS h2_identity_aliases (
        alias_email TEXT PRIMARY KEY, subject TEXT NOT NULL REFERENCES h2_identities(subject))`,
      // Retired credentials are destroyed in the same transaction. Keep history independent of their rows.
      `CREATE TABLE IF NOT EXISTS h2_identity_merges (
        merge_id TEXT PRIMARY KEY, surviving_subject TEXT NOT NULL, retired_subject TEXT NOT NULL,
        actor TEXT NOT NULL, reason TEXT, created_at BIGINT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS h2_identity_merges_survivor ON h2_identity_merges(surviving_subject, created_at)`,
      `CREATE TABLE IF NOT EXISTS h2_memberships (
        subject TEXT NOT NULL REFERENCES h2_identities(subject), tenant_id TEXT NOT NULL, namespace_id TEXT NOT NULL, user_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('invited','active','removed')), version INTEGER NOT NULL DEFAULT 1,
        last_activity_at BIGINT, status_before_removal TEXT CHECK (status_before_removal IN ('active','invited')),
        reset_pending INTEGER NOT NULL DEFAULT 0 CHECK (reset_pending IN (0,1)),
        PRIMARY KEY (subject, tenant_id), UNIQUE (tenant_id, namespace_id, user_id),
        FOREIGN KEY (tenant_id, namespace_id) REFERENCES h1_namespaces(tenant_id, namespace_id))`,
      `CREATE TABLE IF NOT EXISTS h2_invitations (
        invitation_id TEXT PRIMARY KEY, subject TEXT NOT NULL, tenant_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
        token_secret TEXT NOT NULL, expires_at BIGINT NOT NULL, accepted INTEGER NOT NULL DEFAULT 0, delivered INTEGER NOT NULL DEFAULT 0,
        invited_email TEXT, copy_token_hash TEXT, FOREIGN KEY (subject, tenant_id) REFERENCES h2_memberships(subject, tenant_id))`,
      `CREATE TABLE IF NOT EXISTS h2_keys (key_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, active INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS h2_sessions (
        session_id TEXT PRIMARY KEY, subject TEXT NOT NULL, tenant_id TEXT NOT NULL, namespace_id TEXT NOT NULL, user_id TEXT NOT NULL,
        issuer TEXT NOT NULL, audience TEXT NOT NULL, origin TEXT NOT NULL, expires_at BIGINT NOT NULL,
        key_id TEXT NOT NULL REFERENCES h2_keys(key_id), membership_version INTEGER NOT NULL,
        authorization_revision INTEGER NOT NULL, policy_revision INTEGER NOT NULL, configuration_revision INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0, FOREIGN KEY (subject, tenant_id) REFERENCES h2_memberships(subject, tenant_id))`,
      `CREATE TABLE IF NOT EXISTS h2_refresh_tokens (
        token_hash TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES h2_sessions(session_id) ON DELETE CASCADE,
        tenant_id TEXT NOT NULL, expires_at BIGINT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, family_id TEXT)`,
      `CREATE TABLE IF NOT EXISTS h2_attempts (bucket TEXT PRIMARY KEY, window_start BIGINT NOT NULL, attempts INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS h2_onboarding (operation_id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, tenant_id TEXT NOT NULL,
        invitation_id TEXT NOT NULL REFERENCES h2_invitations(invitation_id))`,
      `CREATE TABLE IF NOT EXISTS h2_login_selections (
        selection_id TEXT PRIMARY KEY, subject TEXT NOT NULL REFERENCES h2_identities(subject),
        expires_at BIGINT NOT NULL, consumed INTEGER NOT NULL DEFAULT 0,
        remember INTEGER NOT NULL DEFAULT 0)`,
      `CREATE TABLE IF NOT EXISTS h2_requests (operation_id TEXT PRIMARY KEY, request_hash TEXT NOT NULL)`
    ]) await c.query(sql);
    const identityColumns = await c.query(dialect === 'postgres'
      ? "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'h2_identities'"
      : 'PRAGMA table_info(h2_identities)');
    if (!identityColumns.some(row => row.name === 'reset_id')) {
      await c.query('ALTER TABLE h2_identities ADD COLUMN reset_id TEXT');
    }
    // No pre-upgrade activity was recorded. Leave existing memberships at NULL.
    const membershipColumns = await c.query(dialect === 'postgres'
      ? "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'h2_memberships'"
      : 'PRAGMA table_info(h2_memberships)');
    if (!membershipColumns.some(row => row.name === 'last_activity_at')) {
      await c.query('ALTER TABLE h2_memberships ADD COLUMN last_activity_at BIGINT');
    }
    // Older removals do not identify the prior state. Never assume it was active.
    if (!membershipColumns.some(row => row.name === 'status_before_removal')) {
      await c.query("ALTER TABLE h2_memberships ADD COLUMN status_before_removal TEXT CHECK (status_before_removal IN ('active','invited'))");
    }
    if (!membershipColumns.some(row => row.name === 'reset_pending')) {
      await c.query('ALTER TABLE h2_memberships ADD COLUMN reset_pending INTEGER NOT NULL DEFAULT 0 CHECK (reset_pending IN (0,1))');
    }
    // Before verified aliases, invitations always went to the primary address.
    const invitationColumns = await c.query(dialect === 'postgres'
      ? "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'h2_invitations'"
      : 'PRAGMA table_info(h2_invitations)');
    if (!invitationColumns.some(row => row.name === 'invited_email')) {
      await c.query('ALTER TABLE h2_invitations ADD COLUMN invited_email TEXT');
    }
    if (!invitationColumns.some(row => row.name === 'copy_token_hash')) {
      await c.query('ALTER TABLE h2_invitations ADD COLUMN copy_token_hash TEXT');
    }
    await c.query('CREATE UNIQUE INDEX IF NOT EXISTS h2_invitations_copy_token ON h2_invitations(copy_token_hash)');
    // Issue #371: refresh rows minted before session families existed carry
    // a NULL family_id until the one-time backfill below groups them; any
    // row that still reads NULL is treated as its own family
    // (COALESCE(family_id, session_id)), so a pre-upgrade cookie stays
    // revocable by the logout that presents it.
    // Issue #380: picker challenges minted before the lifetime ceiling was
    // stored carry no remember flag. The additive column defaults to 0, so a
    // pre-upgrade challenge can only ever issue the short (15-minute)
    // lifetime — completion can never lengthen what was chosen before MFA.
    const selectionColumns = await c.query(dialect === 'postgres'
      ? "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'h2_login_selections'"
      : 'PRAGMA table_info(h2_login_selections)');
    if (!selectionColumns.some(row => row.name === 'remember')) {
      await c.query('ALTER TABLE h2_login_selections ADD COLUMN remember INTEGER NOT NULL DEFAULT 0');
    }
    const refreshColumns = await c.query(dialect === 'postgres'
      ? "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'h2_refresh_tokens'"
      : 'PRAGMA table_info(h2_refresh_tokens)');
    if (!refreshColumns.some(row => row.name === 'family_id')) {
      await c.query('ALTER TABLE h2_refresh_tokens ADD COLUMN family_id TEXT');
      // One-time legacy backfill: a rotation pair created before families
      // existed has no stored link between its two rows, so the per-row
      // fallback would split it and logout with the preceding cookie would
      // still miss the replacement. Group every pre-family row of a subject
      // under that subject's earliest session id. This deliberately
      // over-revokes for legacy rows only (independent pre-upgrade sign-ins
      // of the same person merge; the cost is signing in again) rather than
      // leaving a live credential behind after a confirmed logout. Rows
      // minted after this migration always carry an explicit family.
      await c.query(`UPDATE h2_refresh_tokens SET family_id = (
        SELECT MIN(peer.session_id) FROM h2_refresh_tokens peer
        JOIN h2_sessions peer_session ON peer_session.session_id = peer.session_id
        JOIN h2_sessions own_session ON own_session.session_id = h2_refresh_tokens.session_id
        WHERE peer_session.subject = own_session.subject) WHERE family_id IS NULL`);
    }
    await initializeMcp(c, dialect);
  });
  await initializeJobs(database, dialect);
}
