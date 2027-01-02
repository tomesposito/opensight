import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coordinationFixture } from './coordination-helpers.mjs';
import { SqliteMetadataDatabase } from '../dist/metadata-db.js';
import { migrateServerless } from '../dist/serverless-migration.js';
import { snapshotServerless,validateRecovery,restoreServerless } from '../dist/serverless-backup.js';
import { checksum } from '../dist/metadata-operator.js';
import { HostedUsage } from '../dist/hosted-usage.js';
import { readOperatorAudit } from '../dist/operator-audit.js';
import { listAccessRequests, storeAccessRequest } from '../dist/access-requests.js';
async function fixture(t){
 const f=await coordinationFixture(t,{migrate:false}),env={...f.env,OPENSIGHT_ENTITLEMENTS:JSON.stringify(f.entitlements)};
 await migrateServerless(f.db,env,'sqlite');
 const snapshot=await snapshotServerless(f.db,'test',randomUUID(),Date.now()+3600000,['a'.repeat(32)],'sqlite');
 const registry={version:1,revision:1,epoch:2,fence:snapshot.fence,completeThroughEpoch:1,backups:{[snapshot.id]:checksum(snapshot)},deletedTenants:[],retiredKeyVersions:[]};
 const dir=await mkdtemp(join(tmpdir(),'opensight-restore-')),target=new SqliteMetadataDatabase(join(dir,'target.sqlite'));
 await migrateServerless(target,env,'sqlite');t.after(async()=>{await target.close();await rm(dir,{recursive:true});});
 return {...f,env,snapshot,registry,target};
}
test('serverless backup restores a held target with advanced epoch, no old memberships, work or usage authority',async t=>{
 const f=await fixture(t);const result=await restoreServerless(f.target,f.snapshot,f.registry,'sqlite');assert.equal(result.state,'held');assert.equal(result.epoch,2);
 const rows=table=>f.target.transaction(c=>c.query('SELECT * FROM '+table));
 assert.ok((await rows('h1_tenants')).every(x=>x.state==='suspended'));assert.ok((await rows('h2_memberships')).every(x=>x.status==='removed'));
 assert.equal((await rows('sr_control'))[0].state,'maintenance');assert.equal((await rows('h8_recovery')).length,2);
 assert.ok((await rows('h8_usage')).every(x=>x.admitted===Number.MAX_SAFE_INTEGER));
 await assert.rejects(restoreServerless(f.target,f.snapshot,f.registry,'sqlite'),{code:'RESTORE_TARGET_NOT_EMPTY'});
});
test('access requests survive backup and restore, while pre-capture backups restore an empty list', async t => {
 const f = await fixture(t);
 const request = await storeAccessRequest(f.db, { name: 'Synthetic Applicant', email: 'applicant@example.com', hearAbout: 'ai-assistant', hearAboutPrompt: 'Import dashboards', now: Date.now() });
 const snapshot = await snapshotServerless(f.db, 'test', randomUUID(), Date.now()+3600000, ['a'.repeat(32)], 'sqlite');
 const registry = { ...f.registry, backups: { [snapshot.id]: checksum(snapshot) } };
 assert.deepEqual(snapshot.tables.h8_access_requests.map(row => row.id), [request.id]);
 await restoreServerless(f.target, snapshot, registry, 'sqlite');
 assert.deepEqual(await listAccessRequests(f.target), [request]);
 const legacy = await fixture(t);
 await legacy.db.transaction(c => c.query('DROP TABLE h8_access_requests'));
 const oldSnapshot = await snapshotServerless(legacy.db, 'test', randomUUID(), Date.now()+3600000, ['a'.repeat(32)], 'sqlite');
 assert.equal(Object.hasOwn(oldSnapshot.tables, 'h8_access_requests'), false);
 await restoreServerless(legacy.target, oldSnapshot, { ...legacy.registry, backups: { [oldSnapshot.id]: checksum(oldSnapshot) } }, 'sqlite');
 assert.deepEqual(await listAccessRequests(legacy.target), []);
 const { migrateRegistered } = await import('../dist/serverless-backup.js'), operation = randomUUID();
 const oldRegistry = { ...legacy.registry, epoch: 1, backups: { [oldSnapshot.id]: checksum(oldSnapshot) } };
 assert.equal((await migrateRegistered(legacy.db, legacy.env, oldSnapshot, oldRegistry, operation, 'sqlite')).replayed, false);
 assert.equal((await migrateRegistered(legacy.db, legacy.env, oldSnapshot, oldRegistry, operation, 'sqlite')).replayed, true);
 assert.deepEqual(await listAccessRequests(legacy.db), []);
});
for (const legacy of [true, false]) test(`#503 registered migration preserves membership activity and rejects drift (legacy=${legacy})`, async t => {
  const f = await fixture(t);
  const { migrateRegistered } = await import('../dist/serverless-backup.js');
  const operation = randomUUID();
  await f.db.transaction(async c => {
    if (legacy) {
      await c.query('ALTER TABLE h2_memberships DROP COLUMN last_activity_at');
      await c.query('DROP TABLE h6_embed_urls');
      await c.query('DROP TABLE h6_reader_bookmarks');
    } else await c.query('UPDATE h2_memberships SET last_activity_at = 1700000000000');
  });
  const snapshot = await snapshotServerless(f.db, 'test', randomUUID(), Date.now() + 3600000, ['a'.repeat(32)], 'sqlite');
  const rows = snapshot.tables.h2_memberships;
  assert.ok(rows.length > 0);
  assert.ok(rows.every(row => legacy ? !Object.hasOwn(row, 'last_activity_at') : row.last_activity_at === 1700000000000));
  const registry = { ...f.registry, epoch: 1, backups: { [snapshot.id]: checksum(snapshot) } };
  const migrate = () => migrateRegistered(f.db, f.env, snapshot, registry, operation, 'sqlite');
  if (legacy) {
    const injected = { durable: true, transaction: work => f.db.transaction(c => work({
      async query(sql, args) {
        const result = await c.query(sql, args);
        if (sql.startsWith('ALTER TABLE h2_memberships ADD COLUMN last_activity_at')) {
          await c.query('UPDATE h2_memberships SET last_activity_at = 1');
        }
        return result;
      },
    })) };
    await assert.rejects(migrateRegistered(injected, f.env, snapshot, registry, operation, 'sqlite'), /MIGRATION_PRESERVATION_FAILED/);
    assert.deepEqual(await f.db.transaction(c => c.query('SELECT * FROM h2_memberships')), rows);
  }
  assert.equal((await migrate()).replayed, false);
  assert.equal((await migrate()).replayed, true);
  const actual = await f.db.transaction(c => c.query('SELECT * FROM h2_memberships'));
  assert.deepEqual(actual.map(row => ({ ...row })), rows.map(row => ({ last_activity_at: null, ...row })));
  await f.db.transaction(c => c.query('UPDATE h2_memberships SET last_activity_at = 1700000000001'));
  await assert.rejects(migrate(), /MIGRATION_PRESERVATION_FAILED/);
});
for (const legacy of [true, false]) test(`#566 registered migration preserves removal history and held restore clears it (legacy=${legacy})`, async t => {
  const f = await fixture(t);
  const { migrateRegistered } = await import('../dist/serverless-backup.js');
  const query = sql => f.db.transaction(c => c.query(sql));
  await query("UPDATE h2_memberships SET status = 'removed', status_before_removal = status");
  if (legacy) await query('ALTER TABLE h2_memberships DROP COLUMN status_before_removal');
  const snapshot = await snapshotServerless(f.db, 'test', randomUUID(), Date.now() + 3600000, ['a'.repeat(32)], 'sqlite');
  const registry = { ...f.registry, backups: { [snapshot.id]: checksum(snapshot) } };
  const operation = randomUUID();
  const migrate = () => migrateRegistered(f.db, f.env, snapshot, { ...registry, epoch: 1 }, operation, 'sqlite');
  assert.equal((await migrate()).replayed, false);
  assert.equal((await migrate()).replayed, true);
  const rows = await query('SELECT status_before_removal FROM h2_memberships');
  assert.ok(rows.length > 0 && rows.every(row => row.status_before_removal === (legacy ? null : 'active')));
  await query("UPDATE h2_memberships SET status_before_removal = 'invited'");
  await assert.rejects(migrate(), { code: 'MIGRATION_PRESERVATION_FAILED' });

  await restoreServerless(f.target, snapshot, registry, 'sqlite');
  const restored = await f.target.transaction(c => c.query('SELECT status, status_before_removal FROM h2_memberships'));
  assert.equal(restored.length, rows.length);
  assert.ok(restored.every(row => row.status === 'removed' && row.status_before_removal === null));
});
test('registered migration preserves populated requests and tenants from before discovery capture', async t => {
  const f = await fixture(t);
  const request = await storeAccessRequest(f.db, { name: 'Legacy', email: 'legacy@example.test', now: Date.now() });
  await f.db.transaction(async c => {
    for (const table of ['h8_access_requests', 'h1_tenants']) {
      await c.query(`ALTER TABLE ${table} DROP COLUMN hear_about`);
      await c.query(`ALTER TABLE ${table} DROP COLUMN hear_about_prompt`);
    }
    for (const col of ['notified_at', 'notify_claim_token', 'notify_claim_expires_at']) await c.query(`ALTER TABLE h8_access_requests DROP COLUMN ${col}`);
  });
  const snapshot = await snapshotServerless(f.db, 'test', randomUUID(), Date.now()+3600000, ['a'.repeat(32)], 'sqlite');
  const registry = { ...f.registry, epoch: 1, backups: { [snapshot.id]: checksum(snapshot) } };
  const { migrateRegistered } = await import('../dist/serverless-backup.js'), operation = randomUUID();
  const migrate = () => migrateRegistered(f.db, f.env, snapshot, registry, operation, 'sqlite');
  assert.equal((await migrate()).replayed, false);
  assert.equal((await migrate()).replayed, true);
  assert.deepEqual(await listAccessRequests(f.db), [request]);
  await f.db.transaction(c => c.query("UPDATE h8_access_requests SET hear_about = 'other' WHERE id = ?", [request.id]));
  await assert.rejects(migrate, { code: 'MIGRATION_PRESERVATION_FAILED' });
});

