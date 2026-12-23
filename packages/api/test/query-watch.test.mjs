import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { interactiveRequest } from '@opensight/query-engine';
import { convertDefinition } from '@opensight/web/analysis';
import { changeDashboard, dashboardVersion, describeDashboard } from '../dist/dashboard-model.js';
import { HostedDashboards } from '../dist/hosted-dashboards.js';
import { HostedData } from '../dist/hosted-data.js';
import { HostedDataRoutes } from '../dist/hosted-data-routes.js';
import { QueryWatch } from '../dist/query-watch.js';
import { startApi } from './automation-helpers.mjs';
import { authFixture } from './hosted-helpers.mjs';
import { organizationApi } from './organization-helpers.mjs';
import { sourceFixture, upload } from './source-helpers.mjs';
import { serving } from './v1-helpers.mjs';

const key = { surface: 'visual', assetId: 'orders', visualId: 'trend', datasetId: 'sales' };
const sample = { ...key, elapsedMs: 10, queueMs: 2 };

test('#518 a rolling window excludes old and future observations and compares the two halves', () => {
  let now = 99;
  const watch = new QueryWatch(() => now);
  function add(time, elapsedMs, queueMs = 0, visualId = 'trend') {
    now = time;
    watch.record('a', { ...key, visualId, elapsedMs, queueMs });
  }
  add(99, 800);
  add(100, 10, 4);
  add(125, 30, 0);
  add(149, 16, 1, 'table');
  add(150, 40, 2);
  add(175, 5, 0, 'single');
  add(199, 12, 3, 'table');
  add(200, 50, 6);
  add(201, 900);
  const result = watch.watch('a', { windowMs: 100, now: 200 });
  assert.deepEqual(result.slowest, [
    { ...key, count: 4, avgElapsedMs: 32.5, maxElapsedMs: 50, avgQueueMs: 3, maxQueueMs: 6,
      lastSeenAt: 200, trend: { deltaMs: 25, direction: 'rising' } },
    { ...key, visualId: 'table', count: 2, avgElapsedMs: 14, maxElapsedMs: 16, avgQueueMs: 2, maxQueueMs: 3,
      lastSeenAt: 199, trend: { deltaMs: -4, direction: 'falling' } },
    { ...key, visualId: 'single', count: 1, avgElapsedMs: 5, maxElapsedMs: 5, avgQueueMs: 0, maxQueueMs: 0,
      lastSeenAt: 175, trend: null },
  ]);
  assert.deepEqual(result.mostFrequent, result.slowest);
});

test('#518 groups include all four identifiers and never cross namespaces', () => {
  let now = 0;
  const watch = new QueryWatch(() => now);
  for (const change of [{}, { assetId: 'other' }, { datasetId: 'other' }, { surface: 'dashboard' }, { datasetId: undefined, visualId: undefined }]) {
    watch.record('a', { ...sample, ...change });
  }
  now = 100;
  watch.record('a', sample);
  watch.record('b', { ...sample, elapsedMs: 400 });
  const a = watch.watch('a', { windowMs: 100 }).mostFrequent;
  assert.equal(a.length, 5);
  assert.equal(a[0].count, 2);
  assert.deepEqual(a[0].trend, { deltaMs: 0, direction: 'flat' });
  assert.ok(a.slice(1).every(g => g.trend === null && g.count === 1));
  assert.equal(a[0].maxElapsedMs, 10);
  const b = watch.watch('b', { windowMs: 100 }).slowest;
  assert.equal(b.length, 1);
  assert.equal(b[0].count, 1);
  assert.equal(b[0].avgElapsedMs, 400);
  assert.deepEqual(watch.watch('empty', { windowMs: 100 }), { slowest: [], mostFrequent: [] });
});

test('#518 ranks by max or count, breaking ties by mean elapsed time and capping both views', () => {
  const watch = new QueryWatch(() => 100);
  for (const [assetId, times] of Object.entries({ frequent: [1, 1, 1], mixed: [20, 0], slow: [20, 18], spike: [21] })) {
    for (const elapsedMs of times) watch.record('a', { ...sample, assetId, elapsedMs });
  }
  const { slowest, mostFrequent } = watch.watch('a', { windowMs: 100, limit: 2 });
  assert.deepEqual(slowest.map(g => g.assetId), ['spike', 'slow']);
  assert.deepEqual(mostFrequent.map(g => g.assetId), ['frequent', 'slow']);
  for (let i = 0; i < 110; i++) watch.record('a', { ...sample, assetId: String(i) });
  for (const view of ['slowest', 'mostFrequent']) {
    assert.equal(watch.watch('a', { windowMs: 100 })[view].length, 20);
    assert.equal(watch.watch('a', { windowMs: 100, limit: 101 })[view].length, 100);
  }
});

