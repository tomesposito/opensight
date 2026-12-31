import test from 'node:test';
import assert from 'node:assert/strict';
import { h8Fixture, referenceEnv, serveH8 } from './h8-helpers.mjs';
import { metricLocal } from './metric-helpers.mjs';
import { dashboardRoot } from './automation-helpers.mjs';
import { organizationApi, registry } from './organization-helpers.mjs';
import { sourceFixture, upload } from './source-helpers.mjs';
import { initializeUsage } from '../dist/hosted-usage.js';
import { TenantMetadata } from '../dist/metadata.js';
import { HostedAI } from '../dist/hosted-ai.js';
import { HostedData } from '../dist/hosted-data.js';
import { HostedDataRoutes } from '../dist/hosted-data-routes.js';
import { publicPath } from '../dist/runtime-ingress.js';
import { serverlessV1Methods } from '../dist/v1-route-contract.js';
import { workspaceAuditAction } from '../dist/workspace-audit.js';
import { sales, unsafeQueries } from './verified-answer-cases.mjs';

const base = '/api/v1/datasets/sales/verified-answers';
const spec = { questionPattern: 'Revenue by region', vettedQuery: 'count rows by region' };
const at = version => ({ 'If-Match': `"${version}"` });
const good = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
const error = (r, status, code) => { assert.equal(r.status, status, JSON.stringify(r.body)); assert.equal(r.body.errorCode, code); };
async function hosted(t) {
  const cleanup = [], owner = { after: fn => cleanup.push(fn) };
  t.after(async () => { for (const fn of cleanup.reverse()) await fn(); });
  const f = await h8Fixture(owner);
  await initializeUsage(f.db);
  f.env = { ...f.env, ...referenceEnv, NODE_ENV: 'test', OPENSIGHT_AI_MANAGED: 'stub', OPENSIGHT_AI_TEST_STUB: '1',
    OPENSIGHT_ENTITLEMENTS: JSON.stringify({ defaults: { apiCalls: 200, storageBytes: 10000000, computeAttempts: 30, aiCallsPerMonth: 10 }, tenants: {} }) };
  const { request } = await serveH8(owner, f);
  const api = (path, method = 'GET', body, headers = {}) => request(path, { method, body, headers: { authorization: 'one', ...headers } });
  const seed = async (authorization, id = 'sales') => {
    const file = good(await api('/api/uploads', 'POST', { ...upload(), base64: Buffer.from('region,revenue\neast,30\nwest,20\n').toString('base64') }, { authorization }), 201);
    good(await api(`/api/datasets/${id}/prep`, 'PUT', { name: 'Sales', pipeline: { version: 1, input: file.id, steps: [] }, expectedVersion: 0 }, { authorization }));
  };
  await seed('one');
  good(await api('/api/admin/ai', 'POST', { mode: 'managed' }));
  return { ...f, api, seed, request };
}

test('#521 hosted versioned CRUD, pagination, zero-credit receipts and stale fallback through the managed stub', async t => {
  const { api, db } = await hosted(t);
  const key = { 'Idempotency-Key': 'create' };
  const created = good(await api(base, 'POST', spec, key), 201);
  assert.equal(created.owner, 'admin');
  assert.deepEqual(good(await api(base, 'POST', spec, key), 201), created);
  error(await api(base, 'POST', { ...spec, vettedQuery: 'sum revenue' }, key), 409, 'IDEMPOTENCY_CONFLICT');
  const second = good(await api(base, 'POST', { ...spec, vettedQuery: 'count rows' }), 201);
  const page = good(await api(base, 'GET', undefined, { Limit: '1' }));
  assert.deepEqual(page.items, [created]);
  assert.deepEqual(good(await api(base, 'GET', undefined, { Cursor: page.nextCursor })), { items: [second], nextCursor: null });
  const item = base + '/' + created.id;
  assert.deepEqual(good(await api(item)), created);
  error(await api(item, 'PUT', spec), 428, 'V1_IF_MATCH_REQUIRED');
  error(await api(item, 'POST', spec), 405, 'METHOD_NOT_ALLOWED');
  const ask = { datasetId: 'sales', question: spec.questionPattern }, retry = { 'Idempotency-Key': 'verified' };
  const result = good(await api('/api/v1/ai/ask', 'POST', ask, retry));
  assert.equal(result.question, spec.vettedQuery);
  assert.deepEqual(result.provenance, { kind: 'verified', verifiedAnswerId: created.id, version: created.version, owner: created.owner, lastVerifiedAt: created.lastVerifiedAt });
  assert.deepEqual(good(await api('/api/v1/ai/ask', 'POST', ask, retry)), result);
  const receipts = await db.transaction(c => c.query('SELECT state, charged_count, managed FROM ai_answer_receipts'));
  assert.deepEqual(receipts.map(row => ({ ...row })), [{ state: 'committed', charged_count: 0, managed: 0 }]);
  assert.equal(good(await api('/api/o/status')).credits.used, 0);
  const edited = good(await api(item, 'PUT', { ...spec, vettedQuery: 'sum renamed' }, at(1)));
  assert.equal(edited.version, 2);
  assert.equal(edited.createdAt, created.createdAt);
  assert.equal(edited.updatedAt, edited.lastVerifiedAt);
  error(await api(item, 'DELETE', undefined, at(1)), 409, 'VERIFIED_ANSWER_VERSION_CONFLICT');
  const normal = good(await api('/api/o/generate', 'POST', ask));
  assert.equal(normal.provenance, undefined);
  assert.equal(good(await api('/api/o/status')).credits.used, 1);
  good(await api(item, 'DELETE', undefined, at(2)));
  error(await api(item), 404, 'RESOURCE_NOT_FOUND');
  assert.equal(good(await api('/api/o/generate', 'POST', ask)).provenance.verifiedAnswerId, second.id);
});

