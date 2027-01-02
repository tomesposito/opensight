import { errorReportTables } from './error-reports.js';
import { validResetSnapshot } from './auth-schema.js';
import { mcpTables } from './mcp/schema.js';
import { aiReceiptTables } from './hosted-ai-receipts.js';
import { MetadataError, type SqlConnection, type SqlRow } from './metadata-db.js';
import { serverlessTables } from './serverless-migration.js';
import { AUDIT_SCHEMA_VERSION, auditSchemaChecksum, OPERATOR_ACTOR } from './operator-audit.js';
import type { CoordinationDialect } from './coordination-schema.js';
import { v1DurableTables } from './v1-durable-schema.js';

type AuditVersion = 'legacy-audit-v0' | 'audit-v1';
// Preserve suffix order for old snapshots. Enumerating all combinations as
// a template literal union would exceed TypeScript's union size limit.
export type AuditInventory = `${AuditVersion}${string}`;
const markerTable = 'h8_audit_schema';
const features = [
  ['h2_login_selections', 'workspace'], ['h8_ai_warnings', 'ai-warnings'], ['analytics_events', 'analytics'],
  ['h8_monthly_usage', 'billing'], ['sr_v1_schema', 'authoring'], ['h8_access_requests', 'access-requests'],
  ['h8_ideas', 'ideas'], ['h8_egress_reservations', 'egress-reservations'], ['ai_answer_receipts', 'ai-receipts'],
  ['h2_mcp_clients', 'mcp'], ['h2_refresh_tokens', 'refresh'], ['h1_retained_generations', 'retained-generations'],
  ['h8_compute_receipts', 'compute-receipts'], ['h6_embed_urls', 'embed-urls'], ['h6_reader_bookmarks', 'reader-bookmarks'],
  ['h2_identity_aliases', 'identity-aliases'], ['h2_identity_merges', 'identity-merges'], ['h8_error_reports', 'error-reports'],
] as const;
function inventoryName(has: (table: string) => boolean): AuditInventory {
  const audit: AuditVersion = has(markerTable) ? 'audit-v1' : 'legacy-audit-v0';
  return `${audit}${features.filter(([table]) => has(table)).map(([, name]) => `-${name}-v1`).join('')}`;
}
export const currentInventory = inventoryName(() => true);
const currentAudit = (inventory: AuditInventory) => inventory.startsWith('audit-v1');
export const namedWorkspaces = (inventory: AuditInventory) => inventory.includes('-workspace-v1');
export const aiWarnings = (inventory: AuditInventory) => inventory.includes('-ai-warnings-v1');
export const usageTracking = (inventory: AuditInventory) => inventory.includes('-analytics-v1');
export const monthlyBilling = (inventory: AuditInventory) => inventory.includes('-billing-v1');
export const durableAuthoring = (inventory: AuditInventory) => inventory.includes('-authoring-v1');
export const accessRequestCapture = (inventory: AuditInventory) => inventory.includes('-access-requests-v1');
export const errorCapture = (inventory: AuditInventory) => inventory.includes('-error-reports-v1');
export const ideaCapture = (inventory: AuditInventory) => inventory.includes('-ideas-v1');
export const egressReservations = (inventory: AuditInventory) => inventory.includes('-egress-reservations-v1');
export const aiReceipts = (inventory: AuditInventory) => inventory.includes('-ai-receipts-v1');
export const connectableMcp = (inventory: AuditInventory) => inventory.includes('-mcp-v1');
export const refreshSessions = (inventory: AuditInventory) => inventory.includes('-refresh-v1');
export const retainedGenerations = (inventory: AuditInventory) => inventory.includes('-retained-generations-v1');
export const computeReceipts = (inventory: AuditInventory) => inventory.includes('-compute-receipts-v1');
export const embedUrls = (inventory: AuditInventory) => inventory.includes('-embed-urls-v1');
export const readerBookmarks = (inventory: AuditInventory) => inventory.includes('-reader-bookmarks-v1');
export const identityAliases = (inventory: AuditInventory) => inventory.includes('-identity-aliases-v1');
export const identityMerges = (inventory: AuditInventory) => inventory.includes('-identity-merges-v1');
const legacyColumns = ['event_id', 'created_at', 'action'];
const currentColumns = [...legacyColumns, 'actor', 'tenant_id', 'subject', 'detail'];
const reject = (): never => { throw new MetadataError('BACKUP_SCHEMA_INVALID', 503); };
const sameKeys = (row: object, names: readonly string[]) => Object.keys(row).sort().join() === [...names].sort().join();
export const inventoryTables = (inventory: AuditInventory): string[] =>
  serverlessTables.filter(t => (!(errorReportTables as readonly string[]).includes(t) || errorCapture(inventory))
    && (t !== 'h2_identity_merges' || identityMerges(inventory)) && (t !== 'h2_identity_aliases' || identityAliases(inventory)) && (t !== 'h6_reader_bookmarks' || readerBookmarks(inventory)) && (t !== 'h6_embed_urls' || embedUrls(inventory)) && (t !== 'h8_compute_receipts' || computeReceipts(inventory)) && (t !== 'h1_retained_generations' || retainedGenerations(inventory)) && (t !== 'h2_refresh_tokens' || refreshSessions(inventory)) && (!(mcpTables as readonly string[]).includes(t) || connectableMcp(inventory)) && (!(aiReceiptTables as readonly string[]).includes(t) || aiReceipts(inventory)) && (t !== 'h8_egress_reservations' || egressReservations(inventory)) && (t !== 'h8_ideas' || ideaCapture(inventory)) && (t !== 'h8_access_requests' || accessRequestCapture(inventory)) && (!v1DurableTables.some(v => v === t) || durableAuthoring(inventory)) && (t !== 'h8_monthly_usage' || monthlyBilling(inventory)) && (t !== markerTable || currentAudit(inventory)) && (t !== 'h2_login_selections' || namedWorkspaces(inventory)) && (t !== 'h8_ai_warnings' || aiWarnings(inventory)) && (!['analytics_events', 'analytics_settings'].includes(t) || usageTracking(inventory)));

