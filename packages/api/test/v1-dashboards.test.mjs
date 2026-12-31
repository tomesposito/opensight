import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { authFixture } from './hosted-helpers.mjs';
import { serving } from './v1-helpers.mjs';
import { upload } from './source-helpers.mjs';
import { TenantMetadata } from '../dist/metadata.js';
import { HostedDashboards } from '../dist/hosted-dashboards.js';
import { LocalDashboards } from '../dist/local-dashboards.js';
import { createApiServer } from '../dist/index.js';
import { request as httpRequest } from 'node:http';
import { mkdtemp, rm, cp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const analyses = '/api/v1/analyses', dashboards = '/api/v1/dashboards';
const at = version => ({ 'If-Match': `"${version}"` });
const visual = (columnName = 'amount') => ({ kpiVisual: { visualId: 'total', chartConfiguration: { fieldWells: { values: [{ numericalMeasureField: { fieldId: 'value', column: { dataSetIdentifier: 'sales', columnName }, aggregationFunction: { simpleNumericalAggregation: 'SUM' } } }] } } } });
const empty = () => ({ dataSetIdentifierDeclarations: [], sheets: [{ sheetId: 'sheet', visuals: [] }], calculatedFields: [], filterGroups: [] });
const input = (id = 'analysis', withData = false, local = false) => ({ analysisId: id, name: 'Published analysis', definition: withData ? { ...empty(), dataSetIdentifierDeclarations: [{ identifier: 'sales', dataSetArn: 'urn:synthetic:sales' }], sheets: [{ sheetId: 'sheet', visuals: [visual(local ? 'revenue' : 'amount')] }] } : empty(), datasetBindings: withData ? { sales: { kind: local ? 'dataset' : 'prepared-dataset', id: 'sales' } } : {} });
function good(r, status = 200) { assert.equal(r.status, status, JSON.stringify(r.body)); return r; }
function error(r, status, code) { assert.equal(r.status, status, JSON.stringify(r.body)); assert.equal(r.body.errorCode, code, JSON.stringify(r.body)); }
async function hosted(t, env = {}, data = false) {
  const f = await authFixture(t), call = await serving(t, f, env), metadata = new TenantMetadata(f.db, f.db);
  let token = (await f.login()).token;
  const request = (path, options = {}) => call(path, { token, ...options });
  const renew = async () => { token = (await f.login()).token; };
  const identity = await f.auth.verify(token), context = () => metadata.authenticate(null, async () => identity);
  if (data) {
    const source = good(await request('/api/uploads', { method: 'POST', body: upload() }), 201); await renew();
    good(await request('/api/datasets/sales/prep', { method: 'PUT', body: { name: 'Sales', pipeline: { version: 1, input: source.body.id, steps: [] }, expectedVersion: 0 } })); await renew();
  }
  return { ...f, call, request, metadata, identity, context, renew };
}
async function local(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'opensight-v1-dashboards-')), root = join(directory, 'data');
  await cp(resolve('../../fixtures/renderable-sales'), root, { recursive: true });
  const settings = typeof options === 'function' ? options(directory, root) : options;
  let server;
  const close = async () => { if (server?.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); };
  const start = async () => { server = await createApiServer({ dataRoot: root, ...settings }); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); };
  await start(); t.after(async () => { await close(); await rm(directory, { recursive: true, force: true }); });
  const request = (path, { method = 'GET', body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const bytes = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest({ host: '127.0.0.1', port: server.address().port, path, method, headers: { ...(bytes ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bytes) } : {}), ...headers } }, res => {
      const chunks = []; res.on('data', b => chunks.push(b)); res.on('end', () => { const text = Buffer.concat(chunks).toString(); resolve({ status: res.statusCode, headers: res.headers, body: res.headers['content-type']?.includes('application/json') ? JSON.parse(text) : text }); });
    }); req.on('error', reject); req.end(bytes);
  });
  return { root, directory, request, restart: async () => { await close(); await start(); } };
}
async function publish(f, source = 'analysis', dashboardId, headers) {
  return f.request(`${analyses}/${source}/publish`, { method: 'POST', body: dashboardId ? { dashboardId } : {}, headers: { ...at(1), ...headers } });
}

test('#461 publish selects the reviewed analysis revision and binds it to the retry key', async t => {
  const f = await hosted(t), path = `${analyses}/analysis`;
  const { analysisId, ...draft } = input();
  const created = good(await f.request(analyses, { method: 'POST', body: { analysisId, ...draft, name: 'Reviewed' } }), 201);
  const save = (name, etag) => f.request(path, { method: 'PUT', body: { ...draft, name }, headers: { 'If-Match': etag } });
  const edited = good(await save('Later edit', created.headers.etag));
  const send = headers => f.request(`${path}/publish`, { method: 'POST', body: {}, headers: { 'Idempotency-Key': 'review', ...headers } });
  error(await send(), 428, 'V1_IF_MATCH_REQUIRED');
  error(await send({ 'If-Match': '1' }), 400, 'V1_IF_MATCH_INVALID');
  const stale = await send(at(1));
  error(stale, 409, 'ANALYSIS_REVISION_CONFLICT');
  assert.match(stale.body.message, /review the current revision/i);
  assert.deepEqual(good(await f.request(dashboards)).body.items, []);

  const reviewed = { 'If-Match': edited.headers.etag };
  const published = good(await send(reviewed), 201);
  assert.equal(published.body.Version, 1);
  const dashboard = `${dashboards}/${published.body.DashboardId}`;
  assert.equal(good(await f.request(`${dashboard}/versions/1`)).body.Name, 'Later edit');
  good(await save('Another change', edited.headers.etag));
  const retry = good(await send(reviewed), 201);
  assert.equal(retry.headers['idempotent-replayed'], 'true');
  assert.deepEqual(retry.body, published.body);
  error(await send(at(3)), 409, 'IDEMPOTENCY_CONFLICT');
  error(await send(), 428, 'V1_IF_MATCH_REQUIRED');
  error(await send({ 'If-Match': '*' }), 400, 'V1_IF_MATCH_INVALID');
  error(await publish(f, analysisId, published.body.DashboardId, at(2)), 409, 'ANALYSIS_REVISION_CONFLICT');
  assert.equal(good(await f.request(`${dashboard}/versions`)).body.items.length, 1);
  assert.equal(good(await f.request(dashboards)).body.items.length, 1);
});

async function authenticatedLocal(t) {
  const f = await local(t, directory => ({ security: securityOptions(directory) }));
  return { request: (path, opts = {}) => f.request(path, { ...opts, headers: { ...opts.headers, Authorization: 'Bearer author' } }) };
}

for (const [plane, fixture, backend] of [
  ['hosted', hosted, HostedDashboards],
  ['local', local, LocalDashboards],
  ['authenticated local', authenticatedLocal, LocalDashboards],
]) test(`#461 ${plane} rejects publication when a save lands between read and commit`, async t => {
  const f = await fixture(t), { analysisId, ...draft } = input();
  good(await f.request(analyses, { method: 'POST', body: { analysisId, ...draft, name: 'Reviewed' } }), 201);
  // Interleave a real PUT after route validation, then run the original storage transaction.
  const change = backend.prototype.change;
  const interleave = t.mock.method(backend.prototype, 'change', async function (id, publication, ...args) {
    assert.equal(publication.source.name, 'Reviewed');
    assert.equal(publication.expectedSourceVersion, 1);
    const saved = good(await f.request(`${analyses}/${analysisId}`, { method: 'PUT', headers: at(1), body: { ...draft, name: 'Later edit' } }));
    assert.equal(saved.headers.etag, '"2"');
    return change.call(this, id, publication, ...args);
  }, { times: 1 });
  const key = { 'Idempotency-Key': 'race' };
  error(await publish(f, analysisId, undefined, key), 409, 'ANALYSIS_REVISION_CONFLICT');
  assert.equal(interleave.mock.callCount(), 1);
  assert.deepEqual(good(await f.request(dashboards)).body.items, []);
  const retry = good(await publish(f, analysisId, undefined, { ...key, ...at(2) }), 201);
  assert.equal(retry.headers['idempotent-replayed'], undefined);
  assert.equal(good(await f.request(`${dashboards}/${retry.body.DashboardId}`)).body.Name, 'Later edit');
});

test('#461 a save during local validation returns the source conflict before the general metadata check', async t => {
  const f = await authenticatedLocal(t), { analysisId, ...draft } = input();
  good(await f.request(analyses, { method: 'POST', body: { analysisId, ...draft } }), 201);
  const count = LocalDashboards.prototype.workspaceDashboardCount;
  t.mock.method(LocalDashboards.prototype, 'workspaceDashboardCount', async function () {
    good(await f.request(`${analyses}/${analysisId}`, { method: 'PUT', body: { ...draft, name: 'Later edit' }, headers: at(1) }));
    return count.call(this);
  });
  error(await publish(f), 409, 'ANALYSIS_REVISION_CONFLICT');
  assert.deepEqual(good(await f.request(dashboards)).body.items, []);
});

