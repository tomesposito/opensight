import { digestSpec, type DigestSpec } from './digest-model.js';
import type { Database, SqlConnection, SqlRow } from './metadata-db.js';
import { MetadataError, missing } from './metadata-db.js';
import { identifier, object, type Scope } from './metadata-resources.js';
import type { Revisions } from './metadata.js';
import { enabled, validateSchedule, type Schedule } from './schedule.js';
import { validateAlert, type AlertCondition } from './alerts.js';

export type JobSpec = DigestSpec | { kind: 'refresh'; target: { kind: 'source' | 'prepared-dataset' | 'dataset'; id: string }; enabled: boolean; schedule: Schedule }
  | { kind: 'report'; dashboardId: string; recipients: string[]; enabled: boolean; schedule: Schedule }
  | { kind: 'alert'; datasetId: string; dashboardId: string; visualId: string; fieldId: string; dimensions: Record<string, string | number | null>; condition: AlertCondition; recipients: string[]; enabled: boolean };
export interface Job extends Scope { id: string; ownerId: string; version: number; spec: JobSpec; nextRun: string | null; stopped: boolean; alertState: 'ok' | 'triggered' }
export interface Occurrence extends Scope {
  id: string; jobId: string; ownerId: string; initiatedBy: string; jobVersion: number; due: string;
  spec: JobSpec; revisions: Revisions; state: string; errorCode: string | null; createdAt: string; finishedAt: string | null;
}
export const scoped = 'tenant_id = ? AND namespace_id = ?';
export const scopeArgs = (s: Scope) => [s.tenantId, s.namespaceId];
export function jobSpec(raw: unknown): JobSpec {
  const b = object(raw);
  if (b.kind === 'digest') return digestSpec(b);
  const active = enabled(b.enabled);
  if (b.kind === 'refresh') {
    object(b, ['kind', 'target', 'enabled', 'schedule']); const target = object(b.target, ['kind', 'id']);
    if (!['source', 'prepared-dataset', 'dataset'].includes(String(target.kind))) throw new MetadataError('JOB_TARGET_INVALID', 400);
    return { kind: 'refresh', target: { kind: target.kind as 'source' | 'prepared-dataset' | 'dataset', id: identifier(target.id) }, enabled: active, schedule: validateSchedule(b.schedule) };
  }
  if (!Array.isArray(b.recipients) || !b.recipients.length || b.recipients.length > 50 || new Set(b.recipients).size !== b.recipients.length) throw new MetadataError('JOB_RECIPIENT_INVALID', 400);
  const recipients = b.recipients.map(identifier);
  if (b.kind === 'report') {
    object(b, ['kind', 'dashboardId', 'recipients', 'enabled', 'schedule']);
    return { kind: 'report', dashboardId: identifier(b.dashboardId), enabled: active, schedule: validateSchedule(b.schedule), recipients };
  }
  if (b.kind !== 'alert') throw new MetadataError('JOB_KIND_INVALID', 400);
  const { kind: _kind, ...body } = b;
  const { id: _id, ...rule } = validateAlert('job', { ...body, recipients: ['validation@example.test'] });
  identifier(rule.datasetId); identifier(rule.dashboardId); identifier(rule.visualId);
  return { kind: 'alert', ...rule, recipients };
}
export function readJob(r: SqlRow): Job {
  return { tenantId: String(r.tenant_id), namespaceId: String(r.namespace_id), id: String(r.job_id), ownerId: String(r.owner_id), version: Number(r.version),
    spec: jobSpec(JSON.parse(String(r.spec))), nextRun: r.next_run as string | null, stopped: Number(r.stopped) === 1, alertState: r.alert_state as Job['alertState'] };
}
export function readOccurrence(r: SqlRow): Occurrence {
  return { tenantId: String(r.tenant_id), namespaceId: String(r.namespace_id), id: String(r.occurrence_id), jobId: String(r.job_id), ownerId: String(r.owner_id), initiatedBy: String(r.initiated_by),
    jobVersion: Number(r.job_version), spec: jobSpec(JSON.parse(String(r.spec))), revisions: JSON.parse(String(r.revisions)) as Revisions, due: String(r.due), state: String(r.state),
    errorCode: r.error_code as string | null, createdAt: String(r.created_at), finishedAt: r.finished_at as string | null };
}
export async function lockTenant(c: SqlConnection, s: Scope): Promise<void> {
  if (!(await c.query("UPDATE h1_tenants SET version = version WHERE tenant_id = ? AND state = 'active' RETURNING tenant_id", [s.tenantId])).length) throw new MetadataError('TENANT_UNAVAILABLE', 403);
  if (!(await c.query(`SELECT namespace_id FROM h1_namespaces WHERE ${scoped}`, scopeArgs(s))).length) missing();
}
export async function member(c: SqlConnection, s: Scope, userId: string) {
  const rows = await c.query(`SELECT u.body, i.email FROM h2_memberships m JOIN h2_identities i ON i.subject = m.subject
    JOIN h1_resources u ON u.tenant_id = m.tenant_id AND u.namespace_id = m.namespace_id AND u.kind = 'user' AND u.owner_id = '' AND u.resource_id = m.user_id
    WHERE m.tenant_id = ? AND m.namespace_id = ? AND m.user_id = ? AND m.status = 'active' AND m.reset_pending = 0 AND i.status = 'active'`, [...scopeArgs(s), identifier(userId)]);
  if (!rows[0]) throw new MetadataError('JOB_PRINCIPAL_UNAVAILABLE', 403);
  const body = object(JSON.parse(String(rows[0].body)));
  return { role: String(body.role), name: String(body.name), email: String(rows[0].email) };
}
export async function revisions(c: SqlConnection, s: Scope): Promise<Revisions> {
  const r = (await c.query(`SELECT "authorization", policy, configuration FROM h1_revisions WHERE ${scoped}`, scopeArgs(s)))[0];
  if (!r) missing();
  return { authorization: Number(r.authorization), policy: Number(r.policy), configuration: Number(r.configuration) };
}
export async function cancelJob(c: SqlConnection, s: Scope, id: string, code: string, now: string): Promise<void> {
  await c.query(`UPDATE h7_occurrences SET state = 'cancelled', error_code = ?, finished_at = ? WHERE ${scoped} AND job_id = ? AND state IN ('queued','running','delivering')`, [code, now, ...scopeArgs(s), id]);
  await c.query(`UPDATE h7_deliveries SET state = 'cancelled', error_code = ?, message = NULL WHERE ${scoped} AND job_id = ? AND state IN ('pending','sending')`, [code, ...scopeArgs(s), id]);
}
/** Private operator-owned tables; no grants to the H1 tenant role. */
export async function initializeJobs(db: Database, dialect: 'sqlite' | 'postgres' = db.dialect ?? 'sqlite'): Promise<void> {
  await db.transaction(async c => {
    await c.query(`CREATE TABLE IF NOT EXISTS h7_jobs (
      tenant_id TEXT NOT NULL, namespace_id TEXT NOT NULL, job_id TEXT NOT NULL, owner_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version > 0), spec TEXT NOT NULL, next_run TEXT, stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0,1)),
      alert_state TEXT NOT NULL DEFAULT 'ok' CHECK (alert_state IN ('ok','triggered')),
      PRIMARY KEY (tenant_id, namespace_id, job_id), FOREIGN KEY (tenant_id, namespace_id) REFERENCES h1_namespaces(tenant_id, namespace_id),
      FOREIGN KEY (tenant_id, namespace_id, owner_id) REFERENCES h2_memberships(tenant_id, namespace_id, user_id))`);
    await c.query(`CREATE TABLE IF NOT EXISTS h7_occurrences (${occurrenceColumns})`);
    await c.query(`CREATE TABLE IF NOT EXISTS h7_deliveries (${currentDeliveryColumns})`);
    await c.query(`CREATE TABLE IF NOT EXISTS h7_migrations (tenant_id TEXT NOT NULL, namespace_id TEXT NOT NULL, checksum TEXT NOT NULL,
      PRIMARY KEY (tenant_id, namespace_id), FOREIGN KEY (tenant_id, namespace_id) REFERENCES h1_namespaces(tenant_id, namespace_id))`);
    await ensureDeliveryDeadState(c, dialect);
    await ensureDeliveryCumulativeColumns(c, dialect);
    await ensureHistoricalJobActors(c, dialect);
  });
}

