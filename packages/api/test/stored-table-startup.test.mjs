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
      return {
        async query(sql, values = []) {
          if (sql === 'RESET ALL' || sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
          if (sql.includes('pg_roles')) return { rows: [] };
          if (sql.includes('set_config')) return { rows: [{}] };
          return { rows: backing.prepare(sql.replace(/\$\d+/g, '?')).all(...values) };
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
  const orphan = await writeGeneration(files, 'deleted-dataset', [2]);
  await f.db.transaction(c => c.query(
    "INSERT INTO h1_resources (tenant_id, namespace_id, kind, owner_id, resource_id, body, version) VALUES ('tenant-one', 'one', 'prepared-dataset', 'admin', 'ds-one', ?, 1)",
    [body ?? JSON.stringify({ materialization: { generation: retained.generation } })]));
  const tenant = referenceTenantDatabase(f.path);
  const env = { ...f.env, OPENSIGHT_STORED_TABLES_PATH: root };
  const start = () => createHostedApiServer({ membershipDatabase: f.db, tenantDatabase: tenant, env,
    mailTransport: new StubMailTransport(),
    security: { authenticate: async req => req.headers.authorization === 'one' ? { namespaceId: 'one', userId: 'admin' } : undefined } });
  return { start, root, key, retained, orphan };
}

test('Issue #355 startup with the reference tenant adapter sweeps orphans and keeps the retained generation', async t => {
  const { start, root, key, retained, orphan } = await startupFixture(t);
  const server = await start();
  t.after(() => drainHostedServer(server));
  assert.equal(await exists(fileFor(root, key, retained.generation)), true);
  assert.equal(await exists(fileFor(root, 'deleted-dataset', orphan.generation)), false);
});

test('Issue #355 an unreadable prepared-dataset body fails startup closed and sweeps nothing', async t => {
  const { start, root, key, retained, orphan } = await startupFixture(t, 'not-json');
  await assert.rejects(start(), { code: 'STORED_TABLE_INVENTORY_INCOMPLETE' });
  assert.equal(await exists(fileFor(root, key, retained.generation)), true);
  assert.equal(await exists(fileFor(root, 'deleted-dataset', orphan.generation)), true);
});