for (const [plane, fixture] of [['hosted', hosted], ['local', local]]) test(`v1 dashboards ${plane}: durable publish, append, immutable old versions, deletes and severed source links`, async t => {
  const f = await fixture(t);
  const original = input(); good(await f.request(analyses, { method: 'POST', body: original }), 201);
  const first = good(await publish(f), 201), id = first.body.DashboardId; assert.equal(first.body.Version, 1); assert.equal(first.headers.etag, '"1"');
  const v1 = good(await f.request(`${dashboards}/${id}/versions/1`));
  const { analysisId, ...replacement } = original;
  good(await f.request(`${analyses}/analysis`, { method: 'PUT', body: { ...replacement, name: 'Second name' }, headers: at(1) }));
  const second = good(await publish(f, 'analysis', id, at(2)), 201); assert.equal(second.body.Version, 2);
  assert.equal(JSON.stringify((await f.request(`${dashboards}/${id}/versions/1`)).body), JSON.stringify(v1.body));
  assert.equal((await f.request(`${dashboards}/${id}`)).body.Name, 'Second name');
  if (f.restart) { await f.restart(); assert.equal(JSON.stringify((await f.request(`${dashboards}/${id}/versions/1`)).body), JSON.stringify(v1.body)); }
  else { const call = await serving(t, f); assert.deepEqual((await call(`${dashboards}/${id}/versions/1`, { token: (await f.login()).token })).body, v1.body); }
  error(await f.request(`${dashboards}/${id}`, { method: 'DELETE', headers: at(1) }), 412, 'ASSET_PRECONDITION_FAILED');
  error(await f.request(`${dashboards}/${id}`, { method: 'DELETE' }), 428, 'V1_IF_MATCH_REQUIRED');
  error(await f.request(`${dashboards}/${id}/versions/2`, { method: 'DELETE', headers: at(2) }), 409, 'DASHBOARD_LATEST_VERSION');
  good(await f.request(`${dashboards}/${id}/versions/1`, { method: 'DELETE', headers: at(2) }));
  error(await f.request(`${dashboards}/${id}/versions/1`), 404, 'RESOURCE_NOT_FOUND');
  good(await f.request(`${analyses}/analysis`, { method: 'DELETE', headers: at(2) }));
  good(await f.request(`${dashboards}/${id}`)); error(await publish(f, 'analysis', id), 404, plane === 'local' ? 'RESOURCE_NOT_FOUND' : 'RESOURCE_NOT_FOUND');
  good(await f.request(analyses, { method: 'POST', body: original }), 201);
  error(await publish(f, 'analysis', id), 409, 'DASHBOARD_SOURCE_MISMATCH');
  const currentETag = good(await f.request(`${dashboards}/${id}`)).headers.etag;
  good(await f.request(`${dashboards}/${id}`, { method: 'DELETE', headers: { 'If-Match': currentETag, 'Idempotency-Key': 'delete' } }));
  assert.equal(good(await f.request(`${dashboards}/${id}`, { method: 'DELETE', headers: { 'If-Match': currentETag, 'Idempotency-Key': 'delete' } })).headers['idempotent-replayed'], 'true');
  error(await f.request(`${dashboards}/${id}/versions/2`), 404, 'RESOURCE_NOT_FOUND');
});

test('v1 dashboards: draft publishes with diagnostics, identity mismatch, pagination, retries and concurrent publish', async t => {
  const f = await hosted(t);
  good(await f.request(analyses, { method: 'POST', body: input() }), 201);
  const bad = input('unfinished'); bad.definition.sheets[0].visuals = [{ kpiVisual: { visualId: 'unfinished' } }];
  good(await f.request(analyses, { method: 'POST', body: bad }), 201);
  // D-49: drafts publish with their diagnostics attached to the version.
  const draft = good(await publish(f, 'unfinished'), 201); assert.ok(draft.body.Errors.length);
  const draftId = draft.body.DashboardId;
  assert.ok(good(await f.request(`${dashboards}/${draftId}`)).body.Errors.length);
  assert.equal((await f.request(dashboards)).body.items.length, 1);
  const opts = { 'Idempotency-Key': 'one-publication' };
  const replies = await Promise.all([publish(f, 'analysis', undefined, opts), publish(f, 'analysis', undefined, opts)]);
  replies.forEach(r => good(r, 201)); assert.deepEqual(replies[0].body, replies[1].body); assert.equal(replies[1].headers['idempotent-replayed'], 'true');
  const id = replies[0].body.DashboardId;
  const repeated = await Promise.all([publish(f, 'analysis', id, { 'Idempotency-Key': 'republish' }), publish(f, 'analysis', id, { 'Idempotency-Key': 'republish' })]);
  repeated.forEach(r => good(r, 201)); assert.equal(repeated[0].body.Version, 2); assert.deepEqual(repeated[0].body, repeated[1].body);
  error(await publish(f, 'analysis', id, opts), 409, 'IDEMPOTENCY_CONFLICT');
  good(await f.request(analyses, { method: 'POST', body: input('other') }), 201);
  error(await publish(f, 'other', id), 409, 'DASHBOARD_SOURCE_MISMATCH');
  good(await publish(f, 'other'), 201);
  const page1 = good(await f.request(dashboards, { headers: { Limit: '1' } })).body;
  const page2 = good(await f.request(dashboards, { headers: { Limit: '1', Cursor: page1.nextCursor } })).body;
  const page3 = good(await f.request(dashboards, { headers: { Limit: '1', Cursor: page2.nextCursor } })).body;
  assert.equal(page1.items.length, 1); assert.equal(page2.items.length, 1); assert.equal(page3.items.length, 1);
  assert.notEqual(page1.items[0].id, page2.items[0].id); assert.notEqual(page2.items[0].id, page3.items[0].id);
  assert.equal(page3.nextCursor, null);
  const versions = good(await f.request(`${dashboards}/${id}/versions`, { headers: { Limit: '1' } })).body;
  assert.equal(versions.items[0].version, 1); assert.equal(typeof versions.items[0].publishedBy, 'string');
  const rest = good(await f.request(`${dashboards}/${id}/versions`, { headers: { Cursor: versions.nextCursor, Limit: '1' } })).body;
  assert.equal(rest.items[0].version, 2); assert.equal(rest.nextCursor, null);
  for (const path of [dashboards, `${dashboards}/${id}/versions`]) error(await f.request(path, { headers: { Limit: '0' } }), 400, 'INVALID_PAGINATION');
});

test('v1 dashboards: operator retention prunes oldest versions without reusing numbers', async t => {
  const f = await hosted(t, { OPENSIGHT_DASHBOARD_VERSION_CAP: '2' });
  good(await f.request(analyses, { method: 'POST', body: input() }), 201);
  const id = good(await publish(f), 201).body.DashboardId;
  for (let i = 2; i <= 4; i++) assert.equal(good(await publish(f, 'analysis', id), 201).body.Version, i);
  assert.deepEqual((await f.request(`${dashboards}/${id}/versions`)).body.items.map(v => v.version), [3, 4]);
  error(await f.request(`${dashboards}/${id}/versions/2`), 404, 'RESOURCE_NOT_FOUND');
  good(await f.request(`${dashboards}/${id}/versions/3`, { method: 'DELETE', headers: at(4) }));
  assert.equal(good(await publish(f, 'analysis', id), 201).body.Version, 5);
});

import { readerMember } from './embed-content-helpers.mjs';
test('Issue 155 HTTP: reader query/export use independent source rows, isolate replay keys and deny revoked access', async t => {
  const f = await hosted(t, {}, true), reader = await readerMember(f);
  const readerKey = { kind: 'user', id: reader.identity.userId };
  // Provision a reader-owned source using the ordinary authoring APIs before
  // assigning the reader role. Sharing a dashboard never provisions this source.
  await f.metadata.put(await f.context(), readerKey, { name: 'Reader', role: 'author' }, 1);
  let token = (await reader.login()).token;
  const source = good(await f.call('/api/uploads', { token, method: 'POST', body: { ...upload(), base64: Buffer.from('region,amount,private\neast,1,r\nwest,2,s\n').toString('base64') } }), 201).body;
  const owner = await f.metadata.get(await f.context(), { kind: 'prepared-dataset', id: 'sales', ownerId: f.identity.userId });
  const sourceId = owner.body.resource.opensightPrep.input, c = await reader.context();
  const oldKey = { kind: 'source', id: source.id, ownerId: c.userId }, current = await f.metadata.get(c, oldKey);
  await f.metadata.batch(c, [{ key: { ...oldKey, id: sourceId }, body: current.body, expectedVersion: 0 }, { key: oldKey, body: null, expectedVersion: 1 }]);
  await f.metadata.put(await f.context(), readerKey, { name: 'Reader', role: 'reader' }, 2); await f.renew();
  good(await f.request(analyses, { method: 'POST', body: input('analysis', true) }), 201);
  const id = good(await publish(f), 201).body.DashboardId, path = `${dashboards}/${id}`;
  good(await f.request(`${path}/shares/user/${c.userId}`, { method: 'PUT', body: { role: 'viewer' }, headers: at(1) }));
  token = (await reader.login()).token;
  const queryPath = `${path}/versions/1/visuals/total/query`, query = { method: 'POST', body: {}, headers: { 'Idempotency-Key': 'same-owner-reader-key' } };
  const ownerResult = good(await f.request(queryPath, query)).body;
  const readerResult = good(await f.call(queryPath, { ...query, token })).body;
  for (const result of [ownerResult, readerResult]) {
    assert.ok(Number.isInteger(result.elapsedMs) && result.elapsedMs >= 0);
    assert.equal(result.queueMs, 0);
  }
  assert.deepEqual(ownerResult.rows, [{ value: 60 }]);
  assert.deepEqual(readerResult.rows, [{ value: 3 }]);
  assert.deepEqual(good(await f.call(queryPath, { ...query, token })).body, readerResult);
  const attempts = () => f.db.transaction(c => c.query("SELECT * FROM h8_usage_events WHERE metric = 'computeAttempts'"));
  assert.equal((await attempts()).length, 2, 'one charge per principal even when the reader query is rechecked on replay');
  const artifact = { method: 'POST', body: { format: 'csv' }, headers: { 'Idempotency-Key': 'reader-export' }, token };
  assert.equal(good(await f.call(`${path}/exports`, artifact)).body, 'amount\r\n3\r\n');
  assert.equal(good(await f.call(`${path}/exports`, artifact)).headers['idempotent-replayed'], 'true');
  assert.equal((await attempts()).length, 3, 'export replay rechecks access without charging again');
  // The protocol never accepts caller-supplied source/owner/tenant bindings.
  for (const forged of [{ ownerId: f.identity.userId }, { tenantId: 'tenant-other' }, { datasetBindings: owner.body.resource }]) {
    assert.equal((await f.call(queryPath, { token, method: 'POST', body: forged })).status, 422);
  }
  await f.db.transaction(async db => {
    await db.query("UPDATE h1_resources SET body = ?, version = version + 1 WHERE tenant_id = ? AND namespace_id = ? AND kind = 'source' AND owner_id = ? AND resource_id = ?", [JSON.stringify({ ...current.body, policy: { rowLevel: true, rowRules: [] } }), c.tenantId, c.namespaceId, c.userId, sourceId]);
    await db.query('UPDATE h1_revisions SET policy = policy + 1 WHERE tenant_id = ? AND namespace_id = ?', [c.tenantId, c.namespaceId]);
  });
  token = (await reader.login()).token;
  error(await f.call(queryPath, { ...query, token }), 403, 'DASHBOARD_DATASET_ACCESS_DENIED');
  error(await f.call(`${path}/exports`, { ...artifact, token }), 403, 'DASHBOARD_DATASET_ACCESS_DENIED');
  error(await f.call(queryPath, { token, method: 'POST', body: {} }), 403, 'DASHBOARD_DATASET_ACCESS_DENIED');
});
async function put(f, kind, id, body) {
  const context = await f.context(); let version = 0;
  try { version = (await f.metadata.get(context, { kind, id })).version; } catch (e) { if (e.code !== 'RESOURCE_NOT_FOUND') throw e; }
  await f.metadata.put(context, { kind, id }, body, version);
}
test('v1 dashboards: admin user/group shares are definition-only, readers cannot access publisher data or manage grants', async t => {
  const f = await hosted(t, {}, true), reader = await readerMember(f); await f.renew();
  good(await f.request(analyses, { method: 'POST', body: input('analysis', true) }), 201);
  const id = good(await publish(f), 201).body.DashboardId;
  const path = `${dashboards}/${id}`, userShare = `${path}/shares/user/${reader.identity.userId}`;
  let token = (await reader.login()).token;
  error(await f.call(path, { token }), 404, 'RESOURCE_NOT_FOUND');
  const shared = good(await f.request(userShare, { method: 'PUT', body: { role: 'viewer' }, headers: { ...at(1), 'Idempotency-Key': 'grant' } }));
  assert.deepEqual(good(await f.request(userShare)).body, shared.body);
  assert.equal(good(await f.request(userShare, { method: 'PUT', body: { role: 'viewer' }, headers: { ...at(1), 'Idempotency-Key': 'grant' } })).headers['idempotent-replayed'], 'true');
  assert.equal(good(await f.call(path, { token })).body.Version, 1);
  error(await f.call(`${path}/versions/1/visuals/total/query`, { token, method: 'POST', body: {} }), 403, 'DASHBOARD_DATASET_ACCESS_DENIED');
  error(await f.call(`${path}/exports`, { token, method: 'POST', body: { format: 'csv' } }), 403, 'DASHBOARD_DATASET_ACCESS_DENIED');
  for (const method of ['GET', 'PUT', 'DELETE']) error(await f.call(userShare, { token, method, ...(method === 'PUT' ? { body: { role: 'co-owner' }, headers: at(2) } : {}) }), 403, 'METADATA_WRITE_FORBIDDEN');
  assert.equal((await publish({ request: (p, o) => f.call(p, { ...o, token }) })).status, 403);
  good(await publish(f, 'analysis', id), 201); assert.deepEqual((await f.request(userShare)).body, shared.body);
  good(await f.request(userShare, { method: 'DELETE', headers: { 'Idempotency-Key': 'revoke' } }));
  assert.equal(good(await f.request(userShare, { method: 'DELETE', headers: { 'Idempotency-Key': 'revoke' } })).headers['idempotent-replayed'], 'true');
  error(await f.call(path, { token }), 404, 'RESOURCE_NOT_FOUND');
  await put(f, 'group', 'readers', { name: 'Readers', userIds: [reader.identity.userId] }); await f.renew(); token = (await reader.login()).token;
  const group = `${path}/shares/group/readers`;
  good(await f.request(group, { method: 'PUT', body: { role: 'viewer' }, headers: { 'If-Match': good(await f.request(path)).headers.etag } })); assert.equal(good(await f.request(group)).body.Principal.Type, 'group');
  good(await f.call(path, { token }));
  good(await f.request(group, { method: 'DELETE' })); error(await f.request(group), 404, 'RESOURCE_NOT_FOUND');
  error(await f.call(path, { token }), 404, 'RESOURCE_NOT_FOUND');
});

