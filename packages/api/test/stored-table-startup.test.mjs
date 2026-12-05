import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHostedApiServer, drainHostedServer } from '../dist/hosted-server.js';
import { PostgresMetadataDatabase } from '../dist/metadata-db.js';
import { StoredTableFiles } from '../dist/stored-tables.js';
import { BlazeTable, blazeLimits } from '../dist/blaze.js';
import { resourceBytes } from '../dist/hosted-usage.js';
import { StubMailTransport } from '../dist/mail.js';
import { h8Fixture } from './h8-helpers.mjs';

const columns = [{ name: 'id', type: 'INTEGER' }];
const exists = async path => { try { await stat(path); return true; } catch { return false; } };
const fileFor = (root, key, generation) => join(root, createHash('sha256').update(key).digest('hex'), `${generation}.parquet`);

/** A pg Pool stand-in backed by the fixture's SQLite file. The tenant
 * database built on it is the real reference adapter
 * (PostgresMetadataDatabase with the restricted tenant role), so an
 * unscoped transaction throws TENANT_CONTEXT_REQUIRED exactly as the
 * reference PostgreSQL deployment does (#355). Non-control statements are
 * translated from $n placeholders and run against the backing file. */
function referenceTenantDatabase(path) {
  const backing = new DatabaseSync(path);
  const pool = {
    async connect() {
      let scope;
      return {
        async query(sql, values = []) {
          if (sql === 'RESET ALL' || sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
          if (sql.includes('pg_roles')) return { rows: [] };
          if (sql.includes('set_config')) { scope = values; return { rows: [{}] }; }
          const rows = backing.prepare(sql.replace(/\$\d+/g, '?')).all(...values);
          // Emulate RLS: a scoped tenant connection only ever sees its own
          // scope's rows, whatever the statement asked for.
          if (scope && sql.startsWith('SELECT') && /FROM h1_(resources|retained_generations)/.test(sql)) {
            assert.deepEqual(values.slice(0, 2), scope);
            return { rows: rows.filter(r => (!('tenant_id' in r) || r.tenant_id === scope[0]) && (!('namespace_id' in r) || r.namespace_id === scope[1])) };
          }
          return { rows };
        },
        release() {},
      };
    },
  };
  return new PostgresMetadataDatabase(pool, true);
}

async function writeGeneration(files, key, rows) {
  const limits = blazeLimits(), table = new BlazeTable(limits);
  table.start(columns);
  for (const row of rows) table.row([row]);
  return files.write(key, table, 'stamp', limits.datasetBytes + 1024 * 1024);
}

async function startupFixture(t, body) {
  const f = await h8Fixture(t);
  const root = await mkdtemp(join(tmpdir(), 'stored-startup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = new StoredTableFiles(root);
  const key = JSON.stringify(['tenant-one', 'one', 'admin', 'prep', 'ds-one']);
  const retained = await writeGeneration(files, key, [1]);
  const keyTwo = JSON.stringify(['tenant-two', 'two', 'admin', 'prep', 'ds-two']);
  const retainedTwo = await writeGeneration(files, keyTwo, [3]);
  const orphan = await writeGeneration(files, 'deleted-dataset', [2]);
  await f.db.transaction(async c => {
    await c.query(
      "INSERT INTO h1_resources (tenant_id, namespace_id, kind, owner_id, resource_id, body, version) VALUES ('tenant-one', 'one', 'prepared-dataset', 'admin', 'ds-one', ?, 1)",
      [body ?? JSON.stringify({ materialization: { generation: retained.generation } })]);
    await c.query(
      "INSERT INTO h1_resources (tenant_id, namespace_id, kind, owner_id, resource_id, body, version) VALUES ('tenant-two', 'two', 'prepared-dataset', 'admin', 'ds-two', ?, 1)",
      [JSON.stringify({ materialization: { generation: retainedTwo.generation } })]);
  });
  const tenant = referenceTenantDatabase(f.path);
  const env = { ...f.env, OPENSIGHT_STORED_TABLES_PATH: root };
  const start = () => createHostedApiServer({ membershipDatabase: f.db, tenantDatabase: tenant, env,
    mailTransport: new StubMailTransport(),
    security: { authenticate: async req => req.headers.authorization === 'one' ? { namespaceId: 'one', userId: 'admin' } : undefined } });
  return { start, root, key, retained, keyTwo, retainedTwo, orphan, files, db: f.db };
}

test('Issue #355 startup with the reference tenant adapter sweeps orphans and keeps retained generations in every scope', async t => {
  const { start, root, key, retained, keyTwo, retainedTwo, orphan } = await startupFixture(t);
  const server = await start();
  t.after(() => drainHostedServer(server));
  assert.equal(await exists(fileFor(root, key, retained.generation)), true);
  assert.equal(await exists(fileFor(root, keyTwo, retainedTwo.generation)), true);
  assert.equal(await exists(fileFor(root, 'deleted-dataset', orphan.generation)), false);
});

test('Issue #355 a double-encoded prepared-dataset body fails startup closed and sweeps nothing', async t => {
  const { start, root, key, retained, orphan } = await startupFixture(t, JSON.stringify(JSON.stringify({ materialization: { generation: 'x' } })));
  await assert.rejects(start(), { code: 'STORED_TABLE_INVENTORY_INCOMPLETE' });
  assert.equal(await exists(fileFor(root, key, retained.generation)), true);
  assert.equal(await exists(fileFor(root, 'deleted-dataset', orphan.generation)), true);
});

test('Issue #355 an unreadable prepared-dataset body fails startup closed and sweeps nothing', async t => {
  const { start, root, key, retained, orphan } = await startupFixture(t, 'not-json');
  await assert.rejects(start(), { code: 'STORED_TABLE_INVENTORY_INCOMPLETE' });
  assert.equal(await exists(fileFor(root, key, retained.generation)), true);
  assert.equal(await exists(fileFor(root, 'deleted-dataset', orphan.generation)), true);
});

test('Issue #421 a damaged generation pointer fails startup closed and sweeps nothing', async t => {
  const { start, root, key, retained, orphan } = await startupFixture(t, JSON.stringify({ materialization: { generation: 'bogus' } }));
  await assert.rejects(start(), { code: 'STORED_TABLE_INVENTORY_INCOMPLETE' });
  assert.equal(await exists(fileFor(root, key, retained.generation)), true);
  assert.equal(await exists(fileFor(root, 'deleted-dataset', orphan.generation)), true);
});

test('Issue #421 a pointer to a missing generation file fails startup closed and sweeps nothing', async t => {
  const missing = '123e4567-e89b-42d3-a456-426614174000';
  const { start, root, key, retained, orphan } = await startupFixture(t, JSON.stringify({ materialization: { generation: missing } }));
  await assert.rejects(start(), { code: 'STORED_TABLE_INVENTORY_INCOMPLETE' });
  assert.equal(await exists(fileFor(root, key, retained.generation)), true);
  assert.equal(await exists(fileFor(root, 'deleted-dataset', orphan.generation)), true);
});

test('Issue #421 a damaged pointer in a later scope fails startup closed and sweeps nothing', async t => {
  const { start, root, key, retained, keyTwo, retainedTwo, orphan, db } = await startupFixture(t);
  await db.transaction(async c => {
    await c.query("UPDATE h1_resources SET body = ? WHERE tenant_id = 'tenant-two' AND resource_id = 'ds-two'",
      [JSON.stringify({ materialization: { generation: 'bogus' } })]);
  });
  await assert.rejects(start(), { code: 'STORED_TABLE_INVENTORY_INCOMPLETE' });
  assert.equal(await exists(fileFor(root, key, retained.generation)), true);
  assert.equal(await exists(fileFor(root, keyTwo, retainedTwo.generation)), true);
  assert.equal(await exists(fileFor(root, 'deleted-dataset', orphan.generation)), true);
});

test('startup settles journaled generations, already missing files and legacy publish reservations (#361)', async t => {
  const { start, root, key, retained: current, files, db } = await startupFixture(t);
  const retired = await writeGeneration(files, key, [7]);
  files.readers.set(key, 1); // the old process exits while holding this lease
  assert.equal(await files.remove(key, retired), false);
  const scope = { tenantId: 'tenant-one', namespaceId: 'one' };
  const usage = () => db.transaction(c => resourceBytes(c, scope));
  await db.transaction(async c => {
    await c.query("UPDATE h1_resources SET body = ? WHERE tenant_id = ? AND resource_id = 'ds-one'",
      [JSON.stringify({ materialization: current, storedReservationBytes: 9 }), scope.tenantId]);
    for (const [id, generation, bytes] of [
      ['ds-one', retired.generation, retired.bytes], // journal and file both survive
      ['deleted-dataset', retired.generation, 42], // its directory and recipe are already gone
      ['ds-one', current.generation, current.bytes], // a duplicate pointer must never be billed twice
    ]) await c.query('INSERT INTO h1_retained_generations VALUES (?,?,?,?,?,?)', [scope.tenantId, scope.namespaceId, 'admin', id, generation, bytes]);
  });
  const before = await usage();
  const server = await start(); t.after(() => drainHostedServer(server));
  assert.equal(await usage(), before - retired.bytes - 42 - 9);
  assert.deepEqual(await db.transaction(c => c.query('SELECT generation FROM h1_retained_generations')), []);
  assert.equal(await exists(fileFor(root, key, retired.generation)), false);
  assert.equal(await exists(fileFor(root, key, current.generation)), true);
});
