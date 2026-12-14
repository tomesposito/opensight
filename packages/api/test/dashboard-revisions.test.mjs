import test from 'node:test';
import assert from 'node:assert/strict';
import { authFixture } from './hosted-helpers.mjs';
import { serving } from './v1-helpers.mjs';
import { upload } from './source-helpers.mjs';
import { assetDefinition } from './embed-content-helpers.mjs';
import { convertDefinition } from '@opensight/web/analysis';
import { RetryStore } from '../dist/retry-store.js';

const dashboards = '/api/v1/dashboards', publishPath = '/api/v1/analyses/review/publish';
const post = (body = {}, headers = {}) => ({ method: 'POST', body, headers });
const match = version => ({ 'If-Match': `"${version}"` });
const good = (response, status = 200) => {
  assert.equal(response.status, status, JSON.stringify(response.body));
  return response.body;
};
function denied(response, code, status = 409) {
  assert.equal(response.status, status, JSON.stringify(response.body));
  assert.equal(response.body.errorCode, code);
}
const filter = region => ({ id: 'only', kind: 'filter', config: { filters: [{ columnName: 'region', value: region }] } });
const pipeline = (input, steps = []) => ({ version: 1, input, steps });
async function fixture(t) {
  const f = await authFixture(t), call = await serving(t, f);
  let token = (await f.login()).token;
  const owner = await f.auth.verify(token);
  const request = (path, options) => call(path, { token, ...options });
  const source = good(await request('/api/uploads', post(upload())), 201).id;
  token = (await f.login()).token;
  const save = async (id, pipeline, expectedVersion = 0) => good(await request(`/api/datasets/${id}/prep`,
    { method: 'PUT', body: { name: id, pipeline, expectedVersion } }));
  await save('orders', pipeline(source));
  const analysis = async (column = 'amount', id = 'orders', calculatedFields = []) => {
    const definition = convertDefinition(assetDefinition('analysis', 'review', column).Definition);
    good(await request('/api/v1/analyses', post({ analysisId: 'review', name: 'Orders',
      definition: { ...definition, calculatedFields }, datasetBindings: { data: { kind: 'prepared-dataset', id } } })), 201);
  };
  const publish = async (body, headers) => good(await request(publishPath, post(body, { ...match(1), ...headers })), 201);
  const query = (id, version = 1, headers, reader = token) => request(`${dashboards}/${id}/versions/${version}/visuals/total/query`, { ...post({}, headers), token: reader });
  const total = async (...args) => good(await query(...args)).rows[0].amount;
  // Simulate a pre-upgrade record or damaged history below the metadata write validator.
  const stored = (kind, id, edit) => f.db.transaction(async db => {
    const condition = 'tenant_id = ? AND namespace_id = ? AND kind = ? AND resource_id = ?';
    const key = [f.tenant.tenantId, owner.namespaceId, kind, id];
    const [row] = await db.query(`SELECT body FROM h1_resources WHERE ${condition}`, key);
    const body = JSON.parse(row.body);
    if (edit) {
      edit(body);
      await db.query(`UPDATE h1_resources SET body = ? WHERE ${condition}`, [JSON.stringify(body), ...key]);
    }
    return body;
  });
  return { ...f, renew: async () => { token = (await f.login()).token; }, request, source, owner, analysis, save, publish, query, total, stored };
}

test('#460 publication records only reviewed definitions, exposes the mode on every version read and preserves retries', async t => {
  const f = await fixture(t);
  await f.analysis();
  const key = { 'Idempotency-Key': 'review' }, first = await f.publish({}, key), id = first.DashboardId;
  assert.equal(first.RevisionMode, 'pinned');
  assert.deepEqual(await f.publish({}, key), first);
  denied(await f.request(publishPath, post({ revisionMode: 'latest' }, { ...match(1), ...key })), 'IDEMPOTENCY_CONFLICT');
  for (const body of [{ revisionMode: 'legacy-unpinned' }, { revisionMode: null }, { revisions: { mode: 'latest' } }]) {
    denied(await f.request(publishPath, post(body, match(1))), 'DASHBOARD_INVALID_INPUT', 422);
  }
  const v = (await f.stored('dashboard', id)).published.versions[0];
  assert.deepEqual(v.revisions, { mode: 'pinned', recipes: [{ id: 'orders', version: 1, pipeline: pipeline(f.source) }], metrics: [] });
  const latest = await f.publish({ dashboardId: id, revisionMode: 'latest' });
  assert.equal(latest.RevisionMode, 'latest');
  assert.equal(good(await f.request(dashboards)).items[0].revisionMode, 'latest');
  const path = `${dashboards}/${id}`;
  assert.deepEqual(good(await f.request(`${path}/versions`)).items.map(v => v.revisionMode), ['pinned', 'latest']);
  for (const [suffix, mode] of [['', 'latest'], ['/versions/1', 'pinned'], ['/versions/2', 'latest']]) {
    const view = good(await f.request(path + suffix));
    assert.equal(view.RevisionMode, mode);
    assert.ok(!JSON.stringify(view).includes(f.source));
  }
});