function controlledInput() {
  const body = input('analysis', true), d = body.definition;
  d.parameterDeclarations = [{ integerParameterDeclaration: { name: 'Scale', parameterValueType: 'SINGLE_VALUED', defaultValues: { staticValues: [2] } } }];
  d.calculatedFields = [{ dataSetIdentifier: 'sales', name: 'scaled', expression: '{amount} * ${Scale}' }];
  d.sheets[0].visuals = [visual('scaled')];
  d.sheets[0].parameterControls = [{ textField: { parameterControlId: 'scale-control', sourceParameterName: 'Scale', title: 'Scale' } }];
  d.filterGroups = [{ filterGroupId: 'region-filter', status: 'ENABLED', crossDataset: 'SINGLE_DATASET', scopeConfiguration: { allSheets: {} }, filters: [{ categoryFilter: { filterId: 'region', column: { dataSetIdentifier: 'sales', columnName: 'region' }, configuration: { filterListConfiguration: { matchOperator: 'EQUALS', nullOption: 'NON_NULLS_ONLY', categoryValues: ['east', 'west'] } } } }] }];
  d.sheets[0].filterControls = [{ dropdown: { filterControlId: 'region-control', sourceFilterId: 'region', title: 'Region' } }];
  return body;
}
test('v1 dashboards: typed declared controls change live queries, injection and undeclared controls reject, frozen definition stays unchanged', async t => {
  const f = await hosted(t, {}, true), body = controlledInput();
  good(await f.request(analyses, { method: 'POST', body }), 201);
  const id = good(await publish(f), 201).body.DashboardId, path = `${dashboards}/${id}/versions/1/visuals/total/query`;
  const before = good(await f.request(`${dashboards}/${id}/versions/1`)).body;
  assert.deepEqual(good(await f.request(path, { method: 'POST', body: {} })).body.rows, [{ value: 120 }]);
  const selected = { controlValues: { 'scale-control': [3], 'region-control': ['east'] } };
  assert.deepEqual(good(await f.request(path, { method: 'POST', body: selected, headers: { 'Idempotency-Key': 'query' } })).body.rows, [{ value: 120 }]);
  assert.equal(good(await f.request(path, { method: 'POST', body: selected, headers: { 'Idempotency-Key': 'query' } })).headers['idempotent-replayed'], 'true');
  assert.deepEqual(good(await f.request(path, { method: 'POST', body: { controlValues: { 'region-control': ['west'] } } })).body.rows, [{ value: 40 }]);
  for (const rejected of [{ controlValues: { Scale: [1] } }, { controlValues: { unknown: ['east'] } }, { filters: [] }, { sql: 'SELECT 1' }, { ownerId: 'other' }, { controlValues: {}, parameterBindings: {} }]) error(await f.request(path, { method: 'POST', body: rejected }), 422, 'DASHBOARD_UNDECLARED_CONTROL');
  for (const value of [['1'], [1, 2], [1.5], { sql: 'SELECT 1' }]) error(await f.request(path, { method: 'POST', body: { controlValues: { 'scale-control': value } } }), 422, 'DASHBOARD_CONTROL_VALUE_INVALID');
  assert.deepEqual((await f.request(`${dashboards}/${id}/versions/1`)).body, before);
});

test('v1 dashboards #469: export returns the reader table under current controls; the legacy whole-dashboard export is explicitly named', async t => {
  const f = await hosted(t, {}, true), body = controlledInput();
  good(await f.request(analyses, { method: 'POST', body }), 201);
  const id = good(await publish(f), 201).body.DashboardId, path = `${dashboards}/${id}/exports`;
  // The reader sees west = 40 under the region control; the download is that same rectangular table.
  const west = good(await f.request(path, { method: 'POST', body: { format: 'csv', controlValues: { 'region-control': ['west'] } } }));
  assert.equal(west.body, 'scaled\r\n40\r\n');
  assert.match(west.headers['content-disposition'], new RegExp(`filename="${id}-v1\\.csv"`));
  // Default controls: both regions at the default scale, still rectangular.
  assert.equal(good(await f.request(path, { method: 'POST', body: { format: 'csv' } })).body, 'scaled\r\n120\r\n');
  // The legacy export ignores the caller's controls, keeps the row-per-cell shape, and says so in its name.
  const legacy = good(await f.request(path, { method: 'POST', body: { format: 'csv', exportKind: 'whole-dashboard-legacy', controlValues: { 'region-control': ['west'] } } }));
  assert.equal(legacy.body, 'sheetId,visualId,row,column,value\r\nsheet,total,1,scaled,120\r\n');
  assert.match(legacy.headers['content-disposition'], new RegExp(`filename="${id}-v1-whole-dashboard-legacy\\.csv"`));
  error(await f.request(path, { method: 'POST', body: { format: 'csv', controlValues: { unknown: ['east'] } } }), 422, 'DASHBOARD_UNDECLARED_CONTROL');
  error(await f.request(path, { method: 'POST', body: { format: 'csv', exportKind: 'whole' } }), 422, 'DASHBOARD_EXPORT_FORMAT_INVALID');
});