test('#518 tenant and global retention evict the oldest samples from both indexes', () => {
  const watch = new QueryWatch(() => 100);
  const read = scope => watch.watch(scope, { windowMs: 100 }).slowest;
  watch.record('first', sample);
  watch.record('a', { ...sample, elapsedMs: 800 });
  for (let i = 0; i < 2000; i++) watch.record('a', sample);
  assert.equal(read('a')[0].count, 2000);
  assert.equal(read('a')[0].maxElapsedMs, sample.elapsedMs);
  for (let i = 0; i < 17999; i++) watch.record('tenant-' + (i % 9), sample);
  assert.equal(read('first').length, 1);
  watch.record('last', sample);
  assert.deepEqual(read('first'), []);
  assert.equal(read('a')[0].count, 2000);
  watch.record('last', sample);
  assert.equal(read('a')[0].count, 1999);
});

test('#518 invalid timings, identifiers and surfaces are rejected before insertion', () => {
  const watch = new QueryWatch(() => 100);
  const invalid = { code: 'QUERY_WATCH_INVALID_OBSERVATION', status: 400 };
  assert.throws(() => watch.record(' ', sample), invalid);
  for (const change of [
    { assetId: '' }, { visualId: ' ' }, { datasetId: '' }, { datasetId: null }, { surface: 'unknown' },
    ...[-1, Infinity, NaN, '5'].flatMap(n => [{ elapsedMs: n }, { queueMs: n }]),
  ]) assert.throws(() => watch.record('a', { ...sample, ...change }), invalid);
  assert.deepEqual(watch.watch('a', { windowMs: 100 }).slowest, []);
  assert.throws(() => watch.watch('a', { windowMs: 0 }), { code: 'QUERY_WATCH_INVALID_PARAMETERS' });
});

const query = { dimensions: [], measures: [{ fieldId: 'total', columnName: 'amount', aggregation: 'SUM' }], filters: [] };

test('#518 hosted dataset, dashboard and reader timings are recorded once with authenticated scope', async t => {
  const f = await sourceFixture(t), watch = new QueryWatch(f.clock);
  const data = new HostedData(f.sources, undefined, f.budgets);
  const routes = new HostedDataRoutes(data, undefined, undefined, watch);
  const owner = await f.login(), file = await f.sources.upload(owner, upload());
  const reader = await f.login('one', 'other');
  const other = await f.sources.upload(reader, upload());
  const otherFile = await f.metadata.get(await f.login('one', 'other'), f.sources.key(reader, 'source', other.id));
  await f.metadata.put(await f.login('one', 'other'), f.sources.key(reader, 'source', file.id), otherFile.body);
  await routes.prep.save(await f.login(), 'prepared', { name: 'Orders', expectedVersion: 0, pipeline: { version: 1, input: file.id, steps: [] } });
  await f.metadata.put(await f.login(), { kind: 'dataset', id: 'raw' }, {
    definition: { DataSet: { DataSetId: 'raw' } }, sources: [{ kind: 'source', id: file.id, ownerId: owner.userId }],
  });
  const wire = interactiveRequest(query, { dataSet: { DataSet: { Arn: 'urn:synthetic:sales' } }, dataSource: {}, localData: {} }).analysis.Definition;
  for (const [dashboardId, binding] of [['daily', { kind: 'prepared-dataset', id: 'prepared' }], ['weekly', { kind: 'dataset', id: 'raw' }]]) {
    const published = changeDashboard(undefined, { kind: 'publish', create: true, dashboardId, expectedSourceVersion: 1,
      publishedAt: new Date(f.clock()).toISOString(), errors: [], source: { id: 'draft', name: 'Orders', version: 1,
        definition: convertDefinition(wire), datasetBindings: { sales_data: binding } } }, owner.userId);
    await f.metadata.put(await f.login(), { kind: 'dashboard', id: dashboardId }, { definition: describeDashboard(published), published,
      datasets: [binding.kind === 'dataset' ? binding : { ...binding, ownerId: owner.userId }], folderId: null,
      grants: [{ principal: { type: 'user', id: reader.userId }, role: 'viewer' }] });
  }
  const run = async (id, user) => {
    const context = await f.login('one', user);
    const backend = new HostedDashboards(routes, context, async () => {});
    const version = dashboardVersion(await backend.get(id));
    return backend.query(version, version.wireDefinition, 'query');
  };
  const a = await run('daily', 'admin'), b = await run('daily', 'other'), c = await run('weekly', 'admin');
  const d = await routes.prep.execute(await f.login(), 'prepared', 'query', query);
  await routes.prep.execute(await f.login(), 'prepared', 'rows');
  const rows = watch.watch('one', { windowMs: 100 }).mostFrequent;
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], { surface: 'dashboard', assetId: 'daily', datasetId: 'prepared', visualId: 'query', count: 2,
    avgElapsedMs: (a.elapsedMs + b.elapsedMs) / 2, maxElapsedMs: Math.max(a.elapsedMs, b.elapsedMs),
    avgQueueMs: (a.queueMs + b.queueMs) / 2, maxQueueMs: Math.max(a.queueMs, b.queueMs), lastSeenAt: f.clock(), trend: null });
  for (const [assetId, datasetId, result] of [['weekly', 'raw', c], ['prepared', 'prepared', d]]) {
    const group = rows.find(g => g.assetId === assetId);
    assert.equal(group.surface, assetId === 'weekly' ? 'dashboard' : 'visual');
    assert.equal(group.datasetId, datasetId);
    assert.equal(group.count, 1);
    assert.equal(group.avgElapsedMs, result.elapsedMs);
    assert.equal(group.avgQueueMs, result.queueMs);
  }
  assert.deepEqual(watch.watch('two', { windowMs: 100 }).slowest, []);
  const broken = t.mock.method(watch, 'record', () => { throw new Error('unavailable'); });
  assert.deepEqual((await run('weekly', 'admin')).rows, c.rows);
  assert.deepEqual((await run('daily', 'other')).rows, b.rows);
  assert.deepEqual((await routes.prep.execute(await f.login(), 'prepared', 'query', query)).rows, d.rows);
  assert.equal(broken.mock.callCount(), 3);
  const unwatched = new HostedDataRoutes(data);
  assert.deepEqual((await unwatched.prep.execute(await f.login(), 'prepared', 'query', query)).rows, d.rows);
  assert.equal(broken.mock.callCount(), 3);
});

