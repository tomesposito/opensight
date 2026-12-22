import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { emptySecurityState } from '@opensight/api';
import { SqliteMetadataDatabase } from '../dist/metadata-db.js';
import { initializeMetadata } from '../dist/metadata-schema.js';
import { TenantMetadata } from '../dist/metadata.js';
import { seed } from './metadata.test.mjs';
import { secureApi } from './security.test.mjs';

const group = (name, userIds = [], groupIds) => ({ name, userIds, ...(groupIds === undefined ? {} : { groupIds }) });
const key = id => ({ kind: 'group', id });
const cycle = { code: 'GROUP_MEMBERSHIP_CYCLE', status: 400 };

async function hosted(t) {
  const db = new SqliteMetadataDatabase(':memory:');
  t.after(() => db.close());
  await initializeMetadata(db);
  await seed(db);
  const repo = new TenantMetadata(db, db);
  const login = (userId = 'admin', namespaceId = 'one') => repo.authenticate(null, async () => ({ namespaceId, userId }));
  return { db, repo, login };
}

test('#515 group PUT preserves flat records, validates children and replaces both lists', async t => {
  const api = await secureApi(t);
  const path = '/api/groups/team', child = '/api/groups/east';
  const direct = { id: 'east', namespaceId: 'default', ...group('East', ['alice']) };
  assert.deepEqual((await api(child)).body, direct);
  const team = group('Team', ['bob'], ['east']);
  assert.equal((await api(path, 'PUT', team, 'alice')).status, 403);
  assert.deepEqual((await api(path, 'PUT', team)).body, { id: 'team', namespaceId: 'default', ...team });
  for (const ids of [null, 'east', [1], [''], ['missing'], ['east', 'east'], Array.from({ length: 257 }, (_, i) => String(i))]) {
    assert.equal((await api(path, 'PUT', group('Team', [], ids))).status, 400);
  }
  assert.deepEqual((await api(path)).body, { id: 'team', namespaceId: 'default', ...team });
  assert.equal((await api(child, 'DELETE')).status, 409);
  assert.deepEqual((await api(path, 'PUT', group('Flat'))).body, { id: 'team', namespaceId: 'default', ...group('Flat') });
  assert.equal((await api(child, 'DELETE')).status, 200);
});

test('#515 a child in a different namespace cannot satisfy a local reference', async t => {
  const initialState = emptySecurityState();
  initialState.namespaces.push({ id: 'other', name: 'Other' });
  initialState.users.push({ namespaceId: 'default', id: 'admin', name: 'Admin', role: 'administrator' });
  initialState.groups.push({ namespaceId: 'other', id: 'east', ...group('East') });
  const api = await secureApi(t, { initialState });
  assert.equal((await api('/api/groups/team', 'PUT', group('Team', [], ['east']))).status, 400);
  assert.deepEqual((await api('/api/groups')).body, []);
});

test('#515 hosted group links are scoped, validated and enforced on delete', async t => {
  const { db, repo, login } = await hosted(t);
  await seed(db, 'two', 'b');
  await repo.put(await login('admin', 'two'), key('east'), group('East'));
  const admin = await login();
  for (const id of ['east', 'missing']) {
    await assert.rejects(repo.put(admin, key('team'), group('Team', [], [id])), { code: 'METADATA_REFERENCE_INVALID' });
  }
  for (const ids of [null, [1], ['east', 'east'], Array.from({ length: 257 }, (_, i) => String(i))]) {
    await assert.rejects(repo.put(admin, key('team'), group('Team', [], ids)), { code: 'METADATA_INVALID' });
  }
  const team = group('Team', [], ['east']);
  await repo.batch(admin, [
    { key: key('team'), body: team, expectedVersion: 0 },
    { key: key('east'), body: group('East', ['admin']), expectedVersion: 0 }
  ]);
  const current = await login();
  assert.deepEqual((await repo.get(current, key('team'))).body, team);
  await assert.rejects(repo.remove(current, key('east'), 1), { code: 'METADATA_REFERENCE_INVALID' });
});

test('#515 self and indirect cycles fail atomically on PUT and on security store reload', async t => {
  const root = await mkdtemp(join(tmpdir(), 'opensight-groups-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storePath = join(root, 'security.json'), api = await secureApi(t, { storePath });
  const put = (id, child) => api(`/api/groups/${id}`, 'PUT', group(id, [], [child]));
  const self = await put('team', 'team');
  assert.equal(self.status, 400);
  assert.equal(self.body.errorCode, cycle.code);
  assert.equal((await api('/api/groups/team')).status, 404);
  assert.equal((await put('team', 'east')).status, 200);
  assert.equal((await put('all', 'team')).status, 200);
  for (const child of ['east', 'team', 'all']) {
    const result = await put('east', child);
    assert.equal(result.status, 400);
    assert.equal(result.body.errorCode, cycle.code);
  }
  const saved = JSON.parse(await readFile(storePath, 'utf8'));
  const east = saved.groups.find(g => g.id === 'east');
  assert.deepEqual(east, { id: 'east', namespaceId: 'default', ...group('East', ['alice']) });
  const restarted = await secureApi(t, { storePath });
  assert.deepEqual((await restarted('/api/groups/team')).body.groupIds, ['east']);
  east.groupIds = ['all'];
  await writeFile(storePath, JSON.stringify(saved));
  await assert.rejects(secureApi(t, { storePath }), error => error.cause?.code === cycle.code && error.cause.status === 400);
});

test('#515 hosted cycles roll back the entire batch and corrupt stored groups fail closed', async t => {
  const { db, repo, login } = await hosted(t);
  const admin = await login();
  const parent = group('Parent', [], ['child']), child = group('Child', ['admin']);
  await assert.rejects(repo.put(admin, key('child'), parent), cycle);
  await assert.rejects(repo.batch(admin, [
    { key: key('parent'), body: parent, expectedVersion: 0 },
    { key: key('child'), body: group('Child', [], ['parent']), expectedVersion: 0 }
  ]), cycle);
  assert.deepEqual(await repo.list(admin, 'group'), []);
  await repo.batch(admin, [
    { key: key('parent'), body: parent, expectedVersion: 0 },
    { key: key('child'), body: child, expectedVersion: 0 }
  ]);
  const current = await login(), corrupt = { ...child, groupIds: ['parent'] };
  await assert.rejects(repo.put(current, key('child'), corrupt, 1), cycle);
  assert.deepEqual((await repo.get(current, key('child'))).body, child);
  await db.transaction(c => c.query("UPDATE h1_resources SET body = ? WHERE kind = 'group' AND resource_id = 'child'", [JSON.stringify(corrupt)]));
  await assert.rejects(repo.list(current, 'group'), cycle);
  await assert.rejects(repo.get(current, key('parent')), cycle);
});
