import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, readFile, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { h8Fixture } from './h8-helpers.mjs';
import { SqliteMetadataDatabase } from '../dist/metadata-db.js';
import { migrateReference } from '../dist/single-node.js';
import { ReferenceMaintenance } from '../dist/single-node-maintenance.js';
import { budgetConfig } from './budget-helpers.mjs';
import { MetadataOperator } from '../dist/metadata-operator.js';
import { hostedReadiness } from '../dist/hosted-health.js';
import { HostedUsage } from '../dist/hosted-usage.js';
import { appendOperatorAudit } from '../dist/operator-audit.js';
import { TenantMetadata } from '../dist/metadata.js';
import { referenceEnv } from './h8-helpers.mjs';
async function fixture(t) {
  const f = await h8Fixture(t); await migrateReference(f.db, referenceEnv, 'sqlite');
  const dir = await mkdtemp(join(tmpdir(), 'h8-backup-')), backups = join(dir, 'backups'), key = randomBytes(32);
  const maintenance = await ReferenceMaintenance.open(f.db, backups, key, 'frozen');
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { ...f, dir, backups, key, maintenance };
}
test('H8 fresh install, migration, restart and encrypted held restore drill', async t => {
  const f = await fixture(t), start = performance.now();
  await migrateReference(f.db, referenceEnv, 'sqlite'); // maintenance rerun is safe
  await hostedReadiness(f.db, f.db);
  await f.db.transaction(c => c.query("INSERT INTO h2_identity_merges VALUES ('link','one','prior','one',NULL,1)"));
  await f.db.transaction(async c => {
    await c.query(`INSERT INTO h7_jobs (tenant_id, namespace_id, job_id, owner_id, version, spec, stopped)
      VALUES ('tenant-one','one','history','admin',2,'{}',1)`);
    await c.query(`INSERT INTO h7_occurrences (tenant_id, namespace_id, occurrence_id, job_id, owner_id, initiated_by,
      job_version, due, spec, revisions, state, created_at)
      VALUES ('tenant-one','one','past','history','retired','retired',1,'then','{}','{}','succeeded','then')`);
    await c.query(`INSERT INTO h7_deliveries (tenant_id, namespace_id, delivery_id, job_id, occurrence_id, recipient_id, state, next_attempt)
      VALUES ('tenant-one','one','mail','history','past','retired','sent','then')`);
  });
  await f.db.transaction(c => c.query("INSERT INTO h2_identity_aliases VALUES ('second@example.test','one')"));
  await f.db.transaction(c => c.query("INSERT INTO h6_reader_bookmarks VALUES ('id','tenant-one','one','reader','asset','East','{}','start','start')"));
  await f.db.transaction(c => c.query("UPDATE h2_memberships SET status = 'removed', status_before_removal = 'active' WHERE tenant_id = 'tenant-two'"));
  const backup = await f.maintenance.backup(), data = await readFile(join(f.backups, `${backup.id}.backup`), 'utf8');
  assert.equal(data.includes('one@example.test'), false); assert.equal((await stat(join(f.backups, `${backup.id}.backup`))).mode & 0o777, 0o600);
  const target = new SqliteMetadataDatabase(join(f.dir, 'restore.sqlite'));
  await migrateReference(target, referenceEnv, 'sqlite');
  const restore = await ReferenceMaintenance.open(target, f.backups, f.key, 'frozen');
  await restore.restore(backup.id);
  await assert.rejects(restore.restore(backup.id), { code: 'RESTORE_TARGET_NOT_EMPTY' });
  assert.deepEqual((await target.transaction(c => c.query('SELECT state FROM h1_tenants'))).map(r => r.state), ['suspended', 'suspended']);
  const held = await target.transaction(c => c.query('SELECT status, status_before_removal FROM h2_memberships'));
  assert.ok(held.every(r => r.status === 'removed' && r.status_before_removal === null));
  await target.close();
  const restart = new SqliteMetadataDatabase(join(f.dir, 'restore.sqlite')); t.after(() => restart.close());
  await hostedReadiness(restart, restart);
  assert.deepEqual(await restart.transaction(c => c.query('SELECT * FROM h2_identity_merges')), await f.db.transaction(c => c.query('SELECT * FROM h2_identity_merges')));
  for (const table of ['h7_occurrences', 'h7_deliveries']) {
    assert.deepEqual(await restart.transaction(c => c.query('SELECT * FROM ' + table)), await f.db.transaction(c => c.query('SELECT * FROM ' + table)));
  }
  assert.deepEqual(await restart.transaction(c => c.query('SELECT * FROM h2_identity_aliases')), await f.db.transaction(c => c.query('SELECT * FROM h2_identity_aliases')));
  assert.deepEqual(await restart.transaction(c => c.query('SELECT * FROM h6_reader_bookmarks')), await f.db.transaction(c => c.query('SELECT * FROM h6_reader_bookmarks')));
  const reopened = await ReferenceMaintenance.open(restart, f.backups, f.key, 'frozen');
  await assert.rejects(reopened.review('tenant-one', ['foreign']), { code: 'RESTORE_REVIEW_INVALID' });
  await reopened.review('tenant-one', ['admin']);
  const op = new MetadataOperator(restart), tenant = await op.tenant('tenant-one'); await op.transition('resume-reviewed', 'tenant-one', 'resume', tenant.version);
  const usage = new HostedUsage(restart, JSON.parse(referenceEnv.OPENSIGHT_ENTITLEMENTS)), metadata = new TenantMetadata(restart, restart, usage);
  const context = await metadata.authenticate(null, async () => ({ namespaceId: 'one', userId: 'admin' }));
  await assert.rejects(usage.consume(metadata, context, 'apiCalls'), { code: 'USAGE_LIMIT_EXCEEDED' }); // restore-day ledger fence exhausts the current month
  t.diagnostic(`H8 SQLite drill: ${backup.rows} rows, ${backup.bytes} encrypted bytes, ${Math.round(performance.now() - start)} ms`);
});
test('H8 deletion purges managed backups and private tenant state; old files cannot resurrect a tenant', async t => {
  const f = await fixture(t), backup = await f.maintenance.backup();
  const old = await readFile(join(f.backups, `${backup.id}.backup`));
  const op = new MetadataOperator(f.db); await op.transition('delete-one', 'tenant-one', 'delete', 1);
  await assert.rejects(f.maintenance.deleteTenant('delete-one', undefined, { dryRun: false, confirmTenantId: 'tenant-one' }), { code: 'BACKUP_COPIES_UNRESOLVED' });
  assert.equal((await op.tenant('tenant-one')).state, 'deleting');
  await f.maintenance.deleteTenant('delete-one', 'none', { dryRun: false, confirmTenantId: 'tenant-one' }); await f.maintenance.deleteTenant('delete-one', 'none', { dryRun: false, confirmTenantId: 'tenant-one' });
  assert.equal((await op.tenant('tenant-one')).state, 'deleted');
  assert.deepEqual(await readdir(f.backups), ['registry']);
  assert.equal((await f.db.transaction(c => c.query("SELECT * FROM h1_resources WHERE tenant_id = 'tenant-one'"))).length, 0);
  assert.equal((await f.db.transaction(c => c.query("SELECT * FROM h2_memberships WHERE tenant_id = 'tenant-one'"))).length, 0);
  assert.equal((await op.tenant('tenant-two')).state, 'active');
  await writeFile(join(f.backups, `${backup.id}.backup`), old);
  await assert.rejects(f.maintenance.restore(backup.id), { code: 'BACKUP_UNREGISTERED' });
  await f.maintenance.deleteTenant('delete-one', 'none', { dryRun: false, confirmTenantId: 'tenant-one' });
  const fresh = await f.maintenance.backup(), target = new SqliteMetadataDatabase(join(f.dir, 'after-delete.sqlite')); t.after(() => target.close());
  await migrateReference(target, referenceEnv, 'sqlite');
  await (await ReferenceMaintenance.open(target, f.backups, f.key, 'frozen')).restore(fresh.id);
  assert.equal((await new MetadataOperator(target).tenant('tenant-one')).state, 'deleted');
});
test('H8 backup authentication, maintenance gates and audit/usage retention fail closed', async t => {
  const f = await fixture(t);
  await assert.rejects(ReferenceMaintenance.open(f.db, f.backups, f.key), { code: 'REFERENCE_MAINTENANCE_REQUIRED' });
  await assert.rejects(ReferenceMaintenance.open(f.db, process.cwd(), f.key, 'frozen'), { code: 'BACKUP_DIRECTORY_INVALID' });
  await f.db.transaction(async c => {
    await appendOperatorAudit(c, { action: 'old-event' }, Date.UTC(2000, 0, 1));
    await c.query("INSERT INTO h1_outbox VALUES ('audit-event','tenant-one','one','tenant.test',1,'2000-01-01T00:00:00.000Z')");
    await c.query("INSERT INTO h1_outbox VALUES ('storage-event','tenant-one','one','usage.storage.bytes:100',1,'2000-01-01T00:00:00.000Z')");
  });
  await f.maintenance.retain(0, 30);
  assert.equal((await f.db.transaction(c => c.query("SELECT * FROM h1_outbox WHERE event_id = 'audit-event'"))).length, 1);
  assert.equal((await f.db.transaction(c => c.query("SELECT * FROM h1_outbox WHERE event_id = 'storage-event'"))).length, 0);
  await f.maintenance.retain(1, 30);
  assert.equal((await f.db.transaction(c => c.query("SELECT * FROM h1_outbox WHERE event_id = 'audit-event'"))).length, 0);
  const backup = await f.maintenance.backup();
  await writeFile(join(f.backups, `${backup.id}.backup`), 'tampered');
  await assert.rejects(f.maintenance.restore(backup.id), { code: 'BACKUP_INVALID' });
  await writeFile(join(f.backups, 'registry'), 'tampered');
  await assert.rejects(f.maintenance.backup(), { code: 'BACKUP_REGISTRY_INVALID' });
});


