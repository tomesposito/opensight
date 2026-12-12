import test from 'node:test';
import assert from 'node:assert/strict';
import { authFixture } from './hosted-helpers.mjs';
import { serving } from './v1-helpers.mjs';
import { upload } from './source-helpers.mjs';
import { assetDefinition } from './embed-content-helpers.mjs';
import { convertDefinition } from '@opensight/web/analysis';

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
  const publish = async (body, headers) => good(await request(publishPath, post(body, headers)), 201);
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
  return { ...f, request, source, owner, analysis, save, publish, query, total, stored };
}

test('#460 publication records only reviewed definitions, exposes the mode on every version read and preserves retries', async t => {
  const f = await fixture(t);
  await f.analysis();
  const key = { 'Idempotency-Key': 'review' }, first = await f.publish({}, key), id = first.DashboardId;
  assert.equal(first.RevisionMode, 'pinned');
  assert.deepEqual(await f.publish({}, key), first);
  denied(await f.request(publishPath, post({ revisionMode: 'latest' }, key)), 'IDEMPOTENCY_CONFLICT');
  for (const body of [{ revisionMode: 'legacy-unpinned' }, { revisionMode: null }, { revisions: { mode: 'latest' } }]) {
    denied(await f.request(publishPath, post(body)), 'DASHBOARD_INVALID_INPUT', 422);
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
  const id = (await f.publish()).DashboardId, path = `${dashboards}/${id}`;
  await f.stored('dashboard', id, body => {
    delete body.published.versions[0].revisions;
    delete body.definition.RevisionMode;
  });
  await f.save('orders', pipeline(f.source, [filter('east')]), 1);
  assert.equal(good(await f.request(path)).RevisionMode, 'legacy-unpinned');
  assert.equal(good(await f.request(dashboards)).items[0].revisionMode, 'legacy-unpinned');
  assert.equal(await f.total(id), 40);
  await f.publish({ dashboardId: id });
  assert.equal(good(await f.request(`${path}/versions/1`)).RevisionMode, 'legacy-unpinned');
  assert.deepEqual(good(await f.request(`${path}/versions`)).items.map(v => v.revisionMode), ['legacy-unpinned', 'pinned']);
});