const path = '/api/admin/query-watch';
test('#518 administrators see only their own workspace, including real visual and dataset queries', async t => {
  const { api } = await organizationApi(t);
  const denied = await api(path, 'GET', undefined, 'default-alice');
  assert.equal(denied.status, 403);
  assert.equal(denied.body.errorCode, 'SECURITY_ADMIN_REQUIRED');
  assert.equal((await api(path, 'GET', undefined, '')).status, 401);
  assert.equal((await api(path, 'POST', {})).status, 405);
  assert.equal((await api('/api/namespaces/default/admin/query-watch', 'GET', undefined, 'tenant-admin')).status, 404);
  assert.equal((await api(path, 'GET', undefined, 'tenant-admin', { 'x-namespace-id': 'default' })).status, 403);
  const visual = '/visuals/total-revenue/query';
  const analysis = await api('/analyses/renderable-sales' + visual, 'POST', {}, 'default-alice');
  const dashboard = await api('/dashboards/sales-dashboard' + visual, 'POST', {}, 'default-bob');
  const sales = await api('/api/datasets/sales/query', 'POST', {
    ...query, measures: [{ ...query.measures[0], columnName: 'revenue' }],
  });
  for (const result of [analysis, dashboard, sales]) assert.equal(result.status, 200, JSON.stringify(result.body));
  const response = await api(path);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(response.body).sort(), ['generatedAt', 'mostFrequent', 'slowest', 'windowHours']);
  const { windowHours, generatedAt, slowest, mostFrequent } = response.body;
  assert.equal(windowHours, 24);
  assert.ok(Number.isSafeInteger(generatedAt));
  assert.equal(slowest.length, 3);
  assert.deepEqual(mostFrequent, slowest);
  for (const [assetId, surface, result] of [['renderable-sales', 'visual', analysis], ['sales-dashboard', 'dashboard', dashboard], ['sales', 'visual', sales]]) {
    const group = slowest.find(row => row.assetId === assetId);
    assert.ok(group.lastSeenAt <= generatedAt);
    assert.deepEqual(group, { assetId, surface, datasetId: 'sales', ...(result !== sales && { visualId: 'total-revenue' }),
      count: 1, maxElapsedMs: result.body.elapsedMs, avgElapsedMs: result.body.elapsedMs, maxQueueMs: 0, avgQueueMs: 0,
      lastSeenAt: group.lastSeenAt, trend: null });
  }
  const other = await api(path, 'GET', undefined, 'tenant-admin');
  assert.equal(other.status, 200);
  assert.deepEqual(other.body.slowest, []);
  assert.deepEqual(other.body.mostFrequent, []);
  assert.equal((await api(path + '?limit=1')).body.slowest.length, 1);
});

