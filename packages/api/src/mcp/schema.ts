import type { SqlConnection } from '../metadata-db.js';
export const mcpTables = ['h2_mcp_clients', 'h2_mcp_interactions', 'h2_mcp_grants', 'h2_mcp_tokens'] as const;
export async function initializeMcp(c: SqlConnection, dialect: 'sqlite' | 'postgres' = 'sqlite'): Promise<void> {
  for (const sql of [
    `CREATE TABLE IF NOT EXISTS h2_mcp_clients (client_id TEXT PRIMARY KEY, name TEXT NOT NULL, redirects TEXT NOT NULL, scopes TEXT NOT NULL, created_at BIGINT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS h2_mcp_interactions (interaction_id TEXT PRIMARY KEY, session_hash TEXT NOT NULL, params TEXT NOT NULL, expires_at BIGINT NOT NULL, client_id TEXT REFERENCES h2_mcp_clients(client_id))`,
    `CREATE TABLE IF NOT EXISTS h2_mcp_grants (grant_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, subject TEXT NOT NULL,
      client_id TEXT NOT NULL REFERENCES h2_mcp_clients(client_id), binding TEXT NOT NULL, scopes TEXT NOT NULL,
      created_at BIGINT NOT NULL, expires_at BIGINT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (subject, tenant_id) REFERENCES h2_memberships(subject, tenant_id))`,
    `CREATE TABLE IF NOT EXISTS h2_mcp_tokens (token_hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
      grant_id TEXT NOT NULL REFERENCES h2_mcp_grants(grant_id) ON DELETE CASCADE, kind TEXT NOT NULL CHECK (kind IN ('code','access','refresh')),
      data TEXT NOT NULL, expires_at BIGINT NOT NULL, consumed INTEGER NOT NULL DEFAULT 0)`,
    `CREATE INDEX IF NOT EXISTS h2_mcp_tokens_grant ON h2_mcp_tokens(grant_id)`,
    `CREATE INDEX IF NOT EXISTS h2_mcp_grants_member ON h2_mcp_grants(tenant_id, subject)`,
    // Reclamation (#431) filters by expiry and by client on every registration;
    // these indexes keep each batched delete an index range scan instead of a
    // full table scan. The interactions client index is created after the
    // column migration below: on a pre-#431 table the column does not exist
    // yet when CREATE TABLE IF NOT EXISTS no-ops.
    `CREATE INDEX IF NOT EXISTS h2_mcp_clients_created ON h2_mcp_clients(created_at)`,
    `CREATE INDEX IF NOT EXISTS h2_mcp_grants_expiry ON h2_mcp_grants(expires_at)`,
    `CREATE INDEX IF NOT EXISTS h2_mcp_grants_client ON h2_mcp_grants(client_id)`,
    `CREATE INDEX IF NOT EXISTS h2_mcp_tokens_expiry ON h2_mcp_tokens(expires_at)`,
    `CREATE INDEX IF NOT EXISTS h2_mcp_interactions_expiry ON h2_mcp_interactions(expires_at)`
  ]) await c.query(sql);
  // Issue #431: interactions minted before the client_id column existed carry
  // the client only inside the params JSON. Add the column additively and
  // backfill it from params so a live legacy interaction still protects its
  // client from reclamation; interactions live at most ten minutes, so any
  // row whose params cannot be parsed simply ages out unprotected, exactly
  // as it would have before this change.
  const columns = await c.query(dialect === 'postgres'
    ? "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'h2_mcp_interactions'"
    : 'PRAGMA table_info(h2_mcp_interactions)');
  if (!columns.some(row => row.name === 'client_id')) {
    await c.query('ALTER TABLE h2_mcp_interactions ADD COLUMN client_id TEXT');
    const legacy = await c.query('SELECT interaction_id, params FROM h2_mcp_interactions WHERE client_id IS NULL');
    for (const row of legacy) {
      try {
        const clientId = (JSON.parse(String(row.params)) as { client_id?: unknown }).client_id;
        if (typeof clientId === 'string' && clientId) await c.query('UPDATE h2_mcp_interactions SET client_id = ? WHERE interaction_id = ?', [clientId, String(row.interaction_id)]);
      } catch { /* unparseable legacy params: the row expires within minutes */ }
    }
  }
  // An interaction whose client is already gone can never complete — its
  // approval fails at the client lookup — so drop it before the Postgres
  // foreign key below is added over the backfilled rows. On SQLite the key
  // cannot be added to an existing table; that deployment serializes writers
  // (BEGIN IMMEDIATE), so reclamation and interaction creation cannot
  // interleave there the way they can under Postgres row locking.
  await c.query('DELETE FROM h2_mcp_interactions WHERE client_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM h2_mcp_clients WHERE h2_mcp_clients.client_id = h2_mcp_interactions.client_id)');
  await c.query('CREATE INDEX IF NOT EXISTS h2_mcp_interactions_client ON h2_mcp_interactions(client_id)');
  if (dialect === 'postgres') {
    const constraints = await c.query("SELECT constraint_name AS name FROM information_schema.table_constraints WHERE table_schema = current_schema() AND table_name = 'h2_mcp_interactions' AND constraint_type = 'FOREIGN KEY'");
    if (!constraints.some(row => row.name === 'h2_mcp_interactions_client_fk')) {
      await c.query('ALTER TABLE h2_mcp_interactions ADD CONSTRAINT h2_mcp_interactions_client_fk FOREIGN KEY (client_id) REFERENCES h2_mcp_clients(client_id)');
    }
  }
}