test('#190 retention preserves the current monthly managed credit ledger', async t => {
  const f = await fixture(t);
  await f.db.transaction(async c => {
    for (const [day, metric] of [['2026-10-01', 'aiCalls'], ['2026-10-01', 'apiCalls'], ['2026-09-30', 'aiCalls']]) await c.query('INSERT INTO h8_usage VALUES (?,?,?,?,1,0)', ['tenant-one', 'one', day, metric]);
  });
  await f.maintenance.retain(0, 1, Date.UTC(2026, 9, 31));
  assert.deepEqual((await f.db.transaction(c => c.query('SELECT period, metric FROM h8_usage'))).map(r => [r.period, r.metric]), [['2026-10-01', 'aiCalls']]);
});

test('#387 single-node backup preserves MCP client registrations and history while fencing restored authority', async t => {
  const { initializeMcp } = await import('../dist/mcp/schema.js');
  const f = await fixture(t);
  await f.db.transaction(async c => {
    await initializeMcp(c);
    await c.query("INSERT INTO h2_mcp_clients VALUES ('client-one','Test Client','[]','mcp:read',1)");
    await c.query("INSERT INTO h2_mcp_interactions VALUES ('interaction-one','hash','{}',9999999999999,'client-one')");
    await c.query("INSERT INTO h2_mcp_grants VALUES ('grant-one','tenant-one','one','client-one','binding','mcp:read',1,9999999999999,0)");
    await c.query("INSERT INTO h2_mcp_tokens VALUES ('tokenhash-one','tenant-one','grant-one','access','data',9999999999999,0)");
  });
  const clients = await f.db.transaction(c => c.query('SELECT * FROM h2_mcp_clients')), backup = await f.maintenance.backup();
  const { unseal } = await import('../dist/auth-crypto.js');
  const snapshot = JSON.parse(unseal(await readFile(join(f.backups, `${backup.id}.backup`), 'utf8'), f.key, `h8-backup:${backup.id}`));
  assert.equal(snapshot.tables.h2_mcp_clients.length, 1); assert.equal(snapshot.tables.h2_mcp_interactions.length, 1);
  assert.equal(snapshot.tables.h2_mcp_grants.length, 1); assert.equal(snapshot.tables.h2_mcp_tokens.length, 1);
  const target = new SqliteMetadataDatabase(join(f.dir, 'mcp-restore.sqlite')); t.after(() => target.close());
  await migrateReference(target, referenceEnv, 'sqlite');
  await (await ReferenceMaintenance.open(target, f.backups, f.key, 'frozen')).restore(backup.id);
  assert.deepEqual(await target.transaction(c => c.query('SELECT * FROM h2_mcp_clients')), clients);
  const grants = await target.transaction(c => c.query('SELECT * FROM h2_mcp_grants'));
  assert.equal(grants.length, 1); assert.equal(grants[0].client_id, 'client-one'); assert.equal(Number(grants[0].revoked), 1);
  const tokens = await target.transaction(c => c.query('SELECT * FROM h2_mcp_tokens'));
  assert.equal(tokens.length, 1); assert.equal(Number(tokens[0].consumed), 1);
  assert.equal((await target.transaction(c => c.query('SELECT * FROM h2_mcp_interactions'))).length, 0);
});

