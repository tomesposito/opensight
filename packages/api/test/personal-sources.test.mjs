import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { HostedData } from '../dist/hosted-data.js';
import { HostedPrep } from '../dist/hosted-prep.js';
import { HostedSources } from '../dist/hosted-sources.js';
import { PersonalSources } from '../dist/personal-sources.js';
import { sourceBody, sourceError } from '../dist/source-schema.js';
import { sourceFixture } from './source-helpers.mjs';

const ids = ['postgresql', 'redshift-manual', 'mysql', 'mariadb', 'athena'];
const port = { postgresql: 5432, 'redshift-manual': 5439, mysql: 3306, mariadb: 3306 };
const secret = () => randomBytes(24).toString('hex');
const credentials = id => id === 'athena' ? { accessKeyId: secret(), secretAccessKey: secret() } : { username: 'synthetic_reader', password: secret() };
const connection = id => ({
  ...credentials(id), database: 'synthetic_db', table: 'synthetic_table',
  ...(id === 'athena' ? { workGroup: 'synthetic_group', region: 'us-east-1', catalog: 'AwsDataCatalog',
    outputLocation: 's3://synthetic-results/prefix/', sessionToken: secret() } :
    { host: 'synthetic.example', port: port[id], ...(port[id] === 3306 ? {} : { schema: 'synthetic_schema' }) }),
});
const request = connectorId => ({ connectorId, connection: connection(connectorId), allowBillableReads: true });
const columns = [{ name: 'amount', type: 'INTEGER' }];

/** Exercise the hosted security boundary with no DNS, driver or cloud calls. */
async function fixture(t) {
  const f = await sourceFixture(t), calls = [];
  const provider = {
    async browse(id, c, phase, control) {
      control.check(); calls.push({ id, c, phase });
      return { items: phase === 'test' ? [] : [{ name: 'view', kind: 'view', private: 'omit' }], truncated: false };
    },
    async discover(id, c, control) {
      control.check(); calls.push({ id, c });
      if (provider.reject) sourceError('RELATIONAL_AUTH_FAILED', 422);
      return provider.columns ?? columns;
    },
    async stream(id, c, read, limits, sink) {
      calls.push({ id, c, limits });
      assert.deepEqual(read.columns, ['amount']);
      sink.start(columns);
      for (let i = 0; i < Math.min(15, limits.maxRows + 1); i++) sink.row([i]);
    },
  };
  const sources = new HostedSources(f.metadata, f.key, [], f.clock, undefined, undefined, undefined, new PersonalSources(provider, provider));
  const data = new HostedData(sources, undefined, f.budgets);
  return { ...f, calls, provider, sources, data, c: await f.login() };
}

for (const connectorId of ids) test('personal ' + connectorId + ' binds an encrypted table and limits previews to ten rows', async t => {
  const { calls, data, c, sources, metadata, login } = await fixture(t);
  const input = request(connectorId), key = sources.key(c, 'source', 'report');
  const saved = await data.createSource(c, 'report', input);
  assert.equal(calls.length, 1);
  const stored = await metadata.get(c, key);
  assert.equal(stored.body.binding.version, 7);
  assert.deepEqual(saved.columns, columns);
  const listing = await data.discover(c);
  assert.equal(listing[0].personal, true);
  const records = JSON.stringify([saved, listing, stored, await metadata.list(c, 'secret')]);
  assert.doesNotMatch(records, /synthetic_|synthetic\.example|secretAccessKey|sessionToken|password/);
  assert.equal(records.includes(input.connection.secretAccessKey ?? input.connection.password), false);
  for (const patch of [{ connectorId: 'snowflake' }, { grantId: 'approved' }, { endpointId: 'approved' }, { schema: 'other' }])
    assert.throws(() => sourceBody({ ...stored.body, binding: { ...stored.body.binding, ...patch } }));
  const preview = await data.execute(c, 'report', 'preview', { limit: 100 });
  assert.equal(preview.rows.length, 10);
  assert.equal(preview.truncated, true);
  assert.equal(calls[1].limits.maxRows, 10);
  assert.equal(calls[1].limits.allowProbeRow, true);
  assert.deepEqual(calls[1].c, input.connection);
  for (const other of [await login('one', 'other'), await login('two')]) {
    assert.deepEqual(await data.discover(other), []);
    await assert.rejects(data.execute(other, 'report', 'preview', {}), { code: 'RESOURCE_NOT_FOUND' });
  }
  const delegated = await metadata.authenticate(null, async () => ({ namespaceId: 'one', userId: 'admin', delegated: true }));
  assert.deepEqual(await data.discover(delegated), []);
  await assert.rejects(data.execute(delegated, 'report', 'preview', {}), { code: 'SOURCE_ENDPOINT_DENIED' });
  await assert.rejects(sources.bind(c, 'report', { expectedVersion: 1, table: 'other' }), { code: 'SOURCE_BINDING_IMMUTABLE' });
  await assert.rejects(data.createSource(c, 'report', input), { code: 'METADATA_CONFLICT' });
  assert.equal(calls.length, 2);
  const replacement = { expectedVersion: 1, credentials: credentials(connectorId), allowBillableReads: true };
  const prep = new HostedPrep(data);
  await prep.save(c, 'dataset', { name: 'Report', pipeline: { version: 1, input: 'report', steps: [] }, expectedVersion: 0 });
  await data.refresh(c, 'report');
  const previous = await metadata.revisions(c);
  assert.deepEqual(await data.rotateSource(c, 'report', replacement), { updated: true, version: 2 });
  assert.deepEqual(await metadata.revisions(c), { ...previous, configuration: previous.configuration + 1 });
  assert.equal((await prep.get(c, 'dataset')).resource.opensightPrep.input, 'report');
  await assert.rejects(data.execute(c, 'report', 'output', { mode: 'BLAZE' }), { code: 'BLAZE_NOT_READY' });
  await data.execute(c, 'report', 'preview', { limit: 5 });
  const { sessionToken: _old, ...base } = input.connection;
  assert.deepEqual(calls.at(-1).c, { ...base, ...replacement.credentials });
  assert.equal(calls.at(-1).limits.maxRows, 5);
  await assert.rejects(data.rotateSource(c, 'report', replacement), { code: 'METADATA_CONFLICT' });
  await assert.rejects(sources.retire(c, 'report', 1), { code: 'METADATA_CONFLICT' });
  await sources.retire(c, 'report', 2);
  assert.deepEqual(await metadata.list(c, 'secret'), []);
  await assert.rejects(data.execute(c, 'report', 'preview', {}), { code: 'SOURCE_RETIRED' });
});