test('#518 prepared dataset queries and published visuals keep distinct IDs and exclude row previews', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opensight-watch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { api } = await organizationApi(t, { security: { storePath: join(dir, 'security.json') }, prepStorePath: join(dir, 'prep.json') });
  const file = await api('/api/uploads', 'POST', { config: { format: 'csv' }, base64: upload().base64 });
  const dataset = '/api/datasets/orders';
  assert.equal((await api(dataset + '/prep', 'PUT', { name: 'Orders', pipeline: { version: 1, input: file.body.id, steps: [] } })).status, 201);
  assert.equal((await api(dataset + '/rows')).status, 200);
  assert.equal((await api(dataset + '/query', 'POST', { ...query, namespaceId: 'tenant' })).status, 403);
  assert.deepEqual((await api(path)).body.slowest, []);
  assert.equal((await api(dataset + '/query', 'POST', query)).status, 200);
  const wire = interactiveRequest(query, { dataSet: { DataSet: { Arn: 'urn:synthetic:sales' } }, dataSource: {}, localData: {} }).analysis.Definition;
  const draft = { analysisId: 'draft', name: 'Orders', definition: convertDefinition(wire), datasetBindings: { sales_data: { kind: 'prepared-dataset', id: 'orders' } } };
  const created = await api('/api/v1/analyses', 'POST', draft);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const published = await api('/api/v1/analyses/draft/publish', 'POST', {}, undefined, { 'If-Match': '"1"' });
  assert.equal(published.status, 201, JSON.stringify(published.body));
  const id = published.body.DashboardId;
  const visual = await api('/api/v1/dashboards/' + id + '/versions/1/visuals/query/query', 'POST', {});
  assert.equal(visual.status, 200, JSON.stringify(visual.body));
  const { slowest } = (await api(path)).body;
  assert.equal(slowest.length, 2);
  assert.ok(slowest.every(g => g.datasetId === 'orders' && g.count === 1));
  assert.ok(slowest.some(g => g.surface === 'dashboard' && g.assetId === id && g.visualId === 'query'));
  assert.ok(slowest.some(g => g.surface === 'visual' && g.assetId === 'orders' && !('visualId' in g)));
});

test('#518 accepts only bounded whole hours and limits, without tenant selectors', async t => {
  const hour = 3_600_000, now = Date.now();
  const queryWatch = new QueryWatch(() => now - 2 * hour);
  queryWatch.record('default', sample);
  const { api } = await organizationApi(t, { queryWatch });
  for (const params of ['windowHours=0', 'windowHours=169', 'windowHours=-1', 'windowHours=1.5', 'windowHours=',
    'limit=0', 'limit=101', 'limit=-2', 'limit=2.5', 'limit=', 'limit=1e1', 'limit=bad', 'limit=1&limit=2',
    'windowHours=2&windowHours=3', 'namespaceId=default', 'tenantId=default', 'scope=default', 'now=1']) {
    const result = await api(path + '?' + params, 'GET', undefined, 'tenant-admin');
    assert.equal(result.status, 400, params);
    assert.equal(result.body.errorCode, 'QUERY_WATCH_INVALID_PARAMETERS');
  }
  const short = await api(path + '?windowHours=1&limit=1');
  assert.equal(short.body.windowHours, 1);
  assert.deepEqual(short.body.slowest, []);
  const long = await api(path + '?windowHours=168&limit=100');
  assert.equal(long.body.windowHours, 168);
  assert.equal(long.body.mostFrequent.length, 1);
});

test('#518 a reused namespace ID starts with an empty watch', async t => {
  const queryWatch = new QueryWatch();
  queryWatch.record('default', sample);
  queryWatch.record('tenant', sample);
  const { api } = await organizationApi(t, { queryWatch });
  for (const resource of ['groups/team', 'users/alice', 'users/bob', 'namespaces/tenant']) {
    assert.equal((await api('/api/' + resource, 'DELETE', undefined, 'tenant-admin')).status, 200);
  }
  assert.equal((await api('/api/namespaces/tenant', 'PUT', { name: 'Replacement' })).status, 200);
  assert.deepEqual((await api(path, 'GET', undefined, 'tenant-admin')).body.slowest, []);
  assert.equal((await api(path)).body.slowest.length, 1);
});

test('#518 no public fallback, and hosted and serverless requests reach the named unavailable response', async t => {
  const { request } = await startApi(t);
  const local = await request(path);
  assert.equal(local.status, 503);
  assert.equal((await local.json()).errorCode, 'SECURITY_NOT_CONFIGURED');
  const f = await authFixture(t), session = await f.login();
  for (const options of [{}, { invocation: { signal: new AbortController().signal } }]) {
    const call = await serving(t, f, {}, options);
    assert.equal((await call(path)).status, 401);
    for (const url of [path, path + '?windowHours=1&limit=10', '/api/namespaces/' + f.tenant.namespaceId + '/admin/query-watch']) {
      const result = await call(url, { token: session.token });
      assert.equal(result.status, 409, JSON.stringify(result.body));
      assert.equal(result.body.errorCode, 'QUERY_WATCH_UNAVAILABLE');
    }
  }
});