test('#564 creating or updating an unsafe query returns the placeholder error without changing the saved answer', async t => {
  const { api } = await hosted(t);
  const created = good(await api(base, 'POST', sales), 201);
  for (const vettedQuery of unsafeQueries) {
    const body = { ...sales, vettedQuery };
    error(await api(base, 'POST', body), 400, 'VERIFIED_ANSWER_PLACEHOLDER_INVALID');
    error(await api(base + '/' + created.id, 'PUT', body, at(1)), 400, 'VERIFIED_ANSWER_PLACEHOLDER_INVALID');
  }
  assert.deepEqual(good(await api(base)).items, [created]);
});

test('#521 hosted callers cannot read, overwrite, replay or match another workspace or dataset', async t => {
  const { api, seed, request, db } = await hosted(t);
  await seed('two'); await seed('one', 'other');
  good(await api('/api/admin/ai', 'POST', { mode: 'managed' }, { authorization: 'two' }));
  assert.equal((await request(base)).status, 401);
  for (const forged of ['owner', 'ownerId', 'userId', 'tenantId', 'namespaceId', 'datasetId', 'dashboardId', 'lastVerifiedAt', 'id']) {
    error(await api(base, 'POST', { ...spec, [forged]: 'other' }), 400, 'METADATA_INVALID');
  }
  const key = { 'Idempotency-Key': 'create' };
  const entry = good(await api(base, 'POST', spec, key), 201);
  const item = base + '/' + entry.id;
  for (const [verb, body] of [['GET'], ['PUT', spec], ['DELETE']]) {
    error(await api(item, verb, body, { authorization: 'two', ...at(1) }), 404, 'RESOURCE_NOT_FOUND');
    error(await api(item.replace('/sales/', '/other/'), verb, body, at(1)), 404, 'RESOURCE_NOT_FOUND');
  }
  assert.deepEqual(good(await api(base, 'GET', undefined, { authorization: 'two' })).items, []);
  for (const [authorization, datasetId] of [['two', 'sales'], ['one', 'other']]) {
    const answer = good(await api('/api/o/generate', 'POST', { datasetId, question: spec.questionPattern }, { authorization }));
    assert.equal(answer.provenance, undefined);
  }
  const metadata = new TenantMetadata(db, db), context = await metadata.authenticate(null, async () => ({ namespaceId: 'one', userId: 'admin' }));
  await metadata.put(context, { kind: 'user', id: 'admin' }, { name: 'Admin', role: 'reader_ai' }, 1);
  for (const [path, verb, body] of [[base, 'POST', spec], [item, 'PUT', spec], [item, 'DELETE']]) {
    error(await api(path, verb, body, { ...key, ...at(1) }), 403, 'SECURITY_BUILD_REQUIRED');
  }
  error(await api(base), 403, 'SOURCE_ACCESS_DENIED');
});

