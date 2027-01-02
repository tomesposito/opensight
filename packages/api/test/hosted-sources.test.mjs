import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { sourceFixture, registration, upload, credentials } from './source-helpers.mjs';
import { sourceBody, sourceEndpoints } from '../dist/source-schema.js';
import { config as s3Config } from './source-s3-helpers.mjs';

test('#580 upload names are optional, bounded, control-free and specific to version 3 file and S3 bindings', async t => {
  const f = await sourceFixture(t), c = await f.login();
  for (const name of [null, 123, '', 'bad\nname.csv', 'x\u0000', '\u007f', '\u009f', 'a'.repeat(256)])
    await assert.rejects(f.sources.upload(c, { ...upload(), name }), { code: 'SOURCE_INVALID' });
  assert.deepEqual(await f.metadata.list(c, 'source'), []);
  assert.deepEqual(await f.metadata.list(c, 'secret'), []);
  const legacy = await f.sources.upload(c, upload());
  assert.equal('name' in legacy, false);
  assert.equal('name' in (await f.sources.get(c, legacy.id)).binding, false);
  const name = 'é'.repeat(251) + '.csv';
  const named = await f.sources.upload(c, { ...upload(), name });
  const { binding, secretId, policy } = await f.sources.get(c, named.id);
  assert.equal(binding.name, name);
  assert.equal(sourceBody({ binding: { ...binding, connectorId: 's3', s3Config }, secretId, policy }).binding.name, name);
  assert.throws(() => sourceBody({ binding: { ...binding, version: 4, objectId: 'file' }, policy }), { code: 'METADATA_INVALID' });
  await f.sources.create(c, 'database', registration());
  const database = await f.sources.get(c, 'database');
  assert.throws(() => sourceBody({ binding: { ...database.binding, name }, secretId: database.secretId, policy }), { code: 'SOURCE_INVALID' });
  await assert.rejects(f.sources.dismissExpired(c, 'database', 1), { code: 'SOURCE_NOT_EXPIRED' });
});

test('#580 only an expired upload deletion preserves the policy revision, including before the sweep', async t => {
  const f = await sourceFixture(t), c = await f.login();
  const key = f.sources.key(c, 'source', 'artifact');
  const body = { binding: { version: 4, connectorId: 'file', state: 'active', objectId: 'object', rowCount: 0,
    columns: [{ name: 'amount', type: 'INTEGER' }], expiresAt: '2099-01-01T00:00:00.000Z' }, policy: { rowLevel: false, rowRules: [] } };
  await f.metadata.put(c, key, body);
  const active = await f.metadata.revisions(c);
  await f.metadata.remove(c, key, 1);
  assert.equal((await f.metadata.revisions(c)).policy, active.policy + 1);
  body.binding.expiresAt = '2000-01-01T00:00:00.000Z';
  await f.metadata.put(c, key, body);
  const expired = await f.metadata.revisions(c);
  await f.sources.dismissExpired(c, key.id, 1);
  assert.deepEqual(await f.metadata.revisions(c), { ...expired, configuration: expired.configuration + 1 });
});

test('#580 a concurrent sample update rolls back the entire dismissal', async t => {
  const f = await sourceFixture(t), c = await f.login();
  const { id, version } = await f.sources.upload(c, upload(undefined, new Date(f.clock() + 1000).toISOString()));
  f.advance(1000);
  const { secretId } = await f.sources.stored(c, id);
  const key = f.sources.key(c, 'secret', secretId + '_sample');
  const sample = await f.metadata.get(c, key);
  const batch = f.metadata.batch.bind(f.metadata);
  t.mock.method(f.metadata, 'batch', async (context, edits) => {
    await batch(context, [{ key, body: sample.body, expectedVersion: sample.version }]);
    await batch(context, edits);
  }, { times: 1 });
  await assert.rejects(f.sources.dismissExpired(c, id, version), { code: 'METADATA_CONFLICT' });
  assert.equal((await f.sources.stored(c, id)).version, version);
  assert.equal((await f.metadata.list(c, 'secret')).length, 2);
  await f.metadata.remove(c, key, sample.version + 1);
  await f.sources.dismissExpired(c, id, version);
  assert.deepEqual(await f.metadata.list(c, 'secret'), []);
});

