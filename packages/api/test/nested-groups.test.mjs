import assert from 'node:assert/strict';
import test from 'node:test';
import { emptySecurityState } from '@opensight/api';
import { SqliteMetadataDatabase } from '../dist/metadata-db.js';
import { initializeMetadata } from '../dist/metadata-schema.js';
import { TenantMetadata } from '../dist/metadata.js';
import { seed } from './metadata.test.mjs';
import { secureApi } from './security.test.mjs';

const group = (name, userIds = [], groupIds) => ({ name, userIds, ...(groupIds === undefined ? {} : { groupIds }) });
const key = id => ({ kind: 'group', id });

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