test('serverless recovery rejects later tenant deletion, retired keys, missing registration/history and stale epochs before target writes',async t=>{
 const f=await fixture(t);
 for(const patch of [{deletedTenants:['tenant-one']},{retiredKeyVersions:['a'.repeat(32)]},{backups:{}},{completeThroughEpoch:0},{epoch:1},{fence:-1}]) {
  await assert.rejects(restoreServerless(f.target,f.snapshot,{...f.registry,...patch},'sqlite'));
  assert.equal((await f.target.transaction(c=>c.query('SELECT * FROM h1_tenants'))).length,0);
 }
 assert.throws(()=>validateRecovery({...f.snapshot,tables:{...f.snapshot.tables,foreign:[]}},f.registry));
});
test('serverless recovery rolls back imported rows and holds the target when a late fence write fails',async t=>{
 const f=await fixture(t),db={transaction:work=>f.target.transaction(c=>work({query:(s,v)=>{if(s.startsWith('UPDATE sr_claim'))throw Error('injected fence failure');return c.query(s,v);}}))};
 await assert.rejects(restoreServerless(db,f.snapshot,f.registry,'sqlite'),/injected fence failure/);
 assert.equal((await f.target.transaction(c=>c.query('SELECT * FROM h1_tenants'))).length,0);
 assert.equal((await f.target.transaction(c=>c.query('SELECT * FROM sr_control')))[0].epoch,1);
});

test('serverless restore advances a retained real claim beyond its independent fence high-water mark',async t=>{
 const f=await fixture(t);const {DurableCoordinator}=await import('../dist/coordination.js');
 await f.open();const coordinator=new DurableCoordinator(f.db,f.metadata,'test','sqlite');
 const input=await f.input(0,true);input.claim={kind:'source',id:f.uploaded[0].id,expectedVersion:1};
 const handle=await coordinator.admit(f.contexts[0],input);await coordinator.release(handle);
 await f.db.transaction(c=>c.query("UPDATE sr_control SET state='maintenance'"));
 const snapshot=await snapshotServerless(f.db,'test',randomUUID(),Date.now()+3600000,['a'.repeat(32)],'sqlite');
 const registry={...f.registry,fence:27,backups:{[snapshot.id]:checksum(snapshot)}};
 await restoreServerless(f.target,snapshot,registry,'sqlite');
 const claims=await f.target.transaction(c=>c.query('SELECT * FROM sr_claim'));assert.equal(claims.length,1);assert.equal(claims[0].fence,28);assert.equal(claims[0].attempt_id,null);
 await assert.rejects(new DurableCoordinator(f.target,f.metadata,'test','sqlite').renew(handle));
});