function validMarker(rows: SqlRow[]): boolean {
  return rows.length === 1 && sameKeys(rows[0]!, ['id', 'version', 'checksum'])
    && Number(rows[0]!.id) === 1 && Number(rows[0]!.version) === AUDIT_SCHEMA_VERSION && rows[0]!.checksum === auditSchemaChecksum;
}

/** Version-1 snapshots recognize audit, workspace, AI warning, analytics and billing upgrades explicitly. Their original bytes/checksum remain the registration authority. */
export function snapshotInventory(tables: Record<string, SqlRow[]>): AuditInventory {
  if (!tables || typeof tables !== 'object' || Array.isArray(tables)) reject();
  const inventory = inventoryName(table => Object.hasOwn(tables, table));
  if (!sameKeys(tables, inventoryTables(inventory))) reject();
  if (Object.values(tables).some(rows => !Array.isArray(rows))) reject();
  if (!validResetSnapshot(tables.h2_identities!, tables.h2_memberships!)) reject();
  if (tables.h1_tenants!.some(row => ['display_name', 'slug'].some(key => Object.hasOwn(row, key) !== namedWorkspaces(inventory)))) reject();
  const columns = currentAudit(inventory) ? currentColumns : legacyColumns;
  if (tables.h8_audit!.some(row => !row || !sameKeys(row, columns)
    || legacyColumns.some(k => typeof row[k] !== 'string')
    || currentAudit(inventory) && (typeof row.actor !== 'string'
      || ['tenant_id', 'subject', 'detail'].some(k => row[k] !== null && typeof row[k] !== 'string')))) reject();
  if (currentAudit(inventory) && !validMarker(tables[markerTable]!)) reject();
  return inventory;
}

/** Check physical shape even for empty audit tables. A missing marker on a
 * partially upgraded table, a view, a foreign owner or an altered default is
 * not the recognized legacy schema. All other required tables stay mandatory. */
