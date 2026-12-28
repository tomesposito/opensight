import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { HostedData } from '../dist/hosted-data.js';
import { HostedPrep } from '../dist/hosted-prep.js';
import { sourceBody } from '../dist/source-schema.js';
import { sourceFixture } from './source-helpers.mjs';
import { fixture as fullApp } from './embed-full-app-helpers.mjs';

const settings = () => ({ connectorId: 'snowflake', allowBillableReads: true, connection: {
  account: 'Example-src', warehouse: 'synthetic_wh', database: 'synthetic_db', schema: 'reporting',
  table: 'Sales$', role: 'read_only', tokenType: 'PROGRAMMATIC_ACCESS_TOKEN', token: randomBytes(30).toString('base64url'),
} });
const columns = [{ name: 'AMOUNT', type: 'INTEGER' }];
function result(probe = true) {
  const rowType = probe ? [{ name: 'AMOUNT', type: 'fixed', scale: 0 }]
    : [{ name: 'V0', type: 'fixed', scale: 0 }, { name: 'OVERSIZED', type: 'boolean' }];
  const data = probe ? [] : [['12', 'false']];
  return Response.json({ code: '090001', sqlState: '00000', statementHandle: '00000000-0000-0000-0000-000000000001', data,
    resultSetMetaData: { format: 'jsonv2', rowType, numRows: data.length, partitionInfo: [{ rowCount: data.length }] } });
}
const records = f => f.db.transaction(c => c.query("SELECT body FROM h1_resources WHERE kind IN ('source', 'secret')"));

test('personal Snowflake probe and save keep the session alive and deny untagged app embeds', async t => {
  const f = await fullApp(t), input = settings(), auth = 'Bearer ' + (await f.login()).token;
  const path = '/api/sources/browse'; // A source ID is never an operation suffix.
  const requests = t.mock.method(globalThis, 'fetch', async () => result());
  assert.equal((await f.call(path, 'PUT', input)).status, 401);
  assert.equal(requests.mock.callCount(), 0);
  requests.mock.mockImplementationOnce(async () => new Response(input.connection.token, { status: 401 }));
  const failed = await f.call(path, 'PUT', input, auth);
  assert.equal(failed.status, 422);
  assert.deepEqual(failed.body, { errorCode: 'SNOWFLAKE_AUTH_FAILED' });
  const created = await f.call(path, 'PUT', input, auth);
  assert.equal(created.status, 201);
  assert.deepEqual(created.body, { id: 'browse', connectorId: 'snowflake', version: 1, state: 'active', columns });
  const listed = await f.call('/api/prep-sources', 'GET', undefined, auth);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.find(s => s.id === 'browse').columns, columns);
  assert.equal((await f.call(path, 'PUT', input, auth)).body.errorCode, 'METADATA_CONFLICT');
  const frame = await f.open();
  assert.equal((await frame.app('/api/sources/other', 'PUT', input)).body.errorCode, 'SOURCE_ACCESS_DENIED');
  assert.equal((await frame.app(path)).body.errorCode, 'SOURCE_ENDPOINT_DENIED');
  assert.equal((await frame.app('/api/sources')).body.some(s => s.id === 'browse'), false);
  assert.equal((await frame.app(path, 'DELETE', { expectedVersion: 1 })).status, 403);
  assert.equal(requests.mock.callCount(), 2);
  assert.doesNotMatch(JSON.stringify([created.body, listed.body]), /secretId|target|example-src|synthetic_wh|tokenType/i);
  const rotated = { expectedVersion: 1, allowBillableReads: true, credentials: { tokenType: 'OAUTH', token: randomBytes(30).toString('hex') } };
  const replacing = () => f.call(path + '/rotate', 'POST', rotated, auth);
  requests.mock.mockImplementationOnce(async () => new Response(null, { status: 403 }));
  assert.equal((await replacing()).body.errorCode, 'SNOWFLAKE_AUTH_FAILED');
  requests.mock.mockImplementationOnce(async () => result(false));
  assert.equal((await f.call(path + '/preview', 'POST', { limit: 10 }, auth)).status, 200);
  assert.equal(requests.mock.calls.at(-1).arguments[1].headers.Authorization, 'Bearer ' + input.connection.token);
  assert.deepEqual((await replacing()).body, { updated: true, version: 2 });
  assert.equal((await replacing()).body.errorCode, 'METADATA_CONFLICT');
  requests.mock.mockImplementationOnce(async () => result(false));
  assert.equal((await f.call(path + '/preview', 'POST', { limit: 10 }, auth)).status, 200);
  const read = requests.mock.calls.at(-1).arguments[1];
  assert.match(JSON.parse(read.body).statement, /LIMIT 11\)/);
  assert.equal(read.headers.Authorization, 'Bearer ' + rotated.credentials.token);
  assert.equal(read.headers['X-Snowflake-Authorization-Token-Type'], 'OAUTH');
  const managed = (await f.call('/api/sources', 'GET', undefined, auth)).body.find(s => s.id === 'browse');
  assert.equal(managed.personal, true);
  assert.equal(managed.version, 2);
  assert.equal((await f.call(path, 'DELETE', { expectedVersion: 2 }, auth)).body.retired, true);
  assert.equal((await f.call('/api/sources', 'GET', undefined, auth)).status, 200);
  const browse = '/api/connectors/snowflake/browse';
  const { table: _table, ...connection } = input.connection;
  const catalog = { phase: 'tables', allowBillableReads: true, connection };
  const count = requests.mock.callCount();
  assert.equal((await f.call(browse, 'POST', catalog)).status, 401);
  assert.equal((await f.call(browse, 'POST', { ...catalog, allowBillableReads: false }, auth)).body.errorCode, 'PERSONAL_CONSENT_REQUIRED');
  assert.equal(requests.mock.callCount(), count);
  requests.mock.mockImplementationOnce(async () => Response.json({
    code: '090001', sqlState: '00000', statementHandle: '00000000-0000-0000-0000-000000000001',
    data: [['SYNTHETIC_DB', 'REPORTING', 'SALES$', 'VIEW']],
    resultSetMetaData: { format: 'jsonv2', numRows: 1, partitionInfo: [{ rowCount: 1 }],
      rowType: ['database_name', 'schema_name', 'name', 'kind'].map(name => ({ name, type: 'text' })) },
  }));
  const page = await f.call(browse, 'POST', catalog, auth);
  assert.equal(page.status, 200);
  assert.deepEqual(page.body, { items: [{ name: 'SALES$', kind: 'view' }], truncated: false });
  assert.equal(requests.mock.callCount(), count + 1);
});