test('serverless backup pins actual nonempty object versions and restores the exact inventory',async t=>{
 const f=await fixture(t);await f.open();
 const {DurableDispatch}=await import('../dist/dispatch.js'),{ObjectLedger}=await import('../dist/object-ledger.js');
 const context=await f.metadata.authenticate(null,async()=>({namespaceId:'one',userId:'admin'}));
 const dispatch=new DurableDispatch(f.db,f.metadata,'test',{recover:async()=>{},dispatch:async()=>{}},'sqlite'),ledger=new ObjectLedger(f.metadata,'test');
 const digest=Buffer.alloc(32,1).toString('base64'),plan=ledger.plan(context,{capacityBytes:128,purpose:'raw-upload',mediaType:'text/csv',checksum:digest});
 const revisions=await f.metadata.revisions(context),handle=await dispatch.prepare(context,{kind:'upload-reserve',revisions,requestDigest:'a'.repeat(64),idempotencyKey:randomUUID()});
 await dispatch.commit(handle,async(c,now)=>{await ledger.reserve(c,context,revisions,handle.intentId,[plan],now,now+60000);await ledger.bind(c,context,plan.id,{version:'exact-version',bytes:32,checksum:digest});return {receipt:{id:plan.id,revision:1},events:[]};});
 await f.db.transaction(c=>c.query("UPDATE sr_control SET state='maintenance'"));
 const expires=Date.now()+3600000,snapshot=await snapshotServerless(f.db,'test',randomUUID(),expires,['a'.repeat(32)],'sqlite');
 assert.deepEqual(snapshot.objects,[{key:plan.key,version:'exact-version',checksum:digest,bytes:32}]);
 assert.equal(snapshot.tables.sr_object_pin[0].expires_at,expires);
 const registry={...f.registry,backups:{[snapshot.id]:checksum(snapshot)}};await restoreServerless(f.target,snapshot,registry,'sqlite');
 const row=(await f.target.transaction(c=>c.query('SELECT * FROM sr_object')))[0];assert.equal(row.object_version,'exact-version');assert.equal(row.checksum,digest);
});

test('registered migration preserves retained metadata and receipts, and refuses post-backup writes',async t=>{
 const f=await fixture(t),{migrateRegistered}=await import('../dist/serverless-backup.js');
 const registry={...f.registry,epoch:1},operation=randomUUID();
 assert.equal((await migrateRegistered(f.db,f.env,f.snapshot,registry,operation,'sqlite')).replayed,false);
 assert.equal((await migrateRegistered(f.db,f.env,f.snapshot,registry,operation,'sqlite')).replayed,true);
 await f.db.transaction(c=>c.query("UPDATE h1_namespaces SET name='changed' WHERE namespace_id='one'"));
 await assert.rejects(migrateRegistered(f.db,f.env,f.snapshot,registry,randomUUID(),'sqlite'),{code:'MIGRATION_PRESERVATION_FAILED'});
 assert.equal((await f.db.transaction(c=>c.query('SELECT state FROM sr_control')))[0].state,'maintenance');
});
test('D-86 registered pre-authoring backups migrate and restore without losing legacy state or inventing receipts', async t => {
 const f=await fixture(t);
 await f.db.transaction(async c=>{
  await c.query('DROP TRIGGER sr_v1_erase');
  for(const table of ['sr_v1_rates','sr_v1_receipts','sr_v1_capacity','sr_v1_schema'])await c.query('DROP TABLE '+table);
 });
 const snapshot=await snapshotServerless(f.db,'test',randomUUID(),Date.now()+3600000,['a'.repeat(32)],'sqlite');
 assert.equal(Object.hasOwn(snapshot.tables,'sr_v1_schema'),false);
 const registry={...f.registry,epoch:1,backups:{[snapshot.id]:checksum(snapshot)}},operation=randomUUID();
 const {migrateRegistered}=await import('../dist/serverless-backup.js');
 assert.equal((await migrateRegistered(f.db,f.env,snapshot,registry,operation,'sqlite')).replayed,false);
 assert.equal((await migrateRegistered(f.db,f.env,snapshot,registry,operation,'sqlite')).replayed,true);
 await restoreServerless(f.target,snapshot,{...registry,epoch:2},'sqlite');
 assert.deepEqual(await f.target.transaction(c=>c.query('SELECT * FROM sr_v1_receipts')),[]);
 assert.equal((await f.target.transaction(c=>c.query('SELECT * FROM sr_v1_capacity')))[0].entries,0);
});

test('fixed backup plans reject a production restore target, expired plans and resource overrides before AWS',async()=>{
 const {backupPlan}=await import('../dist/serverless-backup-lambda.js');
 const env={OPENSIGHT_DEPLOYMENT:'synthetic',OPENSIGHT_DB_NAME:'os_restore_test'};
 const p={version:1,operationId:randomUUID(),deployment:'synthetic',mode:'restore',backupId:randomUUID(),sourceDatabase:'source',targetDatabase:'os_restore_test',expiresAt:Date.now()+3600000,epoch:2,keyVersions:['a'.repeat(32)],snapshotVersion:'exact-version',snapshotDigest:'b'.repeat(64)};
 assert.equal(backupPlan(p,env).mode,'restore');
 for(const patch of [{sourceDatabase:'os_restore_test'},{targetDatabase:'production'},{expiresAt:Date.now()-1},{epoch:1},{snapshotVersion:null},{sql:'SELECT 1'},{mode:'reopen'}])assert.throws(()=>backupPlan({...p,...patch},env));
});

test('Issue #146: registered pre-naming backups migrate idempotently and restore with NULL labels', async t => {
 const f=await fixture(t);
 // Reconstruct a pre-naming database through a separate owner connection;
 // foreign keys are disabled only while restoring this historical schema.
 const legacy=new DatabaseSync(f.path);
 try { legacy.exec(`PRAGMA foreign_keys=OFF; BEGIN;
  DROP TABLE h2_login_selections;
  CREATE TABLE legacy_tenants (tenant_id TEXT PRIMARY KEY,state TEXT NOT NULL,version INTEGER NOT NULL,tombstone TEXT,placement TEXT,limit_policy TEXT);
  INSERT INTO legacy_tenants SELECT tenant_id,state,version,tombstone,placement,limit_policy FROM h1_tenants;
  DROP TABLE h1_tenants;
  ALTER TABLE legacy_tenants RENAME TO h1_tenants;
  COMMIT;`); } finally { legacy.close(); }
 const snapshot=await snapshotServerless(f.db,'test',randomUUID(),Date.now()+3600000,['a'.repeat(32)],'sqlite');
 assert.equal('h2_login_selections' in snapshot.tables,false);
 assert.ok(snapshot.tables.h1_tenants.every(row=>!('display_name' in row)));
 const registry={...f.registry,epoch:1,backups:{[snapshot.id]:checksum(snapshot)}};
 const {migrateRegistered}=await import('../dist/serverless-backup.js'),id=randomUUID();
 assert.equal((await migrateRegistered(f.db,f.env,snapshot,registry,id,'sqlite')).replayed,false);
 assert.equal((await migrateRegistered(f.db,f.env,snapshot,registry,id,'sqlite')).replayed,true);
 assert.ok((await f.db.transaction(c=>c.query('SELECT display_name,slug FROM h1_tenants'))).every(row=>row.display_name===null&&row.slug===null));
 await restoreServerless(f.target,snapshot,{...registry,epoch:2},'sqlite');
 assert.ok((await f.target.transaction(c=>c.query('SELECT display_name,slug FROM h1_tenants'))).every(row=>row.display_name===null&&row.slug===null));
});