test('#460 legacy history stays unpinned on latest, specific, list and append reads and executes the current recipe', async t => {
  const f = await fixture(t);
  await f.analysis();
  const key = { 'Idempotency-Key': 'legacy' }, first = await f.publish({}, key);
  const id = first.DashboardId, path = `${dashboards}/${id}`;
  await f.stored('dashboard', id, body => {
    delete body.published.versions[0].revisions;
    delete body.definition.RevisionMode;
  });
  // A pre-upgrade publish receipt also lacks the mode. Its original request
  // fingerprint must still replay without creating another dashboard.
  const get = RetryStore.prototype.get;
  t.mock.method(RetryStore.prototype, 'get', function (key) {
    const receipt = structuredClone(get.call(this, key));
    if (receipt?.reply?.body?.DashboardId === id) delete receipt.reply.body.RevisionMode;
    return receipt;
  });
  await f.save('orders', pipeline(f.source, [filter('east')]), 1);
  assert.deepEqual(await f.publish({}, key), { ...first, RevisionMode: 'legacy-unpinned' });
  assert.equal(good(await f.request(path)).RevisionMode, 'legacy-unpinned');
  assert.equal(good(await f.request(dashboards)).items[0].revisionMode, 'legacy-unpinned');
  assert.equal(await f.total(id), 40);
  await f.publish({ dashboardId: id });
  assert.equal(good(await f.request(`${path}/versions/1`)).RevisionMode, 'legacy-unpinned');
  assert.deepEqual(good(await f.request(`${path}/versions`)).items.map(v => v.revisionMode), ['legacy-unpinned', 'pinned']);
});

test('#460 orders: reviewed v1 stays 60, explicit latest follows 60 → 40, republish pins 40 and rows remain live', async t => {
  const f = await fixture(t);
  await f.analysis();
  const first = await f.publish(), id = first.DashboardId;
  assert.equal(first.Version, 1);
  assert.equal(await f.total(id), 60);
  const floating = await f.publish({ revisionMode: 'latest' });
  assert.equal(floating.RevisionMode, 'latest');
  assert.equal(await f.total(floating.DashboardId), 60);
  await f.save('orders', pipeline(f.source, [filter('east')]), 1);
  assert.equal(await f.total(id), 60);
  assert.equal(await f.total(floating.DashboardId), 40);
  const next = await f.publish({ dashboardId: id });
  assert.equal(next.Version, 2);
  assert.equal(await f.total(id, 2), 40);
  assert.equal(await f.total(id), 60);
  assert.deepEqual((await f.stored('dashboard', id)).published.versions.map(v => v.revisions.recipes[0].version), [1, 2]);
  // Change only the live file payload behind the existing source binding.
  const replacement = good(await f.request('/api/uploads', post({ ...upload(),
    base64: Buffer.from('region,amount,private\neast,70,a\nwest,20,b\n').toString('base64') })), 201);
  await f.renew();
  const updated = await f.stored('source', replacement.id);
  await f.stored('source', f.source, source => Object.assign(source, updated));
  assert.equal(await f.total(id), 90);
  assert.equal(await f.total(id, 2), 70);
});

test('#460 nested join and append pin every branch and never substitute a current cached recipe for a missing revision', async t => {
  const f = await fixture(t);
  await f.save('lookup', pipeline(f.source, [{ id: 'distinct', kind: 'aggregate', config: {
    groupBy: ['region'], measures: [{ column: 'amount', name: 'subtotal', aggregation: 'SUM' }] } }]));
  await f.save('archived', pipeline(f.source));
  await f.save('combined', { ...pipeline({ dataset: 'orders' }, [
    { id: 'base', kind: 'select', config: { columns: ['region', 'amount', 'private'] } },
    { id: 'matched', kind: 'join', config: { source: { dataset: 'lookup' }, joinType: 'inner', keys: [{ left: 'region', right: 'region' }], prefix: 'r_' } },
    { id: 'other', from: 'base', kind: 'append', config: { source: f.source } },
    { id: 'unused', kind: 'join', config: { source: { dataset: 'archived' }, joinType: 'left', keys: [{ left: 'region', right: 'region' }], prefix: 'a_' } },
  ]), output: 'matched' });
  await f.analysis('amount', 'combined');
  const id = (await f.publish()).DashboardId;
  await f.save('lookup', pipeline(f.source, [filter('west')]), 1);
  await f.save('orders', pipeline(f.source, [filter('east')]), 1);
  assert.equal(await f.total(id), 60);
  const key = { 'Idempotency-Key': 'nested' };
  assert.equal(await f.total(id, 1, key), 60);
  await f.stored('dashboard', id, body => {
    const pins = body.published.versions[0].revisions;
    assert.deepEqual(pins.recipes.map(r => r.id).sort(), ['archived', 'combined', 'lookup', 'orders']);
    pins.recipes = pins.recipes.filter(r => r.id !== 'lookup');
  });
  denied(await f.query(id), 'DASHBOARD_REVISION_UNAVAILABLE');
  denied(await f.query(id, 1, key), 'DASHBOARD_REVISION_UNAVAILABLE');
});