test('personal Snowflake uses a single bounded probe, encrypted owner settings and a pinned table on later reads', async t => {
  const f = await sourceFixture(t), c = await f.login(), input = settings(), data = new HostedData(f.sources, undefined, f.budgets);
  const requests = t.mock.method(globalThis, 'fetch', async (_url, init) => result(JSON.parse(init.body).statement.endsWith('LIMIT 0')));
  const before = await f.metadata.revisions(c);
  const summary = await data.createSource(c, 'sales', input);
  assert.deepEqual(await f.metadata.revisions(c), { ...before, configuration: before.configuration + 1 });
  assert.deepEqual(summary.columns, columns);
  assert.equal(requests.mock.callCount(), 1);
  const [url, init] = requests.mock.calls[0].arguments;
  assert.equal(url, 'https://example-src.snowflakecomputing.com/api/v2/statements?async=true');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.Authorization, 'Bearer ' + input.connection.token);
  assert.equal(init.headers['X-Snowflake-Authorization-Token-Type'], 'PROGRAMMATIC_ACCESS_TOKEN');
  const submitted = JSON.parse(init.body);
  assert.equal(submitted.statement, 'SELECT * FROM "REPORTING"."SALES$" LIMIT 0');
  assert.deepEqual([submitted.warehouse, submitted.database, submitted.role], ['SYNTHETIC_WH', 'SYNTHETIC_DB', 'READ_ONLY']);
  const stored = await records(f);
  assert.equal(stored.length, 2);
  assert.equal(JSON.stringify(stored).includes(input.connection.token), false);
  assert.doesNotMatch(JSON.stringify(stored), /example-src|synthetic_wh|synthetic_db|reporting|SALES\$|read_only|tokenType/i);
  const s = await f.sources.get(c, 'sales');
  assert.equal(s.binding.version, 6);
  assert.throws(() => sourceBody({ binding: s.binding, policy: s.policy }));
  for (const patch of [{ grantId: 'grant' }, { schema: 'OTHER' }, { connectorId: 'athena' }, { columns: [{ name: 'lower', type: 'STRING' }] }])
    assert.throws(() => sourceBody({ binding: { ...s.binding, ...patch }, secretId: s.secretId, policy: s.policy }));
  for (const other of [await f.login('one', 'other'), await f.login('two')]) {
    assert.deepEqual(await data.discover(other), []);
    await assert.rejects(data.execute(other, 'sales', 'preview', {}), { code: 'RESOURCE_NOT_FOUND' });
  }
  await assert.rejects(f.sources.bind(c, 'sales', { expectedVersion: 1, table: 'OTHER' }), { code: 'SOURCE_BINDING_IMMUTABLE' });
  await assert.rejects(f.sources.rotate(c, 'sales', { expectedVersion: 1, credentials: {} }), { code: 'SOURCE_ROTATION_UNSUPPORTED' });
  await f.metadata.put(c, { kind: 'dataset', id: 'embedded' }, { definition: {}, sources: [f.sources.key(c, 'source', 'sales')] });
  await assert.rejects(f.metadata.embedDatasetSource(c, 'embedded'), { code: 'EMBED_SOURCE_UNRESOLVED' });
  assert.equal(requests.mock.callCount(), 1);
  await f.restart();
  const restarted = new HostedData(f.sources, undefined, f.budgets), owner = await f.login();
  const prep = new HostedPrep(restarted);
  await prep.save(owner, 'prepared', { name: 'Report', pipeline: { version: 1, input: 'sales', steps: [] }, expectedVersion: 0 });
  assert.deepEqual((await restarted.execute(owner, 'sales', 'preview', {})).rows, [{ AMOUNT: 12 }]);
  await restarted.refresh(owner, 'sales');
  assert.equal(requests.mock.callCount(), 3);
  for (const call of requests.mock.calls.slice(1)) {
    const [target, read] = call.arguments;
    assert.equal(target, url);
    assert.equal(read.headers.Authorization, init.headers.Authorization);
    assert.equal(read.headers['X-Snowflake-Authorization-Token-Type'], input.connection.tokenType);
    assert.match(JSON.parse(read.body).statement, /FROM "REPORTING"\."SALES\$"/);
  }
  await f.sources.retire(owner, 'sales', 1);
  for (const mode of ['DIRECT_QUERY', 'BLAZE'])
    await assert.rejects(restarted.execute(owner, 'sales', 'output', { mode }), { code: 'SOURCE_RETIRED' });
  assert.equal((await f.metadata.list(owner, 'secret')).length, 0);
  assert.equal(requests.mock.callCount(), 3);
});