function workbook(response) {
  good(response);
  assert.equal(response.headers['content-type'], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(Number(response.headers['content-length']), response.body.length);
  return XLSX.read(response.body, { type: 'buffer' });
}
function cells(book, name) {
  return XLSX.utils.sheet_to_json(book.Sheets[name], { header: 1, defval: null });
}

test('v1 dashboards #509: XLSX keeps separate visual tables on the same dashboard sheet under current controls', async t => {
  const f = await hosted(t, {}, true), body = controlledInput();
  body.definition.sheets[0].visuals.push({ tableVisual: { visualId: 'by-region', chartConfiguration: { fieldWells: {
    tableAggregatedFieldWells: {
      groupBy: [{ categoricalDimensionField: { fieldId: 'region', column: { dataSetIdentifier: 'sales', columnName: 'region' } } }],
      values: visual().kpiVisual.chartConfiguration.fieldWells.values,
    },
  } } } });
  good(await f.request(analyses, { method: 'POST', body }), 201);
  const id = good(await publish(f), 201).body.DashboardId, path = `${dashboards}/${id}/exports`;
  const download = controlValues => f.request(path, { method: 'POST', binary: true, body: { format: 'xlsx', controlValues } });
  const defaults = workbook(await download());
  assert.deepEqual(defaults.SheetNames, ['sheet-total', 'sheet-by-region']);
  assert.deepEqual(cells(defaults, 'sheet-total'), [['scaled'], [120]]);
  assert.deepEqual(cells(defaults, 'sheet-by-region'), [['region', 'amount'], ['east', 40], ['west', 20]]);

  const west = workbook(await download({ 'region-control': ['west'], 'scale-control': [3] }));
  assert.deepEqual(west.SheetNames, defaults.SheetNames);
  assert.deepEqual(cells(west, 'sheet-total'), [['scaled'], [60]]);
  assert.deepEqual(cells(west, 'sheet-by-region'), [['region', 'amount'], ['west', 20]]);
  error(await download({ unknown: ['west'] }), 422, 'DASHBOARD_UNDECLARED_CONTROL');
});

test('v1 dashboards #509: single-visual XLSX matches the west query, replays bytes and honors explicit legacy defaults', async t => {
  const f = await hosted(t, {}, true);
  good(await f.request(analyses, { method: 'POST', body: controlledInput() }), 201);
  const id = good(await publish(f), 201).body.DashboardId, path = `${dashboards}/${id}`;
  const controlValues = { 'region-control': ['west'] };
  const query = good(await f.request(`${path}/versions/1/visuals/total/query`, { method: 'POST', body: { controlValues } }));
  assert.deepEqual(query.body.rows, [{ value: 40 }]);
  const body = { format: 'xlsx', version: 1, controlValues };
  const request = { method: 'POST', binary: true, body, headers: { 'Idempotency-Key': 'xlsx-west' } };
  const first = await f.request(`${path}/exports`, request), west = workbook(first);
  assert.equal(first.headers['content-disposition'], `attachment; filename="${id}-v1.xlsx"`);
  assert.equal(first.headers.etag, '"1"');
  assert.deepEqual(west.SheetNames, ['sheet-total']);
  assert.deepEqual(cells(west, 'sheet-total'), [['scaled'], [query.body.rows[0].value]]);
  const replay = good(await f.request(`${path}/exports`, request));
  assert.equal(replay.headers['idempotent-replayed'], 'true');
  assert.ok(replay.body.equals(first.body));

  const legacy = await f.request(`${path}/exports`, { method: 'POST', binary: true, body: { ...body, exportKind: 'whole-dashboard-legacy' } });
  assert.deepEqual(cells(workbook(legacy), 'sheet-total'), [['scaled'], [120]]);
  assert.equal(legacy.headers['content-disposition'], `attachment; filename="${id}-v1-whole-dashboard-legacy.xlsx"`);
});

async function pdfFixture(t) {
  // Portable protocol fixture; a real Chromium smoke render is also recorded in the slice notes.
  const rendererRoot = await mkdtemp(join(tmpdir(), 'opensight-pdf-protocol-'));
  t.after(() => rm(rendererRoot, { recursive: true, force: true }));
  const renderer = join(rendererRoot, 'renderer');
  await writeFile(renderer, `#!${process.execPath}
const fs = require('node:fs');
let buffer = '';
const input = fs.createReadStream(null, { fd: 3 });
input.on('data', bytes => {
  buffer += bytes.toString(); let end;
  while ((end = buffer.indexOf('\\0')) >= 0) {
    const m = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
    if (m.method === 'Page.setDocumentContent') fs.writeFileSync(__dirname + '/report.html', m.params.html);
    const result = m.method === 'Target.createTarget' ? { targetId: 'target' } : m.method === 'Target.attachToTarget' ? { sessionId: 'session' }
      : m.method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'frame' } } }
      : m.method === 'Page.printToPDF' ? { data: Buffer.from('%PDF-1.4\\nprotocol fixture\\n%%EOF').toString('base64') } : {};
    fs.writeSync(4, JSON.stringify({ id: m.id, result }) + '\\0');
  }
});
`, { mode: 0o700 });
  return { renderer, report: () => readFile(join(rendererRoot, 'report.html'), 'utf8') };
}

test('v1 dashboards: synchronous CSV/PDF artifacts use frozen definitions and live data, never stored renders', async t => {
  const { renderer } = await pdfFixture(t);
  const f = await hosted(t, { OPENSIGHT_PDF_CHROMIUM: process.env.OPENSIGHT_TEST_PDF_CHROMIUM ?? renderer }, true);
  good(await f.request(analyses, { method: 'POST', body: input('analysis', true) }), 201);
  const id = good(await publish(f), 201).body.DashboardId, path = `${dashboards}/${id}/exports`;
  const { analysisId, ...replacement } = input('analysis', true); replacement.definition.calculatedFields = [{ dataSetIdentifier: 'sales', name: 'double', expression: '{amount} * 2' }]; replacement.definition.sheets[0].visuals = [visual('double')];
  good(await f.request(`${analyses}/analysis`, { method: 'PUT', body: replacement, headers: at(1) })); good(await publish(f, 'analysis', id, at(2)), 201);
  const before = await f.metadata.get(await f.context(), { kind: 'dashboard', id });
  const first = good(await f.request(path, { method: 'POST', body: { version: 1, format: 'csv' }, headers: { 'Idempotency-Key': 'csv' } }));
  assert.match(first.headers['content-type'], /text\/csv/); assert.match(first.body, /60/); assert.equal(first.headers.etag, '"1"');
  const latest = good(await f.request(path, { method: 'POST', body: { format: 'csv' } })); assert.match(latest.body, /120/); assert.equal(latest.headers.etag, '"2"');
  const replay = good(await f.request(path, { method: 'POST', body: { version: 1, format: 'csv' }, headers: { 'Idempotency-Key': 'csv' } })); assert.equal(replay.body, first.body); assert.equal(replay.headers['idempotent-replayed'], 'true');
  const pdf = good(await f.request(path, { method: 'POST', body: { version: 1, format: 'pdf' } })); assert.equal(pdf.headers['content-type'], 'application/pdf'); assert.match(pdf.body, /^%PDF-/);
  assert.deepEqual(await f.metadata.get(await f.context(), { kind: 'dashboard', id }), before);
  const fresh = upload(); fresh.base64 = Buffer.from('region,amount,private\neast,100,a\n').toString('base64');
  const source = good(await f.request('/api/uploads', { method: 'POST', body: fresh }), 201); await f.renew();
  good(await f.request('/api/datasets/sales/prep', { method: 'PUT', body: { name: 'Live replacement', pipeline: { version: 1, input: source.body.id, steps: [] }, expectedVersion: 1 } })); await f.renew();
  // Switching the recipe to a new source changes the definition. Refreshing
  // the rows behind the reviewed source must still change a fresh export.
  assert.equal(good(await f.request(path, { method: 'POST', body: { version: 1, format: 'csv' } })).body, first.body);
  const context = await f.context(), reviewed = before.body.published.versions[0].revisions.recipes[0].pipeline.input;
  const key = { kind: 'source', id: reviewed, ownerId: context.userId };
  const replacementSource = await f.metadata.get(context, { ...key, id: source.body.id });
  await f.metadata.put(context, key, replacementSource.body, (await f.metadata.get(context, key)).version);
  await f.renew();
  assert.match(good(await f.request(path, { method: 'POST', body: { version: 1, format: 'csv' } })).body, /100/);
  assert.deepEqual(await f.metadata.get(await f.context(), { kind: 'dashboard', id }), before);
  error(await f.request(path, { method: 'POST', body: { format: 'png' } }), 422, 'DASHBOARD_EXPORT_FORMAT_INVALID');
  error(await f.request(path, { method: 'POST', body: { version: 999, format: 'csv' } }), 404, 'RESOURCE_NOT_FOUND');
});

async function authorMember(f) {
  const m = await readerMember(f);
  await put(f, 'user', m.identity.userId, { name: 'Author', role: 'author' }); await f.renew();
  return m;
}
test('v1 dashboards: source co-owner and folder checks, access-filtered lists, revocation and replay', async t => {
  const f = await hosted(t), member = await authorMember(f), memberId = member.identity.userId;
  const grant = role => ({ principal: { type: 'user', id: memberId }, role });
  good(await f.request(analyses, { method: 'POST', body: input() }), 201);
  let source = await f.metadata.get(await f.context(), { kind: 'analysis', id: 'analysis' });
  await put(f, 'analysis', 'analysis', { ...source.body, grants: [grant('viewer')] }); await f.renew();
  let token = (await member.login()).token;
  const call = (path, opts = {}) => f.call(path, { ...opts, token });
  error(await publish({ request: call }), 404, 'RESOURCE_NOT_FOUND');
  source = await f.metadata.get(await f.context(), { kind: 'analysis', id: 'analysis' });
  await put(f, 'analysis', 'analysis', { ...source.body, grants: [grant('co-owner')] }); await f.renew(); token = (await member.login()).token;
  const options = { ...at(3), 'Idempotency-Key': 'author-publish' };
  const id = good(await publish({ request: call }, 'analysis', undefined, options), 201).body.DashboardId;
  good(await publish(f, 'analysis', undefined, at(3)), 201); // A private second dashboard is not visible to the author.
  const list = good(await call(dashboards, { headers: { Limit: '1' } })).body; assert.equal(list.items.length, 1); assert.equal(list.items[0].id, id); assert.equal(list.nextCursor, null);
  const asset = await f.metadata.get(await f.context(), { kind: 'dashboard', id });
  await put(f, 'folder', 'private', { name: 'Private', grants: [] });
  await put(f, 'dashboard', id, { ...asset.body, folderId: 'private' }); await f.renew(); token = (await member.login()).token;
  error(await call(`${dashboards}/${id}`), 404, 'RESOURCE_NOT_FOUND');
  error(await publish({ request: call }, 'analysis', undefined, options), 404, 'RESOURCE_NOT_FOUND');
  error(await call(`${dashboards}/${id}`, { method: 'DELETE', headers: at(1) }), 403, 'METADATA_WRITE_FORBIDDEN');
  await put(f, 'folder', 'private', { name: 'Private', grants: [grant('viewer')] }); await f.renew(); token = (await member.login()).token;
  good(await call(`${dashboards}/${id}`)); error(await call(`${dashboards}/${id}`, { method: 'DELETE', headers: at(1) }), 403, 'METADATA_WRITE_FORBIDDEN');
  for (const header of ['x-user-id', 'x-tenant-id', 'x-namespace-id', 'x-role']) error(await f.request(dashboards, { headers: { [header]: 'forged' } }), 403, 'FORGED_PRINCIPAL');
});

test('v1 dashboards: every route participates in the tenant rate limit', async t => {
  const f = await hosted(t, { OPENSIGHT_V1_RATE_LIMIT_PER_MINUTE: '1' });
  good(await f.request(dashboards));
  for (const [method, path, body] of [
    ['POST', `${analyses}/analysis/publish`, {}], ['GET', dashboards], ['GET', `${dashboards}/d`], ['DELETE', `${dashboards}/d`],
    ['GET', `${dashboards}/d/versions`], ['GET', `${dashboards}/d/versions/1`], ['DELETE', `${dashboards}/d/versions/1`],
    ...['user', 'group'].flatMap(kind => ['GET', 'PUT', 'DELETE'].map(method => [method, `${dashboards}/d/shares/${kind}/p`, method === 'PUT' ? { role: 'viewer' } : undefined])),
    ['POST', `${dashboards}/d/versions/1/visuals/v/query`, {}], ['POST', `${dashboards}/d/exports`, { format: 'csv' }],
  ]) { const r = await f.request(path, { method, body, headers: at(1) }); error(r, 429, 'RATE_LIMIT_EXCEEDED'); assert.ok(Number(r.headers['retry-after']) >= 1); }
});

function securityOptions(directory) {
  return { storePath: join(directory, 'security.json'), authenticate: req => ['author', 'peer', 'admin', 'reader'].includes(req.headers.authorization?.slice(7)) ? { namespaceId: 'default', userId: req.headers.authorization.slice(7) } : undefined,
    initialState: { version: 1, namespaces: [{ id: 'default', name: 'Default' }], users: ['author', 'peer', 'admin', 'reader'].map(id => ({ id, namespaceId: 'default', name: id, role: id === 'admin' ? 'administrator' : id === 'reader' ? 'reader' : 'author' })), groups: [{ namespaceId: 'default', id: 'readers', name: 'Readers', userIds: ['reader'] }], datasets: [] } };
}
test('#515 local nested co-owners can update an analysis and manage a dashboard after restart', async t => {
  const f = await local(t, directory => ({ security: securityOptions(directory) }));
  const request = (path, opts = {}, user = 'author') => f.request(path, { ...opts, headers: { ...opts.headers, Authorization: `Bearer ${user}` } });
  const put = (path, body) => request(path, { method: 'PUT', body }, 'admin');
  good(await put('/api/groups/team', { name: 'Team', userIds: ['peer'] }));
  good(await put('/api/groups/product', { name: 'Product', userIds: [], groupIds: ['team'] }));
  good(await request(analyses, { method: 'POST', body: input() }), 201);
  const id = good(await publish({ request }), 201).body.DashboardId;
  const analysis = `${analyses}/analysis`, dashboard = `${dashboards}/${id}`;
  for (const path of [analysis, dashboard]) {
    good(await request(`${path}/shares/group/product`, { method: 'PUT', body: { role: 'co-owner' }, headers: at(1) }));
  }
  await f.restart();
  const { analysisId, ...draft } = input();
  const headers = { 'If-Match': good(await request(analysis, {}, 'peer')).headers.etag };
  good(await request(analysis, { method: 'PUT', body: { ...draft, name: 'Peer edit' }, headers }, 'peer'));
  good(await request(`${dashboard}/shares/group/product`, {}, 'peer'));
  good(await put('/api/groups/team', { name: 'Team', userIds: [] }));
  for (const path of [analysis, dashboard]) assert.equal((await request(path, {}, 'peer')).status, 404);
});

test('v1 dashboards local authenticated: grants and frozen versions survive restart, pinned embed uses published version', async t => {
  const { randomBytes } = await import('node:crypto');
  const old = process.env.OPENSIGHT_EMBED_SECRET; process.env.OPENSIGHT_EMBED_SECRET = randomBytes(48).toString('base64');
  t.after(() => { if (old === undefined) delete process.env.OPENSIGHT_EMBED_SECRET; else process.env.OPENSIGHT_EMBED_SECRET = old; });
  const f = await local(t, directory => ({ security: securityOptions(directory), embedding: { origin: 'https://api.example.test', allowedParentOrigins: ['https://app.example.test'] } }));
  const request = (path, opts = {}, user = 'author') => f.request(path, { ...opts, headers: { ...opts.headers, Authorization: `Bearer ${user}` } });
  good(await request(analyses, { method: 'POST', body: input() }), 201);
  const id = good(await publish({ request }), 201).body.DashboardId;
  const { analysisId, ...replacement } = input(); replacement.name = 'Second';
  good(await request(`${analyses}/analysis`, { method: 'PUT', body: replacement, headers: at(1) })); good(await publish({ request }, 'analysis', id, at(2)), 201);
  const url = `/dashboards/${id}/embed-url`, body = { parentOrigin: 'https://app.example.test' };
  const signed = good(await request(url, { method: 'POST', body: { ...body, version: 1 } })).body.url;
  const latest = good(await request(url, { method: 'POST', body })).body.url;
  const claims = value => JSON.parse(Buffer.from(new URL(value).searchParams.get('token').split('.')[0], 'base64url'));
  assert.equal(claims(signed).dashboardVersion, 1); assert.equal(claims(latest).dashboardVersion, 2);
  assert.equal(claims(signed).expiresAt - claims(signed).issuedAt, 300);
  const render = async value => { const u = new URL(value); return f.request(u.pathname + u.search); };
  assert.match(good(await render(signed)).body, /Published analysis/); assert.match(good(await render(latest)).body, /Second/);
  const pendingPinned = good(await request(url, { method: 'POST', body: { ...body, version: 1 } })).body.url;
  const pendingLatest = good(await request(url, { method: 'POST', body })).body.url;
  const share = `${dashboards}/${id}/shares/group/readers`;
  good(await request(share, { method: 'PUT', body: { role: 'viewer' }, headers: at(2) }, 'admin'));
  good(await request(`${dashboards}/${id}`, {}, 'reader'));
  good(await request(share, {}, 'author')); // D-58: a build-capable co-owner manages grants.
  await f.restart(); good(await request(share, {}, 'admin')); good(await request(`${dashboards}/${id}`, {}, 'reader'));
  error(await render(signed), 401, 'INVALID_EMBED_TOKEN'); error(await render(latest), 401, 'INVALID_EMBED_TOKEN');
  assert.equal((await request(`/dashboards/${id}/definition`)).body.Name, 'Second');
  good(await request(`${dashboards}/${id}/versions/1`, { method: 'DELETE', headers: at(2) }));
  error(await render(pendingPinned), 404, 'RESOURCE_NOT_FOUND'); good(await render(pendingLatest));
  const state = JSON.parse(await readFile(join(f.directory, 'security.json'), 'utf8'));
  assert.deepEqual(state.assets.find(a => a.kind === 'dashboard').dashboard.versions.map(v => v.version), [2]);
});

test('v1 dashboards local legacy: live query/export, maintenance fencing and transient artifacts', async t => {
  const f = await local(t), body = input('analysis', true, true);
  body.definition.dataSetIdentifierDeclarations[0].dataSetArn = JSON.parse(await readFile(join(f.root, 'local-data.json'), 'utf8')).dataSetArn;
  good(await f.request(analyses, { method: 'POST', body }), 201);
  const id = good(await publish(f), 201).body.DashboardId, path = `${dashboards}/${id}`;
  const result = good(await f.request(`${path}/versions/1/visuals/total/query`, { method: 'POST', body: {} })); assert.ok(result.body.rows[0].value > 0);
  assert.ok(Number.isInteger(result.body.elapsedMs) && result.body.elapsedMs >= 0);
  assert.equal(result.body.queueMs, 0);
  const before = await readFile(join(f.root, '.opensight-analyses.json'), 'utf8');
  const csv = good(await f.request(`${path}/exports`, { method: 'POST', body: { format: 'csv' } })); assert.match(csv.body, /^revenue\r\n900\r\n$/);
  const legacyCsv = good(await f.request(`${path}/exports`, { method: 'POST', body: { format: 'csv', exportKind: 'whole-dashboard-legacy' } })); assert.match(legacyCsv.body, /sheetId,visualId,row,column,value/);
  assert.equal(await readFile(join(f.root, '.opensight-analyses.json'), 'utf8'), before);
  error(await f.request(`${path}/exports`, { method: 'POST', body: { format: 'pdf' } }), 503, 'DASHBOARD_PDF_RENDERER_REQUIRED');
  await writeFile(`${f.root}.h1-frozen`, 'synthetic-maintenance');
  error(await publish(f, 'analysis', id), 503, 'LEGACY_STORE_FROZEN');
  assert.equal((await f.request(`${path}/versions`)).body.items.length, 1);
  await rm(`${f.root}.h1-frozen`);
});

test('v1 dashboards local prepared: same-ID administrator data cannot substitute for publisher data, including legacy query and embed seams', async t => {
  const f = await local(t, directory => ({ security: securityOptions(directory), prepStorePath: join(directory, 'prep.json') }));
  const request = (path, opts = {}, user = 'author') => f.request(path, { ...opts, headers: { ...opts.headers, Authorization: `Bearer ${user}` } });
  for (const user of ['author', 'admin']) {
    const upload = good(await request('/api/uploads', { method: 'POST', body: { config: { format: 'csv' }, base64: Buffer.from(`region,amount\neast,${user === 'author' ? 2 : 99}\n`).toString('base64') } }, user), 201);
    good(await request('/api/datasets/owned-sales/prep', { method: 'PUT', body: { name: 'Sales', pipeline: { version: 1, input: upload.body.id, steps: [] } } }, user), 201);
  }
  const source = input('analysis', true); source.datasetBindings.sales.id = 'owned-sales';
  good(await request(analyses, { method: 'POST', body: source }), 201);
  const id = good(await publish({ request }), 201).body.DashboardId;
  const query = `${dashboards}/${id}/versions/1/visuals/total/query`;
  assert.deepEqual(good(await request(query, { method: 'POST', body: {} })).body.rows, [{ value: 2 }]);
  const recipe = good(await request('/api/datasets/owned-sales/prep')).body.resource.opensightPrep;
  recipe.steps.push({ kind: 'filter', id: 'remove-east', config: { filters: [{ columnName: 'region', value: 'west' }] } });
  good(await request('/api/datasets/owned-sales/prep', { method: 'PUT', body: { name: 'Edited', pipeline: recipe } }));
  assert.deepEqual(good(await request(query, { method: 'POST', body: {} })).body.rows, [{ value: 2 }]);
  good(await request(`${dashboards}/${id}`, {}, 'admin'));
  error(await request(query, { method: 'POST', body: {} }, 'admin'), 403, 'DASHBOARD_DATASET_ACCESS_DENIED');
  error(await request(`/dashboards/${id}/visuals/total/query`, { method: 'POST', body: {} }, 'admin'), 403, 'DASHBOARD_DATASET_ACCESS_DENIED');
  error(await request(`${dashboards}/${id}/exports`, { method: 'POST', body: { format: 'csv' } }, 'admin'), 403, 'DASHBOARD_DATASET_ACCESS_DENIED');
});

for (const plane of ['hosted', 'local']) test(`#460 ${plane} publication validates the reviewed graph even when STORED columns are stale`, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opensight-460-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const f = plane === 'hosted' ? await hosted(t, { OPENSIGHT_STORED_TABLES_PATH: dir })
    : await local(t, { security: securityOptions(dir), prepStorePath: join(dir, 'prep.json') });
  if (plane === 'local') {
    const request = f.request;
    f.request = (path, opts = {}) => request(path, { ...opts, headers: { ...opts.headers, Authorization: 'Bearer author' } });
  }
  const file = upload();
  const source = good(await f.request('/api/uploads', { method: 'POST',
    body: plane === 'hosted' ? file : { config: file.config, base64: file.base64 } }), 201).body.id;
  await f.renew?.();
  const save = async (id, input, steps = [], version = 0) => good(await f.request(`/api/datasets/${id}/prep`, {
    method: 'PUT', body: { name: id, pipeline: { version: 1, input, steps }, ...(plane === 'hosted' ? { expectedVersion: version } : {}) },
  }), plane === 'local' && version === 0 ? 201 : 200);
  await save('orders', source);
  good(await f.request('/api/datasets/orders/execution', { method: 'PUT',
    body: { mode: 'STORED', intervalMinutes: null, ...(plane === 'hosted' ? { expectedVersion: 1 } : {}) } }));
  good(await f.request('/api/datasets/orders/publish', { method: 'POST', body: {} }));
  await save('combined', { dataset: 'orders' });
  for (const id of ['orders', 'combined']) {
    const analysis = input(id, true);
    analysis.datasetBindings.sales.id = id;
    good(await f.request(analyses, { method: 'POST', body: analysis }), 201);
  }
  const first = good(await publish(f, 'combined'), 201).body.DashboardId;
  await save('orders', source, [{ id: 'drop', kind: 'select', config: { columns: ['region'] } }], 2);
  // The prior materialization still contains amount, but neither reviewed pipeline does.
  for (const id of ['orders', 'combined']) error(await publish(f, id), 422, 'UNRESOLVED_BINDING');
  const rows = good(await f.request(`${dashboards}/${first}/versions/1/visuals/total/query`, { method: 'POST', body: {} })).body.rows;
  assert.deepEqual(rows, [{ value: 60 }]);
});