test('Issue #138: pending AI warnings survive registered migration and held backup restore', async t => {
 const f=await fixture(t),scope={tenantId:'tenant-one',namespaceId:'one'};
 const config={defaults:{apiCalls:1000,storageBytes:100000,computeAttempts:100,aiSpendCapCents:100,aiCostCentsPerMillionTokens:1000000},tenants:{}};
 const clock=()=>Date.UTC(2026,9,3),usage=new HostedUsage(f.db,config,clock);
 await f.db.transaction(c=>c.query(`CREATE TRIGGER fail_ai_audit BEFORE INSERT ON h8_audit WHEN NEW.action='ai.spend.warning'
  BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`));
 assert.equal((await usage.recordAiUsage(scope,80,true)).warned,false);
 await f.db.transaction(c=>c.query('DROP TRIGGER fail_ai_audit'));
 const snapshot=await snapshotServerless(f.db,'test',randomUUID(),Date.now()+3600000,['a'.repeat(32)],'sqlite');
 assert.equal(snapshot.tables.h8_ai_warnings.length,1);
 assert.equal(snapshot.tables.h8_ai_warnings[0].delivered_at,null);
 const registry={...f.registry,backups:{[snapshot.id]:checksum(snapshot)}};
 const {migrateRegistered}=await import('../dist/serverless-backup.js'),operation=randomUUID();
 assert.equal((await migrateRegistered(f.db,f.env,snapshot,{...registry,epoch:1},operation,'sqlite')).replayed,false);
 assert.equal((await migrateRegistered(f.db,f.env,snapshot,{...registry,epoch:1},operation,'sqlite')).replayed,true);
 await restoreServerless(f.target,snapshot,registry,'sqlite');
 assert.deepEqual(await f.target.transaction(c=>c.query('SELECT * FROM h8_ai_warnings')),snapshot.tables.h8_ai_warnings);
 await f.target.transaction(c=>c.query("UPDATE h1_tenants SET state='active' WHERE tenant_id=?",[scope.tenantId]));
 const restored=new HostedUsage(f.target,config,clock);
 await restored.checkAiSpend(scope); await restored.checkAiSpend(scope);
 const entries=(await readOperatorAudit(f.target)).filter(e=>e.action==='ai.spend.warning');
 assert.equal(entries.length,1); assert.equal(entries[0].detail.spendCents,80); assert.equal(entries[0].detail.estimated,true);
});

test('Issue #138: pre-warning backups migrate idempotently and restore without inventing warning intents', async t => {
 const f=await fixture(t);
 await f.db.transaction(c=>c.query('DROP TABLE h8_ai_warnings'));
 const snapshot=await snapshotServerless(f.db,'test',randomUUID(),Date.now()+3600000,['a'.repeat(32)],'sqlite');
 assert.equal('h8_ai_warnings' in snapshot.tables,false);
 const registry={...f.registry,epoch:1,backups:{[snapshot.id]:checksum(snapshot)}};
 const {migrateRegistered}=await import('../dist/serverless-backup.js'),operation=randomUUID();
 assert.equal((await migrateRegistered(f.db,f.env,snapshot,registry,operation,'sqlite')).replayed,false);
 assert.equal((await migrateRegistered(f.db,f.env,snapshot,registry,operation,'sqlite')).replayed,true);
 assert.deepEqual(await f.db.transaction(c=>c.query('SELECT * FROM h8_ai_warnings')),[]);
 await restoreServerless(f.target,snapshot,{...registry,epoch:2},'sqlite');
 assert.deepEqual(await f.target.transaction(c=>c.query('SELECT * FROM h8_ai_warnings')),[]);
});

test('Issue #137: registered backups preserve analytics events and tenant off switches', async t => {
 const f = await fixture(t);
 await f.db.transaction(async c => {
  await c.query("INSERT INTO analytics_settings VALUES ('tenant-one','one',0)");
  await c.query("INSERT INTO analytics_events (event_id,tenant_id,namespace_id,event_name,props,created_at) VALUES ('synthetic-event','tenant-one','one','ask_o_asked','{\"count\":1}','2026-10-26T00:00:00.000Z')");
 });
 const snapshot = await snapshotServerless(f.db, 'test', randomUUID(), Date.now()+3600000, ['a'.repeat(32)], 'sqlite');
 await restoreServerless(f.target, snapshot, { ...f.registry, backups: { [snapshot.id]: checksum(snapshot) } }, 'sqlite');
 for (const table of ['analytics_events', 'analytics_settings']) assert.deepEqual(await f.target.transaction(c => c.query(`SELECT * FROM ${table}`)), snapshot.tables[table]);
});
test('Issue #137: pre-analytics backups upgrade and restore without invented events or overrides', async t => {
 const f = await fixture(t), { migrateRegistered } = await import('../dist/serverless-backup.js');
 await f.db.transaction(async c => { await c.query('DROP TABLE analytics_events'); await c.query('DROP TABLE analytics_settings'); });
 const snapshot = await snapshotServerless(f.db, 'test', randomUUID(), Date.now()+3600000, ['a'.repeat(32)], 'sqlite');
 const registry = { ...f.registry, backups: { [snapshot.id]: checksum(snapshot) } };
 await restoreServerless(f.target, snapshot, registry, 'sqlite');
 const operation = randomUUID();
 await migrateRegistered(f.db, f.env, snapshot, { ...registry, epoch: 1 }, operation, 'sqlite');
 assert.equal((await migrateRegistered(f.db, f.env, snapshot, { ...registry, epoch: 1 }, operation, 'sqlite')).replayed, true);
 for (const db of [f.db, f.target]) for (const table of ['analytics_events', 'analytics_settings']) assert.deepEqual(await db.transaction(c => c.query(`SELECT * FROM ${table}`)), []);
});
test('Issue #175: pre-outbox analytics backups migrate, replay and restore with pending delivery', async t => {
 const f = await fixture(t), { migrateRegistered } = await import('../dist/serverless-backup.js');
 await f.db.transaction(async c => {
  await c.query('ALTER TABLE analytics_events DROP COLUMN delivered_at');
  await c.query('ALTER TABLE analytics_events DROP COLUMN quarantine_reason');
  await c.query("INSERT INTO analytics_events VALUES ('legacy-event','tenant-one','one','ask_o_asked','{\"count\":1}','2026-10-26T00:00:00.000Z')");
 });
 const snapshot = await snapshotServerless(f.db, 'test', randomUUID(), Date.now()+3600000, ['a'.repeat(32)], 'sqlite');
 const registry = { ...f.registry, epoch: 1, backups: { [snapshot.id]: checksum(snapshot) } }, operation = randomUUID();
 assert.equal((await migrateRegistered(f.db, f.env, snapshot, registry, operation, 'sqlite')).replayed, false);
 assert.equal((await migrateRegistered(f.db, f.env, snapshot, registry, operation, 'sqlite')).replayed, true);
 await restoreServerless(f.target, snapshot, { ...registry, epoch: 2 }, 'sqlite');
 for (const db of [f.db, f.target]) assert.deepEqual((await db.transaction(c => c.query('SELECT * FROM analytics_events'))).map(row => ({ ...row })),
  snapshot.tables.analytics_events.map(row => ({ ...row, delivered_at: null, quarantine_reason: null })));
 await f.db.transaction(c => c.query("UPDATE analytics_events SET delivered_at = '2026-11-01T00:00:00.000Z'"));
 await assert.rejects(migrateRegistered(f.db, f.env, snapshot, registry, operation, 'sqlite'), { code: 'MIGRATION_PRESERVATION_FAILED' });
});