test('personal Snowflake rejects missing consent, non-builders, foreign fields and unsafe identifiers before I/O', async t => {
  const f = await sourceFixture(t), c = await f.login(), input = settings(), data = new HostedData(f.sources, undefined, f.budgets);
  const requests = t.mock.method(globalThis, 'fetch', async () => result());
  for (const value of [false, 'true', undefined])
    await assert.rejects(data.createSource(c, 'bad', { ...input, allowBillableReads: value }), { code: 'SNOWFLAKE_CONSENT_REQUIRED' });
  for (const field of ['grantId', 'credentials', 'policy', 'columns', 'sql', 'table', 'endpointId'])
    await assert.rejects(data.createSource(c, 'bad', { ...input, [field]: 'no' }));
  for (const patch of [{ account: 'localhost' }, { account: 'evil-org.example' }, { warehouse: 'abc;DROP' },
    { role: '"ADMIN"' }, { database: 'db.db' }, { schema: '' }, { table: 'A/*' }, { tokenType: 'PASSWORD' },
    { token: 'injected\nheader' }, { token: '' }, { tokenEnv: 'TOKEN' }, { request: 'other' }])
    await assert.rejects(data.createSource(c, 'bad', { ...input, connection: { ...input.connection, ...patch } }));
  await f.metadata.put(c, { kind: 'user', id: 'other' }, { name: 'other', role: 'reader' }, 1);
  await assert.rejects(data.createSource(await f.login('one', 'other'), 'bad', input), { code: 'SOURCE_ACCESS_DENIED' });
  assert.equal(requests.mock.callCount(), 0);
  assert.deepEqual(await records(f), []);
});

test('personal Snowflake writes nothing on provider failure, revoked authority, cancellation or stale revisions', async t => {
  const f = await sourceFixture(t), c = await f.login(), input = settings(), data = new HostedData(f.sources, undefined, f.budgets);
  input.connection.tokenType = 'OAUTH';
  const requests = t.mock.method(globalThis, 'fetch', async () => result());
  requests.mock.mockImplementationOnce(async () => { throw new Error(input.connection.token); });
  await assert.rejects(data.createSource(c, 'test', input), { code: 'SNOWFLAKE_CONNECTION_FAILED' });
  assert.equal(requests.mock.calls[0].arguments[1].headers['X-Snowflake-Authorization-Token-Type'], 'OAUTH');
  requests.mock.mockImplementationOnce(async () => {
    await f.db.transaction(db => db.query('UPDATE h1_revisions SET configuration = configuration + 1'));
    return result();
  });
  await assert.rejects(data.createSource(c, 'test', input), { code: 'METADATA_REVISED' });
  const controller = new AbortController();
  data.begin(c, controller.signal);
  requests.mock.mockImplementationOnce(async () => { controller.abort(); return result(); });
  await assert.rejects(data.createSource(c, 'test', input), { code: 'EXECUTION_CANCELLED' });
  const owner = await f.login();
  let active = true;
  data.begin(owner, undefined, async () => { if (!active) throw new Error('revoked'); });
  requests.mock.mockImplementationOnce(async () => { active = false; return result(); });
  await assert.rejects(data.createSource(owner, 'test', input), /revoked/);
  assert.deepEqual(await records(f), []);
});
