import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { fixture } from './embed-full-app-helpers.mjs';
import { interactiveDefinition } from './embed-content-helpers.mjs';
import { DashboardRoutes } from '../dist/dashboard-routes.js';

// #391: the full-app bridge must pass the verified session's interaction
// features into v1 dashboard control resolution. With the tenant flags off
// (the fixture default), a published parameter/filter override through the
// bridge is rejected; the standalone authorized v1 path is unaffected.
async function publishInteractive(f) {
  const c = await f.context();
  const asset = await f.metadata.get(c, { kind: 'analysis', id: 'analysis' });
  const stored = interactiveDefinition();
  await f.metadata.put(c, { kind: 'analysis', id: 'analysis' }, { ...asset.body, definition: { AnalysisId: 'analysis', Name: stored.Name, Definition: stored.Definition } }, asset.version);
  const published = await f.call('/api/v1/analyses/analysis/publish', 'POST', {}, `Bearer ${(await f.login()).token}`, { 'if-match': `"${asset.version + 1}"` });
  assert.equal(published.status, 201, JSON.stringify(published.body));
  return published.body.DashboardId;
}
async function setFeatures(f, features) {
  const current = await f.embedding.get(await f.context());
  await f.embedding.put(await f.context(), { ...current.config, features: { ...current.config.features, ...features } }, current.revision);
}

test('full-app dashboard queries reject parameter and filter overrides when the tenant disabled them (#391)', async t => {
  const f = await fixture(t), id = await publishInteractive(f);
  const active = await f.open(`/dashboards/${id}`);
  const path = `/api/v1/dashboards/${id}/versions/1/visuals/total/query`;
  const plain = await active.app(path, 'POST', {});
  assert.equal(plain.status, 200, JSON.stringify(plain.body)); assert.deepEqual(plain.body.rows, [{ amount: 60 }]);
  for (const body of [{ controlValues: { 'minimum-control': [25] } }, { controlValues: { 'region-control': ['east'] } }]) {
    const denied = await active.app(path, 'POST', body);
    assert.equal(denied.status, 403, JSON.stringify(denied.body)); assert.equal(denied.body.errorCode, 'EMBED_FEATURE_DISABLED');
  }
  // The standalone authorized v1 path carries no embed features and is not gated.
  const standalone = await f.call(path, 'POST', { controlValues: { 'minimum-control': [25] } }, `Bearer ${(await f.login()).token}`);
  assert.equal(standalone.status, 200, JSON.stringify(standalone.body)); assert.deepEqual(standalone.body.rows, [{ amount: 30 }]);
});

test('full-app dashboard queries apply overrides when the tenant enabled them, including on replay (#391)', async t => {
  const f = await fixture(t), id = await publishInteractive(f);
  await setFeatures(f, { parameterControls: true, filtering: true });
  const active = await f.open(`/dashboards/${id}`);
  const path = `/api/v1/dashboards/${id}/versions/1/visuals/total/query`;
  const headers = { 'idempotency-key': 'controls-key' };
  const selected = await active.app(path, 'POST', { controlValues: { 'minimum-control': [25] } }, headers);
  assert.equal(selected.status, 200, JSON.stringify(selected.body)); assert.deepEqual(selected.body.rows, [{ amount: 30 }]);
  const replay = await active.app(path, 'POST', { controlValues: { 'minimum-control': [25] } }, headers);
  assert.equal(replay.headers['idempotent-replayed'], 'true'); assert.deepEqual(replay.body.rows, [{ amount: 30 }]);
  const filtered = await active.app(path, 'POST', { controlValues: { 'region-control': ['east'] } });
  assert.equal(filtered.status, 200, JSON.stringify(filtered.body)); assert.deepEqual(filtered.body.rows, [{ amount: 40 }]);
});

test('full-app dashboard queries gate each control kind by its own flag (#391)', async t => {
  const f = await fixture(t), id = await publishInteractive(f);
  const path = `/api/v1/dashboards/${id}/versions/1/visuals/total/query`;
  // parameterControls on, filtering off: parameter applies, filter is rejected.
  await setFeatures(f, { parameterControls: true, filtering: false });
  const paramsOnly = await f.open(`/dashboards/${id}`);
  const applied = await paramsOnly.app(path, 'POST', { controlValues: { 'minimum-control': [25] } });
  assert.equal(applied.status, 200, JSON.stringify(applied.body)); assert.deepEqual(applied.body.rows, [{ amount: 30 }]);
  const filterDenied = await paramsOnly.app(path, 'POST', { controlValues: { 'region-control': ['east'] } });
  assert.equal(filterDenied.status, 403, JSON.stringify(filterDenied.body)); assert.equal(filterDenied.body.errorCode, 'EMBED_FEATURE_DISABLED');
  // filtering on, parameterControls off: filter applies, parameter is rejected.
  await setFeatures(f, { parameterControls: false, filtering: true });
  const filtersOnly = await f.open(`/dashboards/${id}`);
  const narrowed = await filtersOnly.app(path, 'POST', { controlValues: { 'region-control': ['east'] } });
  assert.equal(narrowed.status, 200, JSON.stringify(narrowed.body)); assert.deepEqual(narrowed.body.rows, [{ amount: 40 }]);
  const paramDenied = await filtersOnly.app(path, 'POST', { controlValues: { 'minimum-control': [25] } });
  assert.equal(paramDenied.status, 403, JSON.stringify(paramDenied.body)); assert.equal(paramDenied.body.errorCode, 'EMBED_FEATURE_DISABLED');
});

test('dashboard replay re-resolves controls against the features of the replaying request (#391)', async () => {
  const wireDefinition = interactiveDefinition().Definition;
  const record = { id: 'dashboard', latest: 1, versions: [{ version: 1, wireDefinition }] };
  let queries = 0;
  const backend = { authorize: async () => {}, get: async () => record, analyses: {
    scope: { tenantId: 'tenant', namespaceId: 'namespace', userId: 'reader' }, stamp: async () => 1, check: async () => {},
  }, query: async () => { queries++; return { columns: [{ name: 'value', type: 'number' }], rows: [{ value: 42 }], bindings: {} }; } };
  const routes = new DashboardRoutes({ paging: () => ({ offset: 0, limit: 100 }),
    publishData: async (_request, response, _status, body) => { response.body = body; } }, {});
  const call = async features => {
    const request = Readable.from([Buffer.from(JSON.stringify({ controlValues: { 'minimum-control': [25] } }))]);
    request.method = 'POST'; request.headers = { 'content-type': 'application/json', 'idempotency-key': 'query' };
    const response = { headers: {}, setHeader(k, v) { this.headers[k] = v; } };
    await routes.route(request, response, '/api/v1/dashboards/dashboard/versions/1/visuals/total/query', backend, features);
    return response;
  };
  const enabled = { filtering: true, parameterControls: true }, disabled = { filtering: false, parameterControls: false };
  assert.deepEqual((await call(enabled)).body.rows, [{ value: 42 }]);
  const replay = await call(enabled); assert.equal(replay.headers['Idempotent-Replayed'], 'true'); assert.equal(queries, 2);
  // The same stored receipt must not serve a disabled override on replay.
  await assert.rejects(call(disabled), error => error.code === 'EMBED_FEATURE_DISABLED');
  assert.equal(queries, 2);
});