test('v1 dashboards: tenant boundaries apply to versions, shares, queries, exports and publication retries', async t => {
  const f = await hosted(t); good(await f.request(analyses, { method: 'POST', body: input() }), 201);
  const id = good(await publish(f, 'analysis', undefined, { 'Idempotency-Key': 'tenant-publish' }), 201).body.DashboardId;
  const tenant = await f.provisioning.provision('dashboards-other-tenant', { ...f.input, name: 'Other tenant', displayName: 'Other tenant' });
  const invitation = f.mail.messages.at(-1).html.match(/<code>([^<]+)<\/code>/)[1];
  await f.auth.accept(invitation, f.password, f.code(), 'local'); f.advance();
  const token = (await f.auth.login(f.email, f.password, f.code(), tenant.tenantId, 'local')).token; f.advance();
  for (const [path, method, body] of [
    [`${dashboards}/${id}`, 'GET'], [`${dashboards}/${id}/versions`, 'GET'], [`${dashboards}/${id}/versions/1`, 'GET'],
    [`${dashboards}/${id}/shares/user/p`, 'PUT', { role: 'viewer' }], [`${dashboards}/${id}/versions/1/visuals/v/query`, 'POST', {}],
    [`${dashboards}/${id}/exports`, 'POST', { format: 'csv' }], [`${analyses}/analysis/publish`, 'POST', {}],
  ]) error(await f.call(path, { token, method, body, headers: { ...at(1), 'Idempotency-Key': 'tenant-publish' } }), 404, 'RESOURCE_NOT_FOUND');
});