test('Ideas survive backup/restore and registered pre-Ideas migrations preserve existing data', async t => {
 const { listIdeas } = await import('../dist/ideas.js');
 const f = await fixture(t);
 await f.db.transaction(c => c.query(`INSERT INTO h8_ideas
   (id,tenant_id,namespace_id,user_id,title,description,surface,product_version,status,created_at,updated_at)
   VALUES ('synthetic-idea','tenant-one','one','admin','Improve data','More context','data-empty','0.0.0','received','2026-11-01','2026-11-01')`));
 const saved = await listIdeas(f.db);
 const snapshot = await snapshotServerless(f.db, 'test', randomUUID(), Date.now()+3600000, ['a'.repeat(32)], 'sqlite');
 await restoreServerless(f.target, snapshot, { ...f.registry, backups: { [snapshot.id]: checksum(snapshot) } }, 'sqlite');
 assert.deepEqual(await listIdeas(f.target), saved);
 const legacy = await fixture(t);
 await legacy.db.transaction(c => c.query('DROP TABLE h8_ideas'));
 const old = await snapshotServerless(legacy.db, 'test', randomUUID(), Date.now()+3600000, ['a'.repeat(32)], 'sqlite');
 assert.equal(Object.hasOwn(old.tables, 'h8_ideas'), false);
 await restoreServerless(legacy.target, old, { ...legacy.registry, backups: { [old.id]: checksum(old) } }, 'sqlite');
 assert.deepEqual(await listIdeas(legacy.target), []);
 const { migrateRegistered } = await import('../dist/serverless-backup.js');
 const registry = { ...legacy.registry, epoch: 1, backups: { [old.id]: checksum(old) } }, operation = randomUUID();
 assert.equal((await migrateRegistered(legacy.db, legacy.env, old, registry, operation, 'sqlite')).replayed, false);
 assert.equal((await migrateRegistered(legacy.db, legacy.env, old, registry, operation, 'sqlite')).replayed, true);
 assert.deepEqual(await listIdeas(legacy.db), []);
});

test('#229 serverless backups preserve answer receipts and migrate pre-receipt inventories', async t => {
 const { HostedAIReceipts, aiReceiptTables } = await import('../dist/hosted-ai-receipts.js');
 const f = await fixture(t), context = { tenantId: 'tenant-one', namespaceId: 'one', userId: 'admin' };
 await new HostedAIReceipts(f.db).run(context, '/api/o/generate', 'answer', 'hash', async a => { await a.pending({ question: 'sum revenue' }, 1, true, { authorization: 1, policy: 1, configuration: 1 }); await a.committed(); });
 const snapshot = await snapshotServerless(f.db, 'test', randomUUID(), Date.now()+3600000, ['a'.repeat(32)], 'sqlite');
 const registry = { ...f.registry, backups: { [snapshot.id]: checksum(snapshot) } };
 await restoreServerless(f.target, snapshot, registry, 'sqlite');
 assert.deepEqual(await f.target.transaction(c => c.query('SELECT * FROM ai_answer_receipts')), snapshot.tables.ai_answer_receipts);
 const legacy = await fixture(t);
 await legacy.db.transaction(async c => { for (const table of aiReceiptTables) await c.query(`DROP TABLE ${table}`); });
 const old = await snapshotServerless(legacy.db, 'test', randomUUID(), Date.now()+3600000, ['a'.repeat(32)], 'sqlite');
 assert.equal(Object.hasOwn(old.tables, 'ai_answer_receipts'), false);
 await restoreServerless(legacy.target, old, { ...legacy.registry, backups: { [old.id]: checksum(old) } }, 'sqlite');
 assert.deepEqual(await legacy.target.transaction(c => c.query('SELECT * FROM ai_answer_receipts')), []);
 const { migrateRegistered } = await import('../dist/serverless-backup.js');
 const oldRegistry = { ...legacy.registry, epoch: 1, backups: { [old.id]: checksum(old) } }, operation = randomUUID();
 assert.equal((await migrateRegistered(legacy.db, legacy.env, old, oldRegistry, operation, 'sqlite')).replayed, false);
 assert.equal((await migrateRegistered(legacy.db, legacy.env, old, oldRegistry, operation, 'sqlite')).replayed, true);
 for (const table of aiReceiptTables) assert.deepEqual(await legacy.db.transaction(c => c.query(`SELECT * FROM ${table}`)), []);
});

async function retainedLegacyDelivery(f) {
 await f.db.transaction(async c => {
  await c.query('ALTER TABLE h7_deliveries DROP COLUMN total_attempts');
  await c.query('ALTER TABLE h7_deliveries DROP COLUMN retry_sequences');
  await c.query('ALTER TABLE analytics_events DROP COLUMN quarantine_reason');
  await c.query("INSERT INTO h7_jobs (tenant_id,namespace_id,job_id,owner_id,version,spec,stopped) SELECT tenant_id,namespace_id,'retained-job',user_id,1,'{}',1 FROM h2_memberships WHERE user_id='admin' LIMIT 1");
  await c.query("INSERT INTO h7_occurrences (tenant_id,namespace_id,occurrence_id,job_id,owner_id,initiated_by,job_version,due,spec,revisions,state,created_at,finished_at) SELECT tenant_id,namespace_id,'retained-occurrence',job_id,owner_id,owner_id,1,'2026-11-01T00:00:00Z','{}','{}','succeeded','2026-11-01T00:00:00Z','2026-11-01T00:00:01Z' FROM h7_jobs");
  await c.query("INSERT INTO h7_deliveries (tenant_id,namespace_id,delivery_id,job_id,occurrence_id,recipient_id,state,attempts,next_attempt,sent_at) SELECT tenant_id,namespace_id,'retained-delivery',job_id,occurrence_id,owner_id,'sent',3,'2026-11-01T00:00:00Z','2026-11-01T00:00:01Z' FROM h7_occurrences");
 });
 return snapshotServerless(f.db,'test',randomUUID(),Date.now()+3600000,['a'.repeat(32)],'sqlite');
}
test('#514 job history upgrades and restores without requiring a retired local user', async t => {
  const f = await fixture(t);
  const { migrateRegistered } = await import('../dist/serverless-backup.js');
  // Model the old immediate membership references, including the old
  // counter order in databases upgraded from pre-retry-budget releases.
  await f.db.transaction(async c => {
    for (const table of ['h7_deliveries', 'h7_occurrences']) {
      const [row] = await c.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", [table]);
      await c.query('DROP TABLE ' + table);
      await c.query(row.sql.replace(/live_namespace_id TEXT GENERATED ALWAYS AS .*? STORED, /, '')
        .replaceAll('live_namespace_id', 'namespace_id'));
    }
  });
  const old = await retainedLegacyDelivery(f);
  assert.equal('live_namespace_id' in old.tables.h7_occurrences[0], false);
  const registry = { ...f.registry, epoch: old.epoch, backups: { [old.id]: checksum(old) } }, operation = randomUUID();
  await migrateRegistered(f.db, f.env, old, registry, operation, 'sqlite');
  assert.equal((await migrateRegistered(f.db, f.env, old, registry, operation, 'sqlite')).replayed, true);
  await f.db.transaction(async c => {
    await c.query("UPDATE h7_occurrences SET initiated_by = 'former'");
    await c.query("UPDATE h7_deliveries SET recipient_id = 'former'");
  });
  const snapshot = await snapshotServerless(f.db, 'test', randomUUID(), Date.now() + 3600000, ['a'.repeat(32)], 'sqlite');
  await restoreServerless(f.target, snapshot, { ...f.registry, backups: { [snapshot.id]: checksum(snapshot) } }, 'sqlite');
  for (const table of ['h7_occurrences', 'h7_deliveries']) {
    assert.deepEqual(await f.target.transaction(c => c.query('SELECT * FROM ' + table)), snapshot.tables[table]);
  }
  assert.equal(snapshot.tables.h7_deliveries[0].total_attempts, 3);
  assert.deepEqual(await f.target.transaction(c => c.query('PRAGMA foreign_key_check')), []);
});