export async function databaseInventory(c: SqlConnection, dialect: CoordinationDialect): Promise<AuditInventory> {
  const relations = await c.query(dialect === 'postgres'
    ? "SELECT relname AS name, relkind AS kind, CASE WHEN relowner=(SELECT oid FROM pg_roles WHERE rolname=current_user) THEN 1 ELSE 0 END AS owned FROM pg_class WHERE relnamespace=current_schema()::regnamespace"
    : "SELECT name, CASE WHEN type='table' THEN 'r' ELSE type END AS kind, 1 AS owned FROM sqlite_master");
  const inventory = inventoryName(table => relations.some(r => r.name === table));
  if (mcpTables.some(t => relations.some(r => r.name === t) !== connectableMcp(inventory))) reject();
  if (errorReportTables.some(t => relations.some(r => r.name === t) !== errorCapture(inventory))) reject();
  if (aiReceiptTables.some(t => relations.some(r => r.name === t) !== aiReceipts(inventory))) reject();
  if (v1DurableTables.some(t => relations.some(r => r.name === t) !== durableAuthoring(inventory))) reject();
  if (relations.some(r => r.name === 'analytics_events') !== relations.some(r => r.name === 'analytics_settings')) reject();
  for (const table of inventoryTables(inventory)) {
    if (!relations.some(r => r.name === table && ['r', 'p'].includes(String(r.kind)) && Number(r.owned) === 1))
      throw new MetadataError('BACKUP_FOREIGN_DATABASE', 503);
  }
  const resetColumns = await c.query(dialect === 'postgres'
    ? `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema()
      AND ((table_name = 'h2_identities' AND column_name = 'reset_id') OR (table_name = 'h2_memberships' AND column_name = 'reset_pending'))`
    : `SELECT name FROM pragma_table_info('h2_identities') WHERE name = 'reset_id'
      UNION ALL SELECT name FROM pragma_table_info('h2_memberships') WHERE name = 'reset_pending'`);
  if (resetColumns.length === 1) reject();
  const tenantColumns = await c.query(dialect === 'postgres'
    ? "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'h1_tenants'"
    : 'PRAGMA table_info(h1_tenants)');
  if (['display_name', 'slug'].some(name => tenantColumns.some(row => row.name === name) !== namedWorkspaces(inventory))) reject();
  const columns = async (table: 'h8_audit' | 'h8_audit_schema') => {
    if (dialect === 'postgres') return c.query(`SELECT a.attname AS name, format_type(a.atttypid,a.atttypmod) AS type,
      a.attidentity AS identity, a.attgenerated AS generated,
      CASE WHEN a.attnotnull THEN 1 ELSE 0 END AS not_null, pg_get_expr(d.adbin,d.adrelid) AS default_value,
      CASE WHEN EXISTS (SELECT 1 FROM pg_constraint p WHERE p.conrelid=a.attrelid AND p.contype='p'
        AND cardinality(p.conkey)=1 AND p.conkey[1]=a.attnum) THEN 1 ELSE 0 END AS pk
      FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
      WHERE a.attrelid=to_regclass(?) AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`, [table]);
    return (await c.query(`PRAGMA table_xinfo(${table})`)).map(r => ({ name: r.name!, type: String(r.type).toLowerCase(),
      identity: '', generated: Number(r.hidden) ? 'generated' : '',
      not_null: Number(r.notnull) || Number(r.pk) ? 1 : 0, default_value: r.dflt_value!, pk: r.pk! }));
  };
  const audit = await columns('h8_audit'), expected = currentAudit(inventory) ? currentColumns : legacyColumns;
  if (audit.length !== expected.length || audit.some((r, i) => r.name !== expected[i] || r.type !== 'text' || r.identity !== '' || r.generated !== ''
    || Number(r.not_null) !== (i < 4 ? 1 : 0) || Number(r.pk) !== (i === 0 ? 1 : 0)
    || (i === 3 ? String(r.default_value).replace(/::text$/, '') !== `'${OPERATOR_ACTOR}'` : r.default_value !== null))) reject();
  if (currentAudit(inventory)) {
    const marker = await columns(markerTable);
    if (marker.length !== 3 || marker.some((r, i) => r.name !== ['id', 'version', 'checksum'][i]
      || r.type !== (i === 2 ? 'text' : 'integer') || r.identity !== '' || r.generated !== '' || Number(r.not_null) !== 1 || Number(r.pk) !== (i === 0 ? 1 : 0)
      || r.default_value !== null) || !validMarker(await c.query('SELECT * FROM h8_audit_schema'))) reject();
  }
  return inventory;
}

export function upgradedAudit(rows: SqlRow[], inventory: AuditInventory): SqlRow[] {
  return currentAudit(inventory) ? rows : rows.map(row => ({ ...row, actor: OPERATOR_ACTOR, tenant_id: null, subject: null, detail: null }));
}