test('v1 dashboards: current data-policy revocation blocks query/export replays and publication with diagnostics', async t => {
  const f = await hosted(t, {}, true);
  good(await f.request(analyses, { method: 'POST', body: input('analysis', true) }), 201);
  const id = good(await publish(f), 201).body.DashboardId, path = `${dashboards}/${id}`;
  const query = { method: 'POST', body: {}, headers: { 'Idempotency-Key': 'query-before-revocation' } };
  const artifact = { method: 'POST', body: { format: 'csv' }, headers: { 'Idempotency-Key': 'export-before-revocation' } };
  good(await f.request(`${path}/versions/1/visuals/total/query`, query)); good(await f.request(`${path}/exports`, artifact));
  const prepared = await f.metadata.get(await f.context(), { kind: 'prepared-dataset', id: 'sales', ownerId: f.identity.userId });
  const sourceId = prepared.body.resource.opensightPrep.input;
  good(await f.request(`/api/sources/${sourceId}/bind`, { method: 'POST', body: { expectedVersion: 1, policy: { rowLevel: true, rowRules: [] } } })); await f.renew();
  error(await f.request(`${path}/versions/1/visuals/total/query`, query), 403, 'PREP_SECURITY_REJECTED');
  error(await f.request(`${path}/exports`, artifact), 403, 'PREP_SECURITY_REJECTED');
  const rejected = await publish(f, 'analysis', id); error(rejected, 403, 'PREP_SECURITY_REJECTED'); assert.equal(rejected.body.Errors.length, 1);
  assert.equal(good(await f.request(`${path}/versions`)).body.items.length, 1);
});

test('v1 dashboards: successful readmission after a revision change never replays prior data bytes', async t => {
  const f = await hosted(t, {}, true);
  good(await f.request(analyses, { method: 'POST', body: input('analysis', true) }), 201);
  const id = good(await publish(f), 201).body.DashboardId, path = `${dashboards}/${id}`;
  const query = { method: 'POST', body: {}, headers: { 'Idempotency-Key': 'revision-query' } };
  const artifact = { method: 'POST', body: { format: 'csv' }, headers: { 'Idempotency-Key': 'revision-export' } };
  good(await f.request(`${path}/versions/1/visuals/total/query`, query)); good(await f.request(`${path}/exports`, artifact));
  // An authorization revision with readmission still successful models the
  // security boundary needed for reductions that return fewer permitted rows.
  await put(f, 'group', 'new-group', { name: 'Group', userIds: [] }); await f.renew();
  good(await f.request(`${path}/versions/1/visuals/total/query`, { method: 'POST', body: {} }));
  error(await f.request(`${path}/versions/1/visuals/total/query`, query), 409, 'DASHBOARD_REPLAY_REVISED');
  error(await f.request(`${path}/exports`, artifact), 409, 'DASHBOARD_REPLAY_REVISED');
});

test('v1 dashboards: hosted embed/report legacy paths cannot reinterpret a published prepared binding', async t => {
  const { EmbedContent } = await import('../dist/embed-content.js');
  const { EmbedSources } = await import('../dist/embed-sources.js');
  const { HostedData } = await import('../dist/hosted-data.js');
  const { JobRenderer } = await import('../dist/job-renderer.js');
  const f = await hosted(t, {}, true);
  good(await f.request(analyses, { method: 'POST', body: input('analysis', true) }), 201);
  const id = good(await publish(f), 201).body.DashboardId;
  const { TenantBudgets } = await import('../dist/budgets.js');
  const { budgetConfig } = await import('./budget-helpers.mjs');
  const { HostedSources } = await import('../dist/hosted-sources.js');
  const { HostedPrep } = await import('../dist/hosted-prep.js');
  const alias = good(await f.request('/api/uploads', { method: 'POST', body: {
    ...upload(), base64: Buffer.from('region,amount\neast,999\n').toString('base64'),
  } }), 201).body;
  await f.renew();
  await put(f, 'dataset', 'sales', { definition: { DataSet: { DataSetId: 'sales' } }, sources: [{ kind: 'source', id: alias.id, ownerId: f.identity.userId }] }); await f.renew();
  const context = await f.context(), asset = await f.metadata.get(context, { kind: 'dashboard', id });
  const key = f.config.encryptionKey.toString('base64'), budgets = new TenantBudgets(budgetConfig, c => f.metadata.assertContext(c));
  t.after(() => budgets.close());
  const data = new HostedData(new HostedSources(f.metadata, key, []), undefined, budgets);
  const content = new EmbedContent(new HostedData(new EmbedSources(f.metadata, key, []), undefined, budgets), new HostedPrep(data));
  const jobs = new JobRenderer(data, content), report = { kind: 'report', dashboardId: id };
  const grant = { anonymous: false, tags: {}, experience: { kind: 'dashboard', dashboardId: id } };
  assert.deepEqual((await content.visuals(context, grant, asset))[0].rows, [{ value: 60 }]);
  const { html } = await jobs.render(context, report, new Date());
  assert.match(html, />60</); assert.doesNotMatch(html, /999/);
  const corrupted = { ...asset.body, datasets: [{ kind: 'dataset', id: 'sales' }] };
  await f.metadata.put(context, { kind: 'dashboard', id }, corrupted, asset.version);
  const fresh = await f.context();
  await assert.rejects(content.content(fresh, grant), { code: 'DASHBOARD_DATASET_ACCESS_DENIED' });
  await assert.rejects(jobs.authorize(fresh, report), { code: 'DASHBOARD_DATASET_ACCESS_DENIED' });
});