async function metricFixture(t) {
  const f = await fixture(t);
  const dataset = { kind: 'prepared-dataset', id: 'orders', ownerId: f.owner.userId };
  const definition = { name: 'Revenue', expression: '{amount}', defaultAggregation: 'SUM',
    format: { style: 'number', decimalPlaces: 0 }, description: '', synonyms: [] };
  const path = '/api/v1/metrics/revenue';
  good(await f.request('/api/v1/metrics', post({ id: 'revenue', dataset, definition })), 201);
  const publishMetric = async version => good(await f.request(`${path}/publish`, post({}, match(version))));
  await publishMetric(1);
  const edit = async () => good(await f.request(path, { method: 'PUT', headers: match(2),
    body: { definition: { ...definition, name: 'Double revenue', expression: '{amount} * 2' } } }));
  return { ...f, edit, publishMetric };
}

test('#460 metric drafts and republication preserve reviewed values, vocabulary, exports and questions until dashboard republish', async t => {
  const f = await metricFixture(t);
  await f.analysis('__metric_revenue');
  const id = (await f.publish()).DashboardId, path = `${dashboards}/${id}`;
  const floating = (await f.publish({ revisionMode: 'latest' })).DashboardId;
  const key = { 'Idempotency-Key': 'reviewed-metric' };
  assert.equal(await f.total(id), 60);
  await f.edit();
  assert.equal(await f.total(id), 60);
  await f.publishMetric(3);
  const v1 = good(await f.query(id, 1, key));
  assert.deepEqual(v1.rows, [{ amount: 60 }]);
  assert.equal(v1.metrics[0].version, 2);
  assert.equal(good(await f.request(path)).Metrics[0].name, 'Revenue');
  const query = { dimensions: [], measures: [{ fieldId: 'value', columnName: '__metric_revenue', aggregation: 'SUM' }], filters: [] };
  for (const url of [`${path}/question`, '/api/o/query']) {
    const result = good(await f.request(url, post({ query, ...(url === '/api/o/query' ? { dashboardId: id } : {}) })));
    assert.deepEqual(result.rows, [{ value: 60 }]);
  }
  assert.match(good(await f.request(`${path}/exports`, post({ format: 'csv' }))), /__metric_revenue\r\n60\r\n/);
  assert.equal(await f.total(floating), 120);
  await f.publish({ dashboardId: id });
  const v2 = good(await f.query(id, 2));
  assert.deepEqual(v2.rows, [{ amount: 120 }]);
  assert.equal(v2.metrics[0].version, 4);
  assert.equal(await f.total(id), 60);
  // The live draft now has unsafe fan-out. It must not invalidate the reviewed graph.
  await f.save('orders', pipeline(f.source, [{ id: 'later', kind: 'join', config: {
    source: f.source, joinType: 'inner', keys: [{ left: 'region', right: 'region' }], prefix: 'r_' } }]), 1);
  assert.equal(await f.total(id), 60);
  await f.stored('metric', 'revenue', body => { body.versions = body.versions.filter(v => v.version !== 2); });
  denied(await f.query(id), 'DASHBOARD_REVISION_UNAVAILABLE');
  denied(await f.query(id, 1, key), 'DASHBOARD_REVISION_UNAVAILABLE');
  denied(await f.request(`${path}/versions/1`), 'DASHBOARD_REVISION_UNAVAILABLE');
  assert.equal(await f.total(id, 2), 120);
});

test('#460 explicit historical metric and a calculated-field dependency keep their separate publications', async t => {
  const f = await metricFixture(t);
  await f.edit();
  await f.publishMetric(3);
  await f.analysis('__metric_revenue@v2', 'orders', [{ dataSetIdentifier: 'data', name: 'Current', expression: '{__metric_revenue}' }]);
  const id = (await f.publish()).DashboardId;
  assert.equal(await f.total(id), 60);
  const { metrics } = (await f.stored('dashboard', id)).published.versions[0].revisions;
  assert.deepEqual(metrics.map(m => [m.column, m.version]), [['__metric_revenue@v2', 2], ['__metric_revenue', 4]]);
  await f.stored('dashboard', id, body => { body.published.versions[0].revisions.metrics.pop(); });
  denied(await f.query(id), 'DASHBOARD_REVISION_UNAVAILABLE');
});