// A completed run is historical evidence, not a live membership. Scope all
// runs and deliveries to their job as before, but require the original local
// principals only while work can still execute. A retry restores the FK.
type HistoryTable = 'h7_occurrences' | 'h7_deliveries';
// Generated membership keys are computed by the target database on restore.
export function writableSnapshotFields(table: string, row: SqlRow): string[] {
  return Object.keys(row).filter(key => key !== 'live_namespace_id' || table !== 'h7_occurrences' && table !== 'h7_deliveries');
}
function liveScope(table: HistoryTable): string {
  const states = table === 'h7_occurrences' ? "'queued','running','delivering'" : "'pending','sending'";
  return `live_namespace_id TEXT GENERATED ALWAYS AS (CASE WHEN state IN (${states}) THEN namespace_id END) STORED`;
}
const occurrenceColumns = `tenant_id TEXT NOT NULL, namespace_id TEXT NOT NULL, occurrence_id TEXT NOT NULL, job_id TEXT NOT NULL,
      owner_id TEXT NOT NULL, initiated_by TEXT NOT NULL, job_version INTEGER NOT NULL, due TEXT NOT NULL, spec TEXT NOT NULL, revisions TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('queued','running','delivering','succeeded','failed','cancelled')), error_code TEXT,
      created_at TEXT NOT NULL, finished_at TEXT, ${liveScope('h7_occurrences')}, PRIMARY KEY (tenant_id, namespace_id, occurrence_id),
      UNIQUE (tenant_id, namespace_id, job_id, job_version, due),
      FOREIGN KEY (tenant_id, namespace_id, job_id) REFERENCES h7_jobs(tenant_id, namespace_id, job_id),
      FOREIGN KEY (tenant_id, live_namespace_id, owner_id) REFERENCES h2_memberships(tenant_id, namespace_id, user_id),
      FOREIGN KEY (tenant_id, live_namespace_id, initiated_by) REFERENCES h2_memberships(tenant_id, namespace_id, user_id)`;