test('#387 legacy reference snapshot without any MCP tables still restores', async t => {
  const { seal, unseal, digest } = await import('../dist/auth-crypto.js');
  const f = await fixture(t), backup = await f.maintenance.backup();
  // Rewrite the sealed snapshot and its registry digest as a pre-MCP backup.
  const snapshot = JSON.parse(unseal(await readFile(join(f.backups, `${backup.id}.backup`), 'utf8'), f.key, `h8-backup:${backup.id}`));
  for (const table of ['h2_mcp_clients', 'h2_mcp_interactions', 'h2_mcp_grants', 'h2_mcp_tokens']) delete snapshot.tables[table];
  const data = seal(JSON.stringify(snapshot), f.key, `h8-backup:${backup.id}`);
  await writeFile(join(f.backups, `${backup.id}.backup`), data);
  const registry = JSON.parse(unseal(await readFile(join(f.backups, 'registry'), 'utf8'), f.key, 'h8-registry'));
  registry.backups[backup.id] = digest(data);
  await writeFile(join(f.backups, 'registry'), seal(JSON.stringify(registry), f.key, 'h8-registry'));
  const target = new SqliteMetadataDatabase(join(f.dir, 'legacy-restore.sqlite')); t.after(() => target.close());
  await migrateReference(target, referenceEnv, 'sqlite');
  await (await ReferenceMaintenance.open(target, f.backups, f.key, 'frozen')).restore(backup.id);
  assert.deepEqual((await target.transaction(c => c.query('SELECT state FROM h1_tenants'))).map(r => r.state), ['suspended', 'suspended']);
  assert.equal((await target.transaction(c => c.query('SELECT * FROM h2_mcp_clients'))).length, 0);
});