test('personal listings share one builder check per discovery and hide all entries after revocation (#578)', async t => {
  const { data, db, calls, c, metadata, login } = await fixture(t);
  for (const id of ids) await data.createSource(c, id, request(id));
  const transactions = t.mock.method(db, 'transaction');
  const rows = await data.discover(c);
  assert.ok(transactions.mock.callCount() <= 4, `personal discovery used ${transactions.mock.callCount()} transactions`);
  assert.deepEqual(rows.map(row => row.id), [...ids].sort());
  assert.ok(rows.every(row => row.personal && row.available));
  await metadata.put(c, { kind: 'user', id: c.userId }, { name: c.userId, role: 'reader' }, 1);
  await assert.rejects(data.discover(c), { code: 'AUTHORIZATION_REVISED' });
  const reader = await login();
  transactions.mock.resetCalls();
  assert.deepEqual(await data.discover(reader), []);
  assert.ok(transactions.mock.callCount() <= 4);
  await assert.rejects(data.discover(reader, 'ai'), { code: 'SOURCE_ACCESS_DENIED' });
  assert.equal(calls.length, ids.length);
});

test('personal catalog operations require consent and builder access and persist nothing', async t => {
  const { data, calls, c, metadata, login } = await fixture(t);
  const raw = { phase: 'test', connection: {}, allowBillableReads: true };
  for (const id of [...ids, 'snowflake']) {
    assert.deepEqual(await data.browsePersonal(c, id, raw), { items: [], truncated: false });
    for (const phase of ['databases', 'schemas', 'tables'])
      assert.deepEqual(await data.browsePersonal(c, id, { ...raw, phase }), { items: [{ name: 'view', kind: 'view' }], truncated: false });
  }
  for (const patch of [{ phase: 'sql' }, { sql: 'SELECT 1' }, { allowBillableReads: false }, { allowBillableReads: 1 }])
    await assert.rejects(data.browsePersonal(c, 'postgresql', { ...raw, ...patch }));
  await assert.rejects(data.browsePersonal(c, 'file', raw));
  const delegated = await metadata.authenticate(null, async () => ({ namespaceId: 'one', userId: 'admin', delegated: true }));
  await assert.rejects(data.browsePersonal(delegated, 'athena', raw), { code: 'SOURCE_ACCESS_DENIED' });
  await metadata.put(c, { kind: 'user', id: 'other' }, { name: 'other', role: 'reader' }, 1);
  const other = await login('one', 'other');
  await assert.rejects(data.browsePersonal(other, 'mysql', raw), { code: 'SOURCE_ACCESS_DENIED' });
  await assert.rejects(data.createSource(other, 'test', request('mysql')), { code: 'SOURCE_ACCESS_DENIED' });
  assert.equal(calls.length, 24);
  for (const kind of ['secret', 'source']) assert.deepEqual(await metadata.list(await login(), kind), []);
});

test('personal rotation rejects destination changes, missing consent, schema drift and provider errors before replacing a secret', async t => {
  const { calls, data, c, metadata, provider, sources } = await fixture(t);
  const input = request('postgresql');
  await data.createSource(c, 'report', input);
  const before = await metadata.list(c, 'secret');
  const proposed = { expectedVersion: 1, allowBillableReads: true, credentials: credentials('postgresql') };
  const rotate = patch => data.rotateSource(c, 'report', { ...proposed, ...patch });
  for (const patch of [{ table: 'other' }, { allowBillableReads: false }, { expectedVersion: '1' },
    { credentials: { ...proposed.credentials, host: 'other.example' } }, { credentials: { token: 'other' } }])
    await assert.rejects(rotate(patch));
  assert.equal(calls.length, 1);
  provider.reject = true;
  await assert.rejects(rotate({}), { code: 'RELATIONAL_AUTH_FAILED' });
  provider.reject = false;
  provider.columns = [{ name: 'amount', type: 'STRING' }];
  await assert.rejects(rotate({}), { code: 'SOURCE_BINDING_CHANGED' });
  assert.deepEqual(await metadata.list(c, 'secret'), before);
  await data.execute(c, 'report', 'preview', {});
  assert.deepEqual(calls.at(-1).c, input.connection);
  const key = sources.key(c, 'source', 'report'), saved = await metadata.get(c, key);
  await metadata.put(c, key, { ...saved.body, binding: { ...saved.body.binding, target: 'a'.repeat(64) } }, 1);
  await assert.rejects(data.execute(c, 'report', 'preview', {}), { code: 'SOURCE_ENDPOINT_DENIED' });
  assert.equal(calls.length, 4);
});