const currentDeliveryColumns = `tenant_id TEXT NOT NULL, namespace_id TEXT NOT NULL, delivery_id TEXT NOT NULL, job_id TEXT NOT NULL, occurrence_id TEXT NOT NULL, recipient_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending','sending','sent','cancelled','dead')), attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      total_attempts INTEGER NOT NULL DEFAULT 0 CHECK (total_attempts >= 0), retry_sequences INTEGER NOT NULL DEFAULT 0 CHECK (retry_sequences >= 0), next_attempt TEXT NOT NULL,
      error_code TEXT, message TEXT, sent_at TEXT, ${liveScope('h7_deliveries')}, PRIMARY KEY (tenant_id, namespace_id, delivery_id),
      UNIQUE (tenant_id, namespace_id, occurrence_id, recipient_id),
      FOREIGN KEY (tenant_id, namespace_id, occurrence_id) REFERENCES h7_occurrences(tenant_id, namespace_id, occurrence_id),
      FOREIGN KEY (tenant_id, namespace_id, job_id) REFERENCES h7_jobs(tenant_id, namespace_id, job_id),
      FOREIGN KEY (tenant_id, live_namespace_id, recipient_id) REFERENCES h2_memberships(tenant_id, namespace_id, user_id)`;

async function ensureHistoricalJobActors(c: SqlConnection, dialect: 'sqlite' | 'postgres'): Promise<void> {
  if (dialect === 'postgres') {
    for (const table of ['h7_occurrences', 'h7_deliveries'] as const) {
      if ((await c.query(`SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
        AND table_name = ? AND column_name = 'live_namespace_id'`, [table])).length) continue;
      const keys = await c.query(`SELECT conname FROM pg_constraint WHERE conrelid = '${table}'::regclass
        AND confrelid = 'h2_memberships'::regclass AND contype = 'f'`);
      await c.query(`ALTER TABLE ${table} ADD COLUMN ${liveScope(table)}`);
      for (const key of keys) {
        if (!/^[a-zA-Z0-9_]+$/.test(String(key.conname))) throw new MetadataError('METADATA_REFERENCE_INVALID');
        await c.query(`ALTER TABLE ${table} DROP CONSTRAINT "${key.conname}"`);
      }
      for (const column of table === 'h7_occurrences' ? ['owner_id', 'initiated_by'] : ['recipient_id']) {
        await c.query(`ALTER TABLE ${table} ADD FOREIGN KEY (tenant_id, live_namespace_id, ${column})
          REFERENCES h2_memberships(tenant_id, namespace_id, user_id)`);
      }
    }
    return;
  }
  if ((await c.query('PRAGMA table_xinfo(h7_occurrences)')).some(row => row.name === 'live_namespace_id')) return;
  // SQLite must rebuild the child tables together. Name every delivery
  // column as earlier upgrades appended the retry counters in a different order.
  const deliveryFields = 'tenant_id, namespace_id, delivery_id, job_id, occurrence_id, recipient_id, state, attempts, total_attempts, retry_sequences, next_attempt, error_code, message, sent_at';
  await c.query(`CREATE TABLE h7_occurrences_new (${occurrenceColumns})`);
  await c.query('INSERT INTO h7_occurrences_new SELECT * FROM h7_occurrences');
  await c.query(`CREATE TABLE h7_deliveries_new (${currentDeliveryColumns.replace('REFERENCES h7_occurrences(', 'REFERENCES h7_occurrences_new(')})`);
  await c.query(`INSERT INTO h7_deliveries_new SELECT ${deliveryFields} FROM h7_deliveries`);
  await c.query('DROP TABLE h7_deliveries');
  await c.query('DROP TABLE h7_occurrences');
  await c.query('ALTER TABLE h7_occurrences_new RENAME TO h7_occurrences');
  await c.query('ALTER TABLE h7_deliveries_new RENAME TO h7_deliveries');
}