async function inputGrantFixture(t, { ai = false, controlled = false, env = {}, analysis = input('analysis', true) } = {}) {
  const f = await hosted(t, env), reader = await readerMember(f), userId = reader.identity.userId;
  if (ai) await put(f, 'user', userId, { name: 'Reader', role: 'reader_ai' });
  await f.renew();
  const sourceId = good(await f.request('/api/uploads', { method: 'POST', body: upload() }), 201).body.id;
  await f.renew();
  good(await f.request('/api/datasets/sales/prep', { method: 'PUT', body: { name: 'Sales', pipeline: { version: 1, input: sourceId, steps: [] }, expectedVersion: 0 } }));
  await f.renew();
  if (controlled) {
    const d = controlledInput().definition;
    analysis.definition.filterGroups = d.filterGroups;
    analysis.definition.sheets[0].filterControls = d.sheets[0].filterControls;
  }
  good(await f.request(analyses, { method: 'POST', body: analysis }), 201);
  const id = good(await publish(f, analysis.analysisId), 201).body.DashboardId, path = `${dashboards}/${id}`, version = `${path}/versions/1`;
  const grant = `${version}/input-grants/user/${userId}`, share = `${path}/shares/user/${userId}`;
  const east = { sourceId, columns: ['region', 'amount'], predicate: { column: 'region', operator: 'eq', value: 'east' } };
  return { ...f, id, reader, userId, sourceId, path, version, grant, share, east };
}

test('#483 hosted reader plans the stored AI Assistant visual using only the granted rows', async t => {
  const analysis = input('ask-o', true);
  const provenance = {
    question: 'Sum amount',
    interpretation: {
      measure: 'amount', aggregation: 'SUM', dimensions: [], granularity: null, filters: [], topN: null,
      suggestedVisualType: 'kpi', confidence: 1, explanation: 'Showing total amount.',
      grounding: { fieldsUsed: ['amount'], synonymsMatched: [], unmatchedTerms: [] },
    },
  };
  analysis.definition.sheets[0].visuals[0].kpiVisual.opensightO = provenance;
  const f = await inputGrantFixture(t, { analysis });
  const query = `${f.version}/visuals/total/query`, token = (await f.reader.login()).token;
  const read = () => f.call(query, { token, method: 'POST', body: {} });
  error(await read(), 404, 'RESOURCE_NOT_FOUND');
  good(await f.request(f.share, { method: 'PUT', headers: at(1), body: { role: 'viewer' } }));
  const published = good(await f.call(f.version, { token })).body;
  assert.deepEqual(published.Errors, []);
  assert.deepEqual(published.Definition.Sheets[0].Visuals[0].KPIVisual.OpenSightO, provenance);
  error(await read(), 403, 'DASHBOARD_DATASET_ACCESS_DENIED');
  good(await f.request(f.grant, { method: 'PUT', headers: at(2), body: { inputs: [f.east] } }));
  assert.deepEqual(good(await read()).body.rows, [{ value: 40 }]);
});

test('Issue 459 HTTP: private pre-share diagnostics, validated versioned promotion, revocation and safe write retries', async t => {
  const f = await inputGrantFixture(t);
  const before = good(await f.request(f.grant));
  assert.deepEqual(before.body, { status: 'INPUT_NOT_GRANTED' });
  assert.equal(before.headers.etag, '"1"');
  const options = { method: 'PUT', body: { inputs: [f.east] }, headers: { ...at(1), 'Idempotency-Key': 'promote' } };
  error(await f.request(f.grant, { ...options, headers: {} }), 428, 'V1_IF_MATCH_REQUIRED');
  error(await f.request(f.grant, { ...options, headers: at(2) }), 412, 'ASSET_PRECONDITION_FAILED');
  error(await f.request(`${f.version}/input-grants/user/unknown`, options), 400, 'ASSET_PRINCIPAL_NOT_FOUND');
  for (const inputs of [[], [f.east, f.east], [{ ...f.east, columns: [] }], [{ ...f.east, predicate: undefined }]]) {
    error(await f.request(f.grant, { method: 'PUT', body: { inputs }, headers: at(1) }), 400, 'DASHBOARD_INPUT_INVALID');
  }
  for (const change of [{ columns: ['region'] }, { columns: ['absent'] }, { sourceId: 'another' }, { predicate: { ...f.east.predicate, value: 42 } }]) {
    error(await f.request(f.grant, { method: 'PUT', body: { inputs: [{ ...f.east, ...change }] }, headers: at(1) }), 422, 'DASHBOARD_INPUT_NOT_GRANTABLE');
  }
  assert.deepEqual(good(await f.request(f.grant, options)).body, { status: 'GRANTED' });
  assert.equal(good(await f.request(f.grant, options)).headers['idempotent-replayed'], 'true');
  assert.deepEqual(good(await f.request(f.grant)).body, { status: 'GRANTED' });
  const token = (await f.reader.login()).token;
  error(await f.call(f.path, { token }), 404, 'RESOURCE_NOT_FOUND');
  good(await f.request(f.share, { method: 'PUT', headers: at(2), body: { role: 'viewer' } }));
  const viewer = (await f.reader.login()).token;
  for (const method of ['GET', 'PUT', 'DELETE']) {
    const result = await f.call(f.grant, { token: viewer, method, headers: at(3), ...(method === 'PUT' ? { body: options.body } : {}) });
    error(result, 403, 'METADATA_WRITE_FORBIDDEN');
    assert.doesNotMatch(JSON.stringify(result.body), /upload_|amount|private|region/);
  }
  assert.doesNotMatch(JSON.stringify(good(await f.call(f.path, { token: viewer })).body), /upload_|inputGrants|private|predicate/);
  good(await f.request(`/api/v1/assets/dashboards/${f.id}/copy`, { method: 'POST', body: { newId: 'copy' } }), 201);
  assert.deepEqual(good(await f.request(f.grant.replace(f.id, 'copy'))).body, { status: 'INPUT_NOT_GRANTED' });
  good(await publish(f, 'analysis', f.id), 201);
  assert.deepEqual(good(await f.request(f.grant.replace('versions/1', 'versions/2'))).body, { status: 'INPUT_NOT_GRANTED' });
  assert.deepEqual(good(await f.request(f.grant, { method: 'DELETE', headers: at(4) })).body, { status: 'REVOKED' });
  error(await f.request(f.grant, options), 409, 'IDEMPOTENCY_CONFLICT');
  assert.deepEqual(good(await f.request(f.grant)).body, { status: 'INPUT_NOT_GRANTED' });
});

test('Issue 459 HQ-4: one upload, owner 60, east-only reader 40, empty west, private columns denied, revoked query and export retries', async t => {
  const { renderer, report } = await pdfFixture(t);
  const f = await inputGrantFixture(t, { controlled: true, env: { OPENSIGHT_PDF_CHROMIUM: renderer } }), queryPath = `${f.version}/visuals/total/query`;
  const query = { method: 'POST', body: {}, headers: { 'Idempotency-Key': 'regional-query' } };
  const artifact = { method: 'POST', body: { format: 'csv' }, headers: { 'Idempotency-Key': 'regional-export' } };
  const pdf = { method: 'POST', body: { format: 'pdf' }, headers: { 'Idempotency-Key': 'regional-pdf' } };
  const xlsx = { method: 'POST', binary: true, body: { format: 'xlsx' }, headers: { 'Idempotency-Key': 'regional-xlsx' } };
  const token = (await f.reader.login()).token, asReader = (path, options) => f.call(path, { ...options, token });
  good(await f.request(f.share, { method: 'PUT', headers: at(1), body: { role: 'viewer' } }));
  good(await asReader(f.path));
  error(await asReader(queryPath, query), 403, 'DASHBOARD_DATASET_ACCESS_DENIED');
  good(await f.request(f.grant, { method: 'PUT', headers: at(2), body: { inputs: [f.east] } }));
  assert.deepEqual(good(await f.request(queryPath, query)).body.rows, [{ value: 60 }]);
  const east = good(await asReader(queryPath, query));
  assert.deepEqual(east.body.rows, [{ value: 40 }]);
  assert.doesNotMatch(JSON.stringify(east.body), /private|upload_|predicate/);
  assert.equal(good(await asReader(queryPath, query)).headers['idempotent-replayed'], 'true');
  const west = good(await asReader(queryPath, { method: 'POST', body: { controlValues: { 'region-control': ['west'] } } }));
  assert.deepEqual(west.body.rows, []);
  assert.deepEqual(good(await asReader('/api/sources')).body, []);
  error(await asReader(`/api/sources/${f.sourceId}`), 404, 'RESOURCE_NOT_FOUND');
  error(await asReader(`/api/sources/${f.sourceId}/output`, { method: 'POST', body: {} }), 404, 'RESOURCE_NOT_FOUND');
  error(await asReader('/api/datasets/sales/download', { method: 'POST', body: { format: 'csv' } }), 404, 'RESOURCE_NOT_FOUND');
  const csv = good(await asReader(`${f.path}/exports`, artifact));
  assert.equal(csv.body, 'amount\r\n40\r\n');
  assert.equal(good(await asReader(`${f.path}/exports`, artifact)).headers['idempotent-replayed'], 'true');
  assert.deepEqual(cells(workbook(await asReader(`${f.path}/exports`, xlsx)), 'sheet-total'), [['amount'], [40]]);
  assert.match(good(await asReader(`${f.path}/exports`, pdf)).body, /^%PDF-/);
  const html = await report();
  assert.match(html, />40<\/td>/);
  assert.doesNotMatch(html, /private|upload_|>60<\/td>/);
  good(await f.request(f.grant, { method: 'DELETE', headers: at(3) }));
  for (const [path, options] of [[queryPath, query], [queryPath, { method: 'POST', body: {} }], [`${f.path}/exports`, artifact], [`${f.path}/exports`, pdf], [`${f.path}/exports`, xlsx]]) {
    error(await asReader(path, options), 403, 'DASHBOARD_DATASET_ACCESS_DENIED');
  }
});