test('#521 local sales answers persist, readers with dataset access can read, and only builders can maintain them', async t => {
  const f = await metricLocal(t);
  const entry = good(await f.request(base, { method: 'POST', body: spec }), 201);
  await f.restart();
  const item = base + '/' + entry.id;
  const read = await f.request(item, { user: 'reader' });
  assert.equal(read.headers.etag, '"1"');
  assert.deepEqual(good(read), entry);
  for (const [path, method, body] of [[base, 'POST', spec], [item, 'PUT', spec], [item, 'DELETE']]) {
    error(await f.request(path, { method, body, user: 'reader', headers: at(1) }), 403, 'SECURITY_BUILD_REQUIRED');
  }
  const update = good(await f.request(item, { method: 'PUT', body: spec, user: 'peer', headers: at(1) }));
  assert.equal(update.owner, 'author');
  assert.equal(update.version, 2);
  good(await f.request(item, { method: 'DELETE', headers: at(2) }));
  error(await f.request(item), 404, 'RESOURCE_NOT_FOUND');
  const anonymous = await metricLocal(t, false);
  error(await anonymous.request(base, { method: 'POST', body: spec }), 403, 'SECURITY_DATASET_SCOPE');
});

test('#521 local sales lookups are shared by both Ask O routes and an authorized dashboard, never another namespace', async t => {
  const initialState = registry();
  initialState.users.find(u => u.namespaceId === 'default' && u.id === 'alice').role = 'reader_ai';
  const { api } = await organizationApi(t, { namespaceDataRoots: { tenant: await dashboardRoot(t) }, security: { initialState } });
  const entry = good(await api(base, 'POST', spec, 'default-bob'), 201);
  for (const [path, scope, who] of [['/api/v1/ai/ask', { datasetId: 'sales' }], ['/api/o/generate', {}],
    ['/api/o/generate', { dashboardId: 'sales-dashboard' }, 'default-alice']]) {
    const result = good(await api(path, 'POST', { ...scope, question: '  REVENUE by   Region' }, who));
    assert.equal(result.provenance.verifiedAnswerId, entry.id);
    assert.equal(result.provenance.owner, 'bob');
  }
  error(await api('/api/o/generate', 'POST', { question: spec.questionPattern }, 'default-alice'), 403, 'SECURITY_BUILD_REQUIRED');
  assert.deepEqual(good(await api(base, 'GET', undefined, 'tenant-admin')).items, []);
  error(await api('/api/o/generate', 'POST', { question: spec.questionPattern }, 'tenant-admin'), 503, 'AI_NOT_CONFIGURED');
  error(await api(base.replace('sales', 'absent')), 404, 'RESOURCE_NOT_FOUND');
});

test('#521 hosted registry refuses unresolved protection, foreign source owners, forged contexts and stale authorizations', async t => {
  const f = await sourceFixture(t);
  t.after(() => f.budgets.close());
  const routes = new HostedDataRoutes(new HostedData(f.sources, undefined, f.budgets));
  const ai = new HostedAI(routes, f.key, {});
  const context = await f.login(), file = await f.sources.upload(context, upload());
  const access = (c, id, write = false) => ai.verifiedAnswers(c, id, write, async () => {});
  await routes.prep.save(context, 'sales', { name: 'Sales', pipeline: { version: 1, input: file.id, steps: [] }, expectedVersion: 0 });
  const writer = await access(context, 'sales', true);
  await assert.rejects(access({ ...context }, 'sales'), { code: 'TENANT_CONTEXT_REQUIRED' });
  await assert.rejects(access(await f.login('one', 'other'), 'sales'), { code: 'RESOURCE_NOT_FOUND' });
  await f.metadata.put(context, { kind: 'dataset', id: 'legacy' }, { definition: { RowLevelPermissionDataSet: {} }, sources: [{ kind: 'source', id: file.id, ownerId: 'admin' }] });
  for (const user of ['admin', 'other']) await assert.rejects(access(await f.login('one', user), 'legacy'), { code: 'SECURITY_REJECTED' });
  await assert.rejects(writer.transaction(s => s.create(spec)), { code: 'METADATA_REVISED' });
});
test('#521 registry routes use the bounded ingress grammar and log only dataset identifiers', () => {
  for (const [path, verbs] of [[base, ['GET', 'POST']], [base + '/runs', ['GET', 'PUT', 'DELETE']]]) {
    assert.deepEqual(serverlessV1Methods(path), verbs);
    assert.equal(publicPath('/api' + path), path);
    assert.equal(workspaceAuditAction('GET', path).subject, 'sales');
  }
  assert.equal(serverlessV1Methods(base + '/bad%2Fid'), undefined);
  assert.equal(serverlessV1Methods(base + '/id/runs'), undefined);
});