const deliveryColumns = `tenant_id TEXT NOT NULL, namespace_id TEXT NOT NULL, delivery_id TEXT NOT NULL, job_id TEXT NOT NULL, occurrence_id TEXT NOT NULL, recipient_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','sending','sent','cancelled','dead')), attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0), next_attempt TEXT NOT NULL,
  error_code TEXT, message TEXT, sent_at TEXT, PRIMARY KEY (tenant_id, namespace_id, delivery_id),
  UNIQUE (tenant_id, namespace_id, occurrence_id, recipient_id),
  FOREIGN KEY (tenant_id, namespace_id, occurrence_id) REFERENCES h7_occurrences(tenant_id, namespace_id, occurrence_id),
  FOREIGN KEY (tenant_id, namespace_id, job_id) REFERENCES h7_jobs(tenant_id, namespace_id, job_id),
  FOREIGN KEY (tenant_id, namespace_id, recipient_id) REFERENCES h2_memberships(tenant_id, namespace_id, user_id)`;

/** Upgrade the delivery state constraint for databases created before the
 * dead-letter state (#233), without losing rows. Mirrors ensureMetricKind. */
export async function ensureDeliveryDeadState(c: SqlConnection, dialect: 'sqlite' | 'postgres'): Promise<void> {
  if (dialect === 'postgres') {
    const checks = await c.query("SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = 'h7_deliveries'::regclass AND contype = 'c'");
    for (const row of checks) {
      const definition = String(row.definition), name = String(row.conname);
      if (!definition.includes("'pending'") || definition.includes("'dead'")) continue;
      if (!/^[a-zA-Z0-9_]+$/.test(name)) throw new Error('Unexpected jobs constraint name');
      await c.query(`ALTER TABLE h7_deliveries DROP CONSTRAINT "${name}"`);
      await c.query(`ALTER TABLE h7_deliveries ADD CONSTRAINT "${name}" ${definition.replace("'cancelled'::text", "'cancelled'::text, 'dead'::text")}`);
    }
    return;
  }
  const rows = await c.query("SELECT sql FROM sqlite_master WHERE name = 'h7_deliveries'");
  if (String(rows[0]?.sql).includes("'dead'")) return;
  await c.query(`CREATE TABLE h7_deliveries_dead (${deliveryColumns})`);
  await c.query('INSERT INTO h7_deliveries_dead SELECT * FROM h7_deliveries');
  await c.query('DROP TABLE h7_deliveries');
  await c.query('ALTER TABLE h7_deliveries_dead RENAME TO h7_deliveries');
}

/** Add the cumulative retry-budget counters (#252) to databases created
 * before them. Runs after the dead-state upgrade so its sqlite rebuild,
 * which copies the pre-#252 column list verbatim, still matches. The
 * backfill is a lower bound: a legacy row's current-sequence attempts are
 * the only attempts still observable, so they seed the total. */
export async function ensureDeliveryCumulativeColumns(c: SqlConnection, dialect: 'sqlite' | 'postgres'): Promise<void> {
  const columns = await c.query(dialect === 'postgres'
    ? "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'h7_deliveries'"
    : 'PRAGMA table_info(h7_deliveries)');
  for (const column of ['total_attempts', 'retry_sequences']) {
    if (columns.some(row => row.name === column)) continue;
    await c.query(`ALTER TABLE h7_deliveries ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0 CHECK (${column} >= 0)`);
    if (column === 'total_attempts') await c.query('UPDATE h7_deliveries SET total_attempts = attempts WHERE total_attempts < attempts');
  }
}