test('Issue 459 HTTP: group grants restrict AI Assistant and dashboard questions, including private field probes and membership loss', async t => {
  const f = await inputGrantFixture(t, { ai: true });
  await put(f, 'group', 'east', { name: 'East', userIds: [f.userId] }); await f.renew();
  const grant = `${f.version}/input-grants/group/east`;
  good(await f.request(grant, { method: 'PUT', headers: at(1), body: { inputs: [f.east] } }));
  good(await f.request(f.share, { method: 'PUT', headers: at(2), body: { role: 'viewer' } }));
  let token = (await f.reader.login()).token;
  const ask = (path, columnName) => f.call(path, { method: 'POST', token, body: {
    ...(path === '/api/o/query' ? { dashboardId: f.id } : {}),
    query: { dimensions: [{ fieldId: 'group', columnName }], measures: [{ fieldId: 'total', columnName: 'amount', aggregation: 'SUM' }], filters: [] },
  } });
  const paths = ['/api/o/query', `${f.path}/question`];
  for (const path of paths) {
    assert.deepEqual(good(await ask(path, 'region')).body.rows, [{ group: 'east', total: 40 }]);
    for (const probe of ['private', 'not_a_column']) {
      const denied = await ask(path, probe);
      error(denied, 403, 'DASHBOARD_DATASET_ACCESS_DENIED');
      assert.doesNotMatch(JSON.stringify(denied.body), /private|not_a_column|upload_/);
    }
  }
  await put(f, 'group', 'east', { name: 'East', userIds: [] });
  token = (await f.reader.login()).token;
  for (const path of paths) error(await ask(path, 'region'), 403, 'DASHBOARD_DATASET_ACCESS_DENIED');
});

test('Issue 459 HTTP: narrowing an input blocks replay of wider results and conceals metric expressions on denied fields', async t => {
  const f = await inputGrantFixture(t);
  const dataset = { kind: 'prepared-dataset', id: 'sales', ownerId: f.identity.userId };
  for (const name of ['amount', 'private']) {
    const definition = { name: `Count ${name}`, expression: `count({${name}})`, defaultAggregation: 'COUNT', format: { style: 'number', decimalPlaces: 0 }, description: '', synonyms: [] };
    good(await f.request('/api/v1/metrics', { method: 'POST', body: { id: name, dataset, definition } }), 201);
    good(await f.request(`/api/v1/metrics/${name}/publish`, { method: 'POST', body: {}, headers: at(1) }));
  }
  good(await f.request(f.share, { method: 'PUT', headers: at(1), body: { role: 'viewer' } }));
  const token = (await f.reader.login()).token;
  const describe = async () => good(await f.call(f.path, { token })).body;
  assert.equal((await describe()).Metrics, undefined);
  good(await f.request(f.grant, { method: 'PUT', headers: at(2), body: { inputs: [{ ...f.east, predicate: null }] } }));
  const dashboard = await describe();
  assert.deepEqual(dashboard.Metrics.map(m => m.id), ['amount']);
  assert.doesNotMatch(JSON.stringify(dashboard), /private/);
  const queryPath = `${f.version}/visuals/total/query`, exportPath = `${f.path}/exports`;
  const query = { method: 'POST', body: {}, token, headers: { 'Idempotency-Key': 'wide-read' } };
  const csv = { ...query, body: { format: 'csv' } };
  assert.deepEqual(good(await f.call(queryPath, query)).body.rows, [{ value: 60 }]);
  assert.match(good(await f.call(exportPath, csv)).body, /amount\r\n60\r\n/);
  good(await f.request(f.grant, { method: 'PUT', headers: at(3), body: { inputs: [f.east] } }));
  error(await f.call(queryPath, query), 409, 'DASHBOARD_REPLAY_REVISED');
  error(await f.call(exportPath, csv), 409, 'DASHBOARD_REPLAY_REVISED');
  assert.deepEqual(good(await f.call(queryPath, { ...query, headers: {} })).body.rows, [{ value: 40 }]);
});

test('#460 pinned grants and AI Assistant use reviewed steps after the owner changes and refreshes BLAZE', async t => {
  const f = await inputGrantFixture(t, { ai: true });
  const token = (await f.reader.login()).token;
  const query = { method: 'POST', token, body: {}, headers: { 'Idempotency-Key': 'pinned-cache' } };
  const visual = `${f.version}/visuals/total/query`;
  const west = { ...f.east, predicate: { ...f.east.predicate, value: 'west' } };
  good(await f.request(f.share, { method: 'PUT', headers: at(1), body: { role: 'viewer' } }));
  good(await f.request(f.grant, { method: 'PUT', headers: at(2), body: { inputs: [west] } }));
  assert.deepEqual(good(await f.call(visual, query)).body.rows, [{ value: 20 }]);
  const steps = [{ id: 'east', kind: 'filter', config: { filters: [{ columnName: 'region', value: 'east' }] } },
    { id: 'amount-only', kind: 'select', config: { columns: ['amount'] } }];
  good(await f.request('/api/datasets/sales/prep', { method: 'PUT', body: { name: 'Sales',
    pipeline: { version: 1, input: f.sourceId, steps }, expectedVersion: 1 } }));
  good(await f.request('/api/datasets/sales/execution', { method: 'PUT', body: { mode: 'BLAZE', intervalMinutes: null, expectedVersion: 2 } }));
  good(await f.request('/api/datasets/sales/refresh', { method: 'POST', body: {} }));
  assert.equal(good(await f.request(f.grant)).body.status, 'GRANTED');
  assert.deepEqual(good(await f.request(visual, { method: 'POST', body: {} })).body.rows, [{ value: 60 }]);
  error(await f.call(visual, query), 409, 'DASHBOARD_REPLAY_REVISED');
  assert.deepEqual(good(await f.call(visual, { ...query, headers: {} })).body.rows, [{ value: 20 }]);
  for (const path of [`${f.path}/question`, '/api/o/query']) {
    const body = { ...(path === '/api/o/query' ? { dashboardId: f.id } : {}), query: { dimensions: [{ fieldId: 'group', columnName: 'region' }],
      measures: [{ fieldId: 'sum', columnName: 'amount', aggregation: 'SUM' }], filters: [] } };
    assert.deepEqual(good(await f.call(path, { token, method: 'POST', body })).body.rows, [{ group: 'west', sum: 20 }]);
  }
  const csv = { ...query, body: { format: 'csv', version: 1 } }, path = `${f.path}/exports`;
  assert.match(good(await f.call(path, csv)).body, /amount\r\n20\r\n/);
  good(await f.request(f.grant, { method: 'DELETE', headers: at(3) }));
  error(await f.call(path, csv), 403, 'DASHBOARD_DATASET_ACCESS_DENIED');
  error(await f.call(visual, query), 403, 'DASHBOARD_DATASET_ACCESS_DENIED');
});

test('#460 old local definition links and v1 reads agree after restart without rewriting history', async t => {
  const f = await local(t);
  good(await f.request(analyses, { method: 'POST', body: input() }), 201);
  const id = good(await publish(f), 201).body.DashboardId;
  const file = join(f.root, '.opensight-analyses.json'), state = JSON.parse(await readFile(file, 'utf8'));
  const { body } = state.assets.find(a => a.kind === 'dashboard' && a.id === id);
  delete body.definition.RevisionMode;
  delete body.published.versions[0].revisions;
  delete state.dashboards[id].versions[0].revisions;
  const before = JSON.stringify(state);
  await writeFile(file, before);
  await f.restart();
  for (const url of [`/dashboards/${id}/definition`, `${dashboards}/${id}`, `${dashboards}/${id}/versions/1`]) {
    assert.equal(good(await f.request(url)).body.RevisionMode, 'legacy-unpinned');
  }
  assert.equal(await readFile(file, 'utf8'), before);
});

test('#460 grant preflight and reader vocabulary use the reviewed metric even when its replacement needs private columns', async t => {
  const f = await inputGrantFixture(t, { ai: true });
  const dataset = { kind: 'prepared-dataset', id: 'sales', ownerId: f.identity.userId };
  const definition = { name: 'Net', expression: '{amount}', defaultAggregation: 'SUM',
    format: { style: 'number', decimalPlaces: 0 }, description: '', synonyms: [] };
  const metric = '/api/v1/metrics/net';
  good(await f.request('/api/v1/metrics', { method: 'POST', body: { id: 'net', dataset, definition } }), 201);
  good(await f.request(`${metric}/publish`, { method: 'POST', body: {}, headers: at(1) }));
  const source = input('metric-report', true);
  source.definition.sheets[0].visuals = [visual('__metric_net')];
  good(await f.request(analyses, { method: 'POST', body: source }), 201);
  const id = good(await publish(f, 'metric-report'), 201).body.DashboardId, path = `${dashboards}/${id}`;
  good(await f.request(metric, { method: 'PUT', headers: at(2), body: { definition: { ...definition, expression: 'count({private})' } } }));
  good(await f.request(`${metric}/publish`, { method: 'POST', body: {}, headers: at(3) }));
  good(await f.request(`${path}/versions/1/input-grants/user/${f.userId}`, { method: 'PUT', headers: at(1), body: { inputs: [f.east] } }));
  good(await f.request(`${path}/shares/user/${f.userId}`, { method: 'PUT', headers: at(2), body: { role: 'viewer' } }));
  const token = (await f.reader.login()).token;
  const description = good(await f.call(path, { token })).body;
  assert.deepEqual(description.Metrics, [{ ...definition, id: 'net', version: 2 }]);
  assert.doesNotMatch(JSON.stringify(description), /private|upload_/);
  const result = good(await f.call(`${path}/versions/1/visuals/total/query`, { token, method: 'POST', body: {} })).body;
  assert.deepEqual(result.rows, [{ value: 40 }]);
  assert.equal(result.metrics[0].version, 2);
  const ask = columnName => f.call(`${path}/question`, { token, method: 'POST', body: {
    query: { dimensions: [], measures: [{ fieldId: 'sum', columnName, aggregation: 'SUM' }], filters: [] },
  } });
  assert.deepEqual(good(await ask('__metric_net')).body.rows, [{ sum: 40 }]);
  error(await ask('__metric_net@v4'), 422, 'METRIC_VERSION_NOT_PUBLISHED');
});