test('D-96 registered retry migration backfills exact retained attempts and replays without changing counters',async t=>{
 const f=await fixture(t),snapshot=await retainedLegacyDelivery(f),{migrateRegistered}=await import('../dist/serverless-backup.js');
 assert.equal(snapshot.tables.h7_deliveries.length,1);
 const registry={...f.registry,epoch:snapshot.epoch,backups:{[snapshot.id]:checksum(snapshot)}},operation=randomUUID();
 assert.equal((await migrateRegistered(f.db,f.env,snapshot,registry,operation,'sqlite')).replayed,false);
 assert.equal((await migrateRegistered(f.db,f.env,snapshot,registry,operation,'sqlite')).replayed,true);
 assert.equal(checksum(await f.db.transaction(c=>c.query('SELECT * FROM h7_deliveries'))),checksum(snapshot.tables.h7_deliveries.map(r=>({...r,total_attempts:3,retry_sequences:0}))));
 await assert.rejects(f.db.transaction(c=>c.query('UPDATE h7_deliveries SET total_attempts=-1')));
 await f.db.transaction(c=>c.query('UPDATE h7_deliveries SET retry_sequences=1'));
 await assert.rejects(migrateRegistered(f.db,f.env,snapshot,registry,operation,'sqlite'),{code:'MIGRATION_PRESERVATION_FAILED'});
});
test('D-96 registered retry migration rolls back DDL and values if backfill drifts',async t=>{
 const f=await fixture(t),snapshot=await retainedLegacyDelivery(f),{migrateRegistered}=await import('../dist/serverless-backup.js');
 const registry={...f.registry,epoch:snapshot.epoch,backups:{[snapshot.id]:checksum(snapshot)}},operation=randomUUID();
 const injected={durable:true,transaction:work=>f.db.transaction(c=>work({query:async(sql,args)=>{
  const result=await c.query(sql,args);
  if(sql==='UPDATE h7_deliveries SET total_attempts = attempts WHERE total_attempts < attempts')await c.query('UPDATE h7_deliveries SET total_attempts=99');
  return result;
 }}))};
 await assert.rejects(migrateRegistered(injected,f.env,snapshot,registry,operation,'sqlite'),{code:'MIGRATION_PRESERVATION_FAILED'});
 assert.equal(checksum(await f.db.transaction(c=>c.query('SELECT * FROM h7_deliveries'))),checksum(snapshot.tables.h7_deliveries));
 assert.equal((await f.db.transaction(c=>c.query("PRAGMA table_info(analytics_events)"))).some(r=>r.name==='quarantine_reason'),false);
});

test('#332 MCP inventory recognizes pre-OAuth snapshots and rejects partial OAuth schemas', async () => {
  const { inventoryTables, snapshotInventory, currentInventory } = await import('../dist/serverless-backup-schema.js');
  const { mcpTables } = await import('../dist/mcp/schema.js');
  const { AUDIT_SCHEMA_VERSION, auditSchemaChecksum } = await import('../dist/operator-audit.js');
  const tables = Object.fromEntries(inventoryTables(currentInventory).map(name => [name, []]));
  tables.h8_audit_schema = [{ id: 1, version: AUDIT_SCHEMA_VERSION, checksum: auditSchemaChecksum }];
  assert.equal(snapshotInventory(tables), currentInventory);
  for (const table of mcpTables) delete tables[table];
  assert.equal(snapshotInventory(tables), currentInventory.replace('-mcp-v1', ''));
  tables.h2_mcp_clients = []; assert.throws(() => snapshotInventory(tables), { code: 'BACKUP_SCHEMA_INVALID' });
});

test('#332 registered pre-MCP migration creates empty OAuth stores and restore refuses existing registrations', async t => {
  const f = await fixture(t), { mcpTables } = await import('../dist/mcp/schema.js'), { migrateRegistered } = await import('../dist/serverless-backup.js');
  await f.db.transaction(async c => { for (const table of [...mcpTables].reverse()) await c.query(`DROP TABLE ${table}`); });
  const snapshot = await snapshotServerless(f.db, 'test', randomUUID(), Date.now() + 3600000, ['a'.repeat(32)], 'sqlite');
  const registry = { ...f.registry, epoch: 1, backups: { [snapshot.id]: checksum(snapshot) } }, operation = randomUUID();
  assert.equal((await migrateRegistered(f.db, f.env, snapshot, registry, operation, 'sqlite')).replayed, false);
  assert.equal((await migrateRegistered(f.db, f.env, snapshot, registry, operation, 'sqlite')).replayed, true);
  for (const table of mcpTables) assert.deepEqual(await f.db.transaction(c => c.query(`SELECT * FROM ${table}`)), []);
  await f.target.transaction(c => c.query('INSERT INTO h2_mcp_clients VALUES (?,?,?,?,?)', ['synthetic-client', 'Synthetic', '[]', 'opensight/mcp.read', 0]));
  await assert.rejects(restoreServerless(f.target, f.snapshot, f.registry, 'sqlite'), { code: 'RESTORE_TARGET_NOT_EMPTY' });
});