test('#387 restore refuses a target holding existing MCP registrations', async t => {
  const { initializeMcp } = await import('../dist/mcp/schema.js');
  const f = await fixture(t), backup = await f.maintenance.backup();
  const target = new SqliteMetadataDatabase(join(f.dir, 'occupied-restore.sqlite')); t.after(() => target.close());
  await migrateReference(target, referenceEnv, 'sqlite');
  await target.transaction(async c => {
    await initializeMcp(c);
    await c.query("INSERT INTO h2_mcp_clients VALUES ('existing-client','Existing','[]','mcp:read',1)");
    // The tenant rows the restore would otherwise proceed on are removed, so
    // only the registration guard can stop it.
    await c.query('DELETE FROM h1_tenants');
  });
  await assert.rejects((await ReferenceMaintenance.open(target, f.backups, f.key, 'frozen')).restore(backup.id), { code: 'RESTORE_TARGET_NOT_EMPTY' });
  assert.equal((await target.transaction(c => c.query('SELECT * FROM h2_mcp_clients'))).length, 1);
});

test('#229 single-node backup restores optional durable answer receipts into older installations', async t => {
  const { HostedAIReceipts, initializeAiAnswerReceipts } = await import('../dist/hosted-ai-receipts.js');
  const f = await fixture(t); await initializeAiAnswerReceipts(f.db);
  await new HostedAIReceipts(f.db).run({ tenantId: 'tenant-one', namespaceId: 'one', userId: 'admin' }, '/api/o/generate', 'answer', 'hash', async a => {
    await a.pending({ question: 'sum revenue' }, 1, true, { authorization: 1, policy: 1, configuration: 1 }); await a.committed();
  });
  const before = await f.db.transaction(c => c.query('SELECT * FROM ai_answer_receipts')), backup = await f.maintenance.backup();
  const target = new SqliteMetadataDatabase(join(f.dir, 'receipts-restore.sqlite')); t.after(() => target.close());
  await migrateReference(target, referenceEnv, 'sqlite');
  const restore = await ReferenceMaintenance.open(target, f.backups, f.key, 'frozen'); await restore.restore(backup.id);
  assert.deepEqual(await target.transaction(c => c.query('SELECT * FROM ai_answer_receipts')), before);
});