test('H3 durable tenant and owner source isolation, encrypted secrets and rotation survive restart', async t => {
  const f = await sourceFixture(t), raw = registration(); let a = await f.login();
  const summary = await f.sources.create(a, 'same', raw);
  await f.sources.create(await f.login('two'), 'same', registration());
  await f.sources.create(await f.login('one', 'other'), 'same', registration());
  assert.equal(JSON.stringify(summary).includes(raw.credentials.password), false);
  assert.equal('secretId' in summary, false);
  let source = await f.sources.get(a, 'same');
  assert.deepEqual(await f.sources.payload(a, source), raw.credentials);
  const records = await f.db.transaction(c => c.query('SELECT body FROM h1_resources'));
  assert.equal(JSON.stringify(records).includes(raw.credentials.password), false);
  const rev = await f.metadata.revisions(a), rotated = credentials();
  await f.sources.rotate(a, 'same', { expectedVersion: 1, credentials: rotated });
  await assert.rejects(f.metadata.assertRevisions(a, rev), { code: 'METADATA_REVISED' });
  await assert.rejects(f.sources.rotate(a, 'same', { expectedVersion: 1, credentials: raw.credentials }), { code: 'METADATA_CONFLICT' });
  await f.restart(); a = await f.login(); source = await f.sources.get(a, 'same');
  assert.equal(source.version, 2); assert.deepEqual(await f.sources.payload(a, source), rotated);
  assert.notDeepEqual(await f.sources.payload(await f.login('two'), await f.sources.get(await f.login('two'), 'same')), rotated);
  assert.notDeepEqual(await f.sources.payload(await f.login('one', 'other'), await f.sources.get(await f.login('one', 'other'), 'same')), rotated);
  assert.equal((await readFile(f.path)).includes(Buffer.from(raw.credentials.password)), false);
});
test('H3 explicit source policy, scoped principal links and endpoint authorization fail before I/O', async t => {
  const f = await sourceFixture(t), a = await f.login();
  for (const [changes, code] of [[{ policy: undefined }, 'SOURCE_POLICY_REQUIRED'], [{ endpointId: 'foreign' }, 'SOURCE_ENDPOINT_DENIED'], [{ connectorId: 'mysql' }, 'SOURCE_ENDPOINT_DENIED'], [{ connectorId: 'unknown' }, 'SOURCE_CONNECTOR_UNSUPPORTED'], [{ credentials: { connectionString: 'forged' } }, 'METADATA_INVALID'], [{ tenantId: 'tenant-two' }, 'METADATA_INVALID'], [{ policy: { rowLevel: true, rowRules: [{ id: 'r', principals: [{ type: 'user', id: 'foreign' }], predicate: { column: 'region', operator: 'eq', value: 'east' } }] } }, 'METADATA_REFERENCE_INVALID']]) {
    await assert.rejects(f.sources.create(a, 'invalid', { ...registration(), ...changes }), { code });
  }
  assert.deepEqual(await f.metadata.list(a, 'source'), []); assert.deepEqual(await f.metadata.list(a, 'secret'), []);
  await f.sources.create(await f.login('two'), 'foreign', registration());
  for (const id of ['foreign', 'missing']) await assert.rejects(f.sources.get(a, id), { code: 'RESOURCE_NOT_FOUND' });
  await assert.rejects(f.sources.create({ ...a }, 'forged', registration()), { code: 'TENANT_CONTEXT_REQUIRED' });
  assert.throws(() => sourceEndpoints({ OPENSIGHT_SOURCE_ENDPOINTS: '[{"id":"x","host":"/tmp/socket"}]' }), { code: 'SOURCE_ENDPOINT_CONFIG_INVALID' });
});
test('H3 upload expiry is explicit and survives restart; retirement removes encrypted payload', async t => {
  const f = await sourceFixture(t); let a = await f.login();
  for (const expiresAt of [undefined, 'invalid', '2000-01-01T00:00:00.000Z']) await assert.rejects(f.sources.upload(a, { ...upload(), expiresAt }), { code: 'UPLOAD_EXPIRY_REQUIRED' });
  const u = await f.sources.upload(a, upload(undefined, new Date(Date.now() + 60000).toISOString()));
  assert.equal(u.rowCount, 3); const s = await f.sources.get(a, u.id);
  assert.equal((await f.sources.payload(a, s)).rows.length, 3);
  await f.restart(); a = await f.login(); assert.equal((await f.sources.get(a, u.id)).binding.rowCount, 3);
  await assert.rejects(f.sources.get(await f.login('one', 'other'), u.id), { code: 'RESOURCE_NOT_FOUND' });
  f.advance(61000); await assert.rejects(f.sources.get(a, u.id), { code: 'UPLOAD_EXPIRED' });
  await f.sources.retire(a, u.id, 1); await assert.rejects(f.sources.get(a, u.id), { code: 'SOURCE_RETIRED' });
  assert.deepEqual(await f.metadata.list(a, 'secret'), []);
});
test('#462 source retirement checks the caller revisions inside its own transaction', async t => {
  const f = await sourceFixture(t), a = await f.login();
  const u = await f.sources.upload(a, upload(undefined, new Date(Date.now() + 60000).toISOString()));
  const stale = await f.metadata.revisions(a);
  await f.sources.create(a, 'other', registration());
  // The revisions moved after the caller's snapshot: retirement must refuse
  // atomically, not assert-then-write across two transactions.
  await assert.rejects(f.sources.retire(a, u.id, 1, stale), { code: 'METADATA_REVISED' });
  assert.equal((await f.sources.get(a, u.id)).id, u.id);
  await f.sources.retire(a, u.id, 1, await f.metadata.revisions(a));
  await assert.rejects(f.sources.get(a, u.id), { code: 'SOURCE_RETIRED' });
});
test('H3 policy rebinding is durable, revisioned and refuses unresolved schema', async t => {
  const f = await sourceFixture(t), a = await f.login(); await f.sources.create(a, 'bound', registration());
  const rev = await f.metadata.revisions(a);
  await f.sources.bind(a, 'bound', { expectedVersion: 1, policy: { rowLevel: true, rowRules: [] } });
  await assert.rejects(f.metadata.assertRevisions(a, rev), { code: 'METADATA_REVISED' });
  await assert.rejects(f.sources.bind(a, 'bound', { expectedVersion: 2, policy: { rowLevel: false, rowRules: [], protectedColumns: ['absent'] } }), { code: 'INVALID_SECURITY_POLICY' });
  await f.restart(); assert.equal((await f.sources.get(await f.login(), 'bound')).policy.rowLevel, true);
});