test('#282 refresh inventory recognizes pre-restore snapshots and migrates without resurrecting authority', async t => {
  const f = await fixture(t), { migrateRegistered } = await import('../dist/serverless-backup.js');
  const { snapshotInventory, currentInventory } = await import('../dist/serverless-backup-schema.js');
  await f.db.transaction(c => c.query('DROP TABLE h2_refresh_tokens'));
  const snapshot = await snapshotServerless(f.db, 'test', randomUUID(), Date.now() + 3600000, ['a'.repeat(32)], 'sqlite');
  assert.equal(snapshotInventory(snapshot.tables), currentInventory.replace('-refresh-v1', ''));
  const registry = { ...f.registry, epoch: 1, backups: { [snapshot.id]: checksum(snapshot) } }, operation = randomUUID();
  assert.equal((await migrateRegistered(f.db, f.env, snapshot, registry, operation, 'sqlite')).replayed, false);
  assert.equal((await migrateRegistered(f.db, f.env, snapshot, registry, operation, 'sqlite')).replayed, true);
  assert.deepEqual(await f.db.transaction(c => c.query('SELECT * FROM h2_refresh_tokens')), []);
  assert.equal((await restoreServerless(f.target, snapshot, { ...registry, epoch: 2 }, 'sqlite')).state, 'held');
  assert.deepEqual(await f.target.transaction(c => c.query('SELECT * FROM h2_refresh_tokens')), []);
});

test('registered migration accepts backups from before per-generation accounting (#361)', async t => {
  const f = await fixture(t);
  await f.db.transaction(c => c.query('DROP TABLE h1_retained_generations'));
  const snapshot = await snapshotServerless(f.db, 'test', randomUUID(), Date.now() + 3600000, ['a'.repeat(32)], 'sqlite');
  assert.equal(Object.hasOwn(snapshot.tables, 'h1_retained_generations'), false);
  const registry = { ...f.registry, epoch: snapshot.epoch, backups: { [snapshot.id]: checksum(snapshot) } };
  const { migrateRegistered } = await import('../dist/serverless-backup.js');
  const id = randomUUID();
  assert.equal((await migrateRegistered(f.db, f.env, snapshot, registry, id, 'sqlite')).replayed, false);
  assert.deepEqual(await f.db.transaction(c => c.query('SELECT * FROM h1_retained_generations')), []);
  assert.equal((await migrateRegistered(f.db, f.env, snapshot, registry, id, 'sqlite')).replayed, true);
});

test('#492 serverless migration preserves pending v1 URLs but restore never revives them', async t => {
  const { migrateRegistered } = await import('../dist/serverless-backup.js');
  for (const legacy of [false, true]) {
    const f = await fixture(t);
    if (legacy) await f.db.transaction(c => c.query('DROP TABLE h6_embed_urls'));
    else await f.db.transaction(c => c.query('INSERT INTO h6_embed_urls VALUES (?, ?)', ['a'.repeat(64), Math.floor(Date.now() / 1000) + 300]));
    const snapshot = await snapshotServerless(f.db, 'test', randomUUID(), Date.now() + 3600000, ['a'.repeat(32)], 'sqlite');
    assert.equal(snapshot.tables.h6_embed_urls?.length, legacy ? undefined : 1);
    const registry = { ...f.registry, backups: { [snapshot.id]: checksum(snapshot) } };
    await migrateRegistered(f.db, f.env, snapshot, { ...registry, epoch: 1 }, randomUUID(), 'sqlite');
    const pending = db => db.transaction(c => c.query('SELECT * FROM h6_embed_urls'));
    assert.deepEqual(await pending(f.db), snapshot.tables.h6_embed_urls ?? []);
    await restoreServerless(f.target, snapshot, registry, 'sqlite');
    assert.deepEqual(await pending(f.target), []);
  }
});

test('#465 serverless backup and registered migration preserve compute receipts and accept older inventories', async t => {
  const { migrateRegistered } = await import('../dist/serverless-backup.js');
  for (const legacy of [false, true]) {
    const f = await fixture(t);
    if (legacy) await f.db.transaction(c => c.query('DROP TABLE h8_compute_receipts'));
    else await new HostedUsage(f.db, f.entitlements).consume(f.metadata, f.contexts[0], 'computeAttempts', 'query');
    const snapshot = await snapshotServerless(f.db, 'test', randomUUID(), Date.now() + 3600000, ['a'.repeat(32)], 'sqlite');
    assert.equal(snapshot.tables.h8_compute_receipts?.length, legacy ? undefined : 1);
    const registry = { ...f.registry, backups: { [snapshot.id]: checksum(snapshot) } };
    await migrateRegistered(f.db, f.env, snapshot, { ...registry, epoch: 1 }, randomUUID(), 'sqlite');
    await restoreServerless(f.target, snapshot, registry, 'sqlite');
    for (const db of [f.db, f.target]) {
      const rows = await db.transaction(c => c.query('SELECT * FROM h8_compute_receipts'));
      assert.deepEqual(rows, snapshot.tables.h8_compute_receipts ?? []);
    }
  }
});

test('#505 registered migration and restore preserve bookmarks and support pre-bookmark snapshots', async t => {
  const { migrateRegistered } = await import('../dist/serverless-backup.js');
  for (const legacy of [false, true]) {
    const f = await fixture(t);
    if (legacy) await f.db.transaction(c => c.query('DROP TABLE h6_reader_bookmarks'));
    else await f.db.transaction(c => c.query("INSERT INTO h6_reader_bookmarks VALUES ('id','tenant-one','one','reader','asset','East','{}','start','start')"));
    const snapshot = await snapshotServerless(f.db, 'test', randomUUID(), Date.now() + 3600000, ['a'.repeat(32)], 'sqlite');
    assert.equal(snapshot.tables.h6_reader_bookmarks?.length, legacy ? undefined : 1);
    const registry = { ...f.registry, backups: { [snapshot.id]: checksum(snapshot) } };
    await migrateRegistered(f.db, f.env, snapshot, { ...registry, epoch: 1 }, randomUUID(), 'sqlite');
    await restoreServerless(f.target, snapshot, registry, 'sqlite');
    for (const db of [f.db, f.target]) {
      assert.deepEqual(await db.transaction(c => c.query('SELECT * FROM h6_reader_bookmarks')), snapshot.tables.h6_reader_bookmarks ?? []);
    }
  }
});