test('#465 short retention keeps the monthly compute ledger and receipts survive restore until tenant erasure', async t => {
  const f = await fixture(t), config = JSON.parse(referenceEnv.OPENSIGHT_ENTITLEMENTS);
  const usage = new HostedUsage(f.db, config, () => Date.UTC(2026, 9, 1)), metadata = new TenantMetadata(f.db, f.db, usage);
  const context = await metadata.authenticate(null, async () => ({ namespaceId: 'one', userId: 'admin' }));
  const spend = () => usage.consume(metadata, context, 'computeAttempts', 'query');
  await spend();
  await f.maintenance.retain(0, 1, Date.UTC(2026, 9, 31));
  await spend();
  assert.equal((await usage.operatorOverview(context.tenantId, '2026-10')).queries, 1);
  assert.deepEqual(await f.db.transaction(c => c.query('SELECT * FROM h8_usage_events')), []);
  const rows = db => db.transaction(c => c.query('SELECT * FROM h8_compute_receipts'));
  const before = await rows(f.db), backup = await f.maintenance.backup();
  assert.equal(before.length, 1);
  const target = new SqliteMetadataDatabase(join(f.dir, 'restore.sqlite')); t.after(() => target.close());
  await migrateReference(target, referenceEnv, 'sqlite');
  await target.transaction(c => c.query('DROP TABLE h8_compute_receipts'));
  await (await ReferenceMaintenance.open(target, f.backups, f.key, 'frozen')).restore(backup.id);
  assert.deepEqual(await rows(target), before);
  await new MetadataOperator(f.db).transition('compute-delete', context.tenantId, 'delete', 1);
  await f.maintenance.deleteTenant('compute-delete', 'none', { dryRun: false, confirmTenantId: context.tenantId });
  assert.deepEqual(await rows(f.db), []);
});

test('#514 readiness, backup and restore preserve the reset hold independently of membership review', async t => {
  const f = await fixture(t);
  await f.db.transaction(async c => {
    await c.query("UPDATE h2_identities SET reset_id = 'before' WHERE subject = 'one'");
    await c.query("UPDATE h2_memberships SET reset_pending = 1 WHERE subject = 'one'");
  });
  const backup = await f.maintenance.backup();
  const target = new SqliteMetadataDatabase(join(f.dir, 'reset.sqlite'));
  t.after(() => target.close());
  await migrateReference(target, referenceEnv, 'sqlite');
  const restore = await ReferenceMaintenance.open(target, f.backups, f.key, 'frozen');
  await restore.restore(backup.id);
  await restore.review('tenant-one', ['admin']);
  const [row] = await target.transaction(c => c.query("SELECT reset_id, reset_pending FROM h2_identities JOIN h2_memberships USING(subject) WHERE subject = 'one'"));
  assert.ok(row.reset_id && row.reset_id !== 'before');
  assert.equal(row.reset_pending, 1);
  await target.transaction(c => c.query('ALTER TABLE h2_memberships DROP COLUMN reset_pending'));
  await assert.rejects(hostedReadiness(target, target), { code: 'MIGRATIONS_REQUIRED' });
  await assert.rejects(restore.backup(), { code: 'BACKUP_INVALID' });
});
