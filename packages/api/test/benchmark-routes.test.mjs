import test from 'node:test';
import assert from 'node:assert/strict';
import { h8Fixture, referenceEnv, serveH8 } from './h8-helpers.mjs';
import { metricLocal } from './metric-helpers.mjs';
import { upload } from './source-helpers.mjs';
import { initializeUsage } from '../dist/hosted-usage.js';
import { TenantMetadata } from '../dist/metadata.js';
import { publicPath } from '../dist/runtime-ingress.js';
import { serverlessV1Methods } from '../dist/v1-route-contract.js';
import { workspaceAuditAction } from '../dist/workspace-audit.js';

const base = '/api/v1/datasets/sales/benchmarks', history = '/api/v1/datasets/sales/benchmark-runs';
const rows = [{ region: 'east', 'O sum revenue': 40 }, { region: 'west', 'O sum revenue': 20 }];
const question = { question: 'Revenue by region', expectedRows: [...rows].reverse(), notes: 'Fixture total' };
const spec = { name: 'Regional totals', questions: [question] };
const at = v => ({ 'If-Match': `"${v}"` });
const good = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
const error = (r, status, code) => { assert.equal(r.status, status, JSON.stringify(r.body)); assert.equal(r.body.errorCode, code); };

async function fixture(t) {
  const cleanup = [], owner = { after: fn => cleanup.push(fn) };
  t.after(async () => { for (const fn of cleanup.reverse()) await fn(); });
  const f = await h8Fixture(owner);
  await initializeUsage(f.db);
  f.env = { ...f.env, ...referenceEnv, NODE_ENV: 'test', OPENSIGHT_AI_MANAGED: 'stub', OPENSIGHT_AI_TEST_STUB: '1',
    OPENSIGHT_ENTITLEMENTS: JSON.stringify({ defaults: { apiCalls: 200, storageBytes: 10000000, computeAttempts: 30, aiCallsPerMonth: 10 }, tenants: {} }) };
  const { request } = await serveH8(owner, f);
  const api = (path, method = 'GET', body, headers = {}) => request(path, { method, body, headers: { authorization: 'one', ...headers } });
  const seed = async (authorization, id = 'sales') => {
    const file = good(await api('/api/uploads', 'POST', { ...upload(), base64: Buffer.from('region,revenue\neast,30\nwest,20\neast,10\n').toString('base64') }, { authorization }), 201);
    good(await api(`/api/datasets/${id}/prep`, 'PUT', { name: 'Sales', pipeline: { version: 1, input: file.id, steps: [] }, expectedVersion: 0 }, { authorization }));
  };
  await seed('one');
  good(await api('/api/admin/ai', 'POST', { mode: 'managed' }));
  return { ...f, api, seed, request };
}

test('#520 hosted CRUD, executed pass and mismatch, replay, before/after history and deletion', async t => {
  const { api } = await fixture(t);
  const key = { 'Idempotency-Key': 'create' };
  const created = good(await api(base, 'POST', spec, key), 201);
  assert.deepEqual(good(await api(base, 'POST', spec, key), 201), created);
  error(await api(base, 'POST', { ...spec, name: 'Changed' }, key), 409, 'IDEMPOTENCY_CONFLICT');
  const item = base + '/' + created.id, runs = item + '/runs';
  assert.equal(created.datasetKind, 'prepared-dataset');
  assert.deepEqual(good(await api(item)), created);
  assert.deepEqual(good(await api(base)).items.map(s => s.id), [created.id]);
  error(await api(item, 'PUT', spec), 428, 'V1_IF_MATCH_REQUIRED');
  error(await api(item, 'POST', spec), 405, 'METHOD_NOT_ALLOWED');
  error(await api(history, 'GET', undefined, { Limit: '0' }), 400, 'INVALID_PAGINATION');
  const retry = { 'Idempotency-Key': 'run' };
  const before = good(await api(runs, 'POST', {}, retry), 201);
  assert.deepEqual(good(await api(runs, 'POST', {}, retry), 201), before);
  assert.equal(before.passed, 1);
  assert.equal(before.accuracy, 1);
  assert.equal(before.setVersion, 1);
  assert.deepEqual(before.configuration, { mode: 'managed', provider: 'stub', model: 'persona-grounded', version: 1 });
  assert.deepEqual(before.outcomes, [{ question: question.question, passed: true, provenance: { kind: 'provider' } }]);
  const edited = good(await api(item, 'PUT', { ...spec, questions: [{ ...question, orderSignificant: true }, question] }, at(1)));
  assert.equal(edited.version, 2);
  error(await api(item, 'DELETE', undefined, at(1)), 409, 'BENCHMARK_VERSION_CONFLICT');
  error(await api(runs, 'POST', {}, retry), 409, 'IDEMPOTENCY_CONFLICT');
  good(await api('/api/admin/ai', 'POST', { mode: 'managed' }));
  const after = good(await api(runs, 'POST'), 201);
  assert.equal(after.total, 2);
  assert.equal(after.accuracy, 0.5);
  assert.equal(after.configuration.version, 2);
  assert.deepEqual(after.outcomes[0].actualRows, rows);
  assert.deepEqual(after.outcomes[0].expectedRows, question.expectedRows);
  assert.deepEqual(good(await api(runs)).items, [after, before]);
  const page = good(await api(history, 'GET', undefined, { Limit: '1' }));
  assert.deepEqual(page.items, [after]);
  assert.deepEqual(good(await api(history, 'GET', undefined, { Cursor: page.nextCursor })).items, [before]);
  assert.equal(good(await api('/api/o/status')).credits.used, 3);
  good(await api(item, 'DELETE', undefined, at(2)));
  error(await api(runs, 'POST', {}, retry), 404, 'RESOURCE_NOT_FOUND');
  error(await api(item), 404, 'RESOURCE_NOT_FOUND');
  assert.deepEqual(good(await api(history)).items, []);
});