for (const legacy of [true, false]) test(`#514 registered migration and held restore preserve identity aliases (legacy=${legacy})`, async t => {
  const f = await fixture(t);
  const { migrateRegistered } = await import('../dist/serverless-backup.js');
  const query = sql => f.db.transaction(c => c.query(sql));
  const insert = "INSERT INTO h2_identity_aliases SELECT 'second@example.test', subject FROM h2_identities LIMIT 1";
  if (legacy) {
    await query('DROP TABLE h2_identity_aliases');
    await query('DROP INDEX h2_invitations_copy_token');
    await query('ALTER TABLE h2_invitations DROP COLUMN copy_token_hash');
    await query('ALTER TABLE h2_invitations DROP COLUMN invited_email');
    await query(`INSERT INTO h2_invitations (invitation_id,subject,tenant_id,token_hash,token_secret,expires_at)
      SELECT 'old',subject,tenant_id,'old-hash','',0 FROM h2_memberships LIMIT 1`);
  } else await query(insert);
  const snapshot = await snapshotServerless(f.db, 'test', randomUUID(), Date.now() + 3600000, ['a'.repeat(32)], 'sqlite');
  assert.equal(Object.hasOwn(snapshot.tables, 'h2_identity_aliases'), !legacy);
  const registry = { ...f.registry, backups: { [snapshot.id]: checksum(snapshot) } };
  const operation = randomUUID();
  const migrate = () => migrateRegistered(f.db, f.env, snapshot, { ...registry, epoch: 1 }, operation, 'sqlite');
  assert.equal((await migrate()).replayed, false);
  assert.equal((await migrate()).replayed, true);
  if (legacy) {
    const [upgraded] = await query("SELECT * FROM h2_invitations WHERE invitation_id = 'old'");
    assert.deepEqual({ ...upgraded }, { ...snapshot.tables.h2_invitations[0], invited_email: null, copy_token_hash: null });
  }
  await restoreServerless(f.target, snapshot, registry, 'sqlite');
  const aliases = 'SELECT * FROM h2_identity_aliases';
  assert.deepEqual(await query(aliases), snapshot.tables.h2_identity_aliases ?? []);
  assert.deepEqual(await f.target.transaction(c => c.query(aliases)), await query(aliases));
  await query(legacy ? insert : 'DELETE FROM h2_identity_aliases');
  await assert.rejects(migrate(), { code: 'MIGRATION_PRESERVATION_FAILED' });
});

for (const legacy of [true, false]) test(`#514 registered migration and held restore preserve merge history (legacy=${legacy})`, async t => {
  const f = await fixture(t);
  const { migrateRegistered } = await import('../dist/serverless-backup.js');
  const query = sql => f.db.transaction(c => c.query(sql));
  const insert = "INSERT INTO h2_identity_merges VALUES ('link','one','retired','one',NULL,1)";
  await query(legacy ? 'DROP TABLE h2_identity_merges' : insert);
  const snapshot = await snapshotServerless(f.db, 'test', randomUUID(), Date.now() + 3600000, ['a'.repeat(32)], 'sqlite');
  assert.equal(snapshot.tables.h2_identity_merges?.length, legacy ? undefined : 1);
  const registry = { ...f.registry, backups: { [snapshot.id]: checksum(snapshot) } }, operation = randomUUID();
  const migrate = () => migrateRegistered(f.db, f.env, snapshot, { ...registry, epoch: 1 }, operation, 'sqlite');
  assert.equal((await migrate()).replayed, false);
  assert.equal((await migrate()).replayed, true);
  await restoreServerless(f.target, snapshot, registry, 'sqlite');
  for (const db of [f.db, f.target]) {
    assert.deepEqual(await db.transaction(c => c.query('SELECT * FROM h2_identity_merges')), snapshot.tables.h2_identity_merges ?? []);
  }
  await query(legacy ? insert : 'DELETE FROM h2_identity_merges');
  await assert.rejects(migrate(), { code: 'MIGRATION_PRESERVATION_FAILED' });
});

for (const legacy of [true, false]) test(`#514 reset requirements survive migration, replay and held restore (legacy=${legacy})`, async t => {
  const f = await fixture(t), operation = randomUUID();
  const { migrateRegistered } = await import('../dist/serverless-backup.js');
  const query = sql => f.db.transaction(c => c.query(sql));
  const capture = () => snapshotServerless(f.db, 'test', randomUUID(), Date.now() + 3600000, ['a'.repeat(32)], 'sqlite');
  if (legacy) {
    await query('ALTER TABLE h2_memberships DROP COLUMN reset_pending');
    await assert.rejects(capture(), { code: 'BACKUP_SCHEMA_INVALID' });
    await query('ALTER TABLE h2_identities DROP COLUMN reset_id');
  } else {
    await query("UPDATE h2_identities SET reset_id = 'pending'");
    await query('UPDATE h2_memberships SET reset_pending = 1');
  }
  const snapshot = await capture(), registry = { ...f.registry, backups: { [snapshot.id]: checksum(snapshot) } };
  const run = () => migrateRegistered(f.db, f.env, snapshot, { ...registry, epoch: 1 }, operation, 'sqlite');
  assert.equal((await run()).replayed, false);
  assert.equal((await run()).replayed, true);
  await restoreServerless(f.target, snapshot, registry, 'sqlite');
  for (const db of [f.db, f.target]) {
    const rows = await db.transaction(c => c.query('SELECT reset_id, reset_pending FROM h2_identities JOIN h2_memberships USING(subject)'));
    assert.ok(rows.length > 0);
    assert.ok(rows.every(r => legacy ? r.reset_id === null && r.reset_pending === 0 : r.reset_id && r.reset_pending === 1));
    if (!legacy) assert.equal(rows[0].reset_id === 'pending', db === f.db);
  }
  await query('UPDATE h2_memberships SET reset_pending = 1 - reset_pending');
  await assert.rejects(run(), { code: 'MIGRATION_PRESERVATION_FAILED' });
});

test('#582 anonymous reports, dedupe and switches survive backup, including upgrade from a pre-report deployment', async t => {
  const { ErrorReports, errorReportTables } = await import('../dist/error-reports.js');
  for (const legacy of [true, false]) {
    const f = await fixture(t);
    if (legacy) await f.db.transaction(async c => { for (const table of errorReportTables) await c.query('DROP TABLE ' + table); });
    else {
      const service = new ErrorReports(f.db, Buffer.alloc(32));
      await service.configure('tenant-one', false);
      await service.submit('tenant-one', { automatic: false, errorCode: 'MANUAL_REPORT' });
    }
    const snapshot = await snapshotServerless(f.db, 'test', randomUUID(), Date.now() + 3600000, ['a'.repeat(32)], 'sqlite');
    const registry = { ...f.registry, backups: { [snapshot.id]: checksum(snapshot) } };
    await restoreServerless(f.target, snapshot, registry, 'sqlite');
    for (const table of errorReportTables)
      assert.deepEqual(await f.target.transaction(c => c.query('SELECT * FROM ' + table)), snapshot.tables[table] ?? []);
    if (legacy) {
      const { migrateRegistered } = await import('../dist/serverless-backup.js');
      await migrateRegistered(f.db, f.env, snapshot, { ...registry, epoch: 1 }, randomUUID(), 'sqlite');
      for (const table of errorReportTables) assert.deepEqual(await f.db.transaction(c => c.query('SELECT * FROM ' + table)), []);
    }
  }
});