test('#570 a mixed run keeps the verified version and provider source in both histories after deletion', async t => {
  const { api } = await fixture(t);
  const registry = '/api/v1/datasets/sales/verified-answers', questionPattern = 'Total revenue';
  const entry = good(await api(registry, 'POST', { questionPattern, vettedQuery: 'count rows' }), 201);
  const item = registry + '/' + entry.id;
  good(await api(item, 'PUT', { questionPattern, vettedQuery: 'sum revenue' }, at(1)));
  const total = { question: questionPattern, expectedRows: [{ 'O sum revenue': 60 }] };
  const set = good(await api(base, 'POST', { ...spec, questions: [total, question] }), 201);
  const runs = base + '/' + set.id + '/runs';
  const saved = good(await api(runs, 'POST'), 201);
  assert.deepEqual(saved.outcomes, [
    { question: questionPattern, passed: true, provenance: { kind: 'verified', verifiedAnswerId: entry.id, version: 2 } },
    { question: question.question, passed: true, provenance: { kind: 'provider' } },
  ]);
  assert.equal(good(await api('/api/o/status')).credits.used, 1);
  good(await api(item, 'DELETE', undefined, at(2)));
  for (const path of [runs, history]) assert.deepEqual(good(await api(path)).items, [saved]);
});

test('#520 HTTP bypass attempts cannot switch dataset or tenant, inject a principal or run after losing access', async t => {
  const { api, seed, request, db } = await fixture(t);
  await seed('two');
  await seed('one', 'other');
  assert.equal((await request(base)).status, 401);
  for (const bad of [{ tenantId: 'two' }, { userId: 'admin' }, { namespaceId: 'two' }, { datasetId: 'other' }, { dashboardId: 'allowed' }]) {
    error(await api(base, 'POST', { ...spec, ...bad }), 400, 'METADATA_INVALID');
  }
  error(await api(base, 'POST', { ...spec, questions: [] }), 400, 'BENCHMARK_QUESTIONS_INVALID');
  const set = good(await api(base, 'POST', spec), 201);
  const item = base + '/' + set.id, runs = item + '/runs';
  for (const body of [{ ownerId: 'admin' }, { question: 'different' }, { query: {} }, { actualRows: rows }]) {
    error(await api(runs, 'POST', body), 400, 'METADATA_INVALID');
  }
  for (const [path, method, body] of [[item, 'GET'], [item, 'PUT', spec], [item, 'DELETE'], [runs, 'GET'], [runs, 'POST', {}]]) {
    error(await api(path, method, body, { ...at(1), authorization: 'two' }), 404, 'RESOURCE_NOT_FOUND');
    error(await api(path.replace('/sales/', '/other/'), method, body, at(1)), 404, 'RESOURCE_NOT_FOUND');
  }
  assert.deepEqual(good(await api(base, 'GET', undefined, { authorization: 'two' })).items, []);
  assert.equal(good(await api('/api/o/status')).credits.used, 0);
  const metadata = new TenantMetadata(db, db), c = await metadata.authenticate(null, async () => ({ namespaceId: 'one', userId: 'admin' }));
  await metadata.put(c, { kind: 'user', id: 'admin' }, { name: 'Admin', role: 'author' }, 1);
  for (const [path, method, body] of [[base, 'POST', spec], [base, 'GET'], [item, 'GET'], [item, 'PUT', spec], [item, 'DELETE'], [runs, 'GET'], [runs, 'POST', {}], [history, 'GET']]) {
    error(await api(path, method, body, at(1)), 403, 'SECURITY_AI_REQUIRED');
  }
});

test('#520 benchmark paths require hosted storage, have bounded ingress methods and audit only identifiers', async t => {
  const local = await metricLocal(t);
  error(await local.request(base, { method: 'POST', body: spec }), 503, 'HOSTED_API_REQUIRED');
  for (const [path, verbs] of [[base, ['GET', 'POST']], [base + '/runs', ['GET', 'PUT', 'DELETE']],
    [base + '/runs/runs', ['GET', 'POST']], [history, ['GET']]]) {
    assert.deepEqual(serverlessV1Methods(path), verbs);
    assert.equal(publicPath('/api' + path), path);
    assert.equal(workspaceAuditAction('GET', path).subject, 'sales');
  }
  assert.equal(serverlessV1Methods(base + '/bad%2Fid/runs'), undefined);
  assert.equal(serverlessV1Methods(history + '/runs'), undefined);
});
