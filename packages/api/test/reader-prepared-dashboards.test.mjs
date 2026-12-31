import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceFixture, upload, policy, registration } from './source-helpers.mjs';
import { HostedData } from '../dist/hosted-data.js';
import { HostedDataRoutes } from '../dist/hosted-data-routes.js';
import { HostedDashboards } from '../dist/hosted-dashboards.js';
import { changeDashboard, describeDashboard, dashboardVersion } from '../dist/dashboard-model.js';

const denied = { code: 'DASHBOARD_DATASET_ACCESS_DENIED', status: 403 };
const simple = input => ({ version: 1, input, steps: [] });
const joined = { version: 1, input: { dataset: 'left' }, steps: [
  { id: 'join', kind: 'join', config: { source: { dataset: 'right' }, joinType: 'inner', keys: [{ left: 'region', right: 'region' }], prefix: 'r_' } },
  { id: 'sum', kind: 'aggregate', config: { groupBy: [], measures: [{ column: 'amount', name: 'amount', aggregation: 'SUM' }] } },
] };
const definition = { dataSetIdentifierDeclarations: [{ identifier: 'sales', dataSetArn: 'urn:synthetic:sales' }],
  sheets: [{ sheetId: 'sheet', visuals: [{ kpiVisual: { visualId: 'total', chartConfiguration: { fieldWells: { values: [
    { numericalMeasureField: { fieldId: 'value', column: { dataSetIdentifier: 'sales', columnName: 'amount' }, aggregationFunction: { simpleNumericalAggregation: 'SUM' } } },
  ] } } } }] }], calculatedFields: [], filterGroups: [] };

async function fixture(t, { missingRight = false, pipeline = joined } = {}) {
  const f = await sourceFixture(t), data = new HostedData(f.sources, undefined, f.budgets), routes = new HostedDataRoutes(data);
  const login = (user = 'admin', ns = 'one') => f.login(ns, user);
  const file = async (user, id, csv, p = policy, ns = 'one') => {
    const source = await f.sources.upload(await login(user, ns), { ...upload(p), base64: Buffer.from(csv).toString('base64') });
    const c = await login(user, ns), old = await f.metadata.get(c, f.sources.key(c, 'source', source.id));
    await f.metadata.batch(c, [{ key: { kind: 'source', id, ownerId: user }, body: old.body, expectedVersion: 0 }, { key: f.sources.key(c, 'source', source.id), body: null, expectedVersion: 1 }]);
  };
  const save = async (id, pipeline, user = 'admin', ns = 'one') => routes.prep.save(await login(user, ns), id, { name: id, pipeline, expectedVersion: 0 });
  const publish = async (ns = 'one') => {
    const record = changeDashboard(undefined, { kind: 'publish', create: true, expectedSourceVersion: 1, dashboardId: 'daily', publishedAt: '2026-10-28T00:00:00.000Z', errors: [],
      source: { id: 'analysis', name: 'Daily', version: 1, definition, datasetBindings: { sales: { kind: 'prepared-dataset', id: 'sales' } } } }, 'admin');
    await f.metadata.put(await login('admin', ns), { kind: 'dashboard', id: 'daily' }, { definition: describeDashboard(record), published: record, folderId: null,
      datasets: [{ kind: 'prepared-dataset', id: 'sales', ownerId: 'admin' }], grants: [{ principal: { type: 'user', id: 'other' }, role: 'viewer' }] });
  };
  const role = async (ns = 'one') => f.metadata.put(await login('admin', ns), { kind: 'user', id: 'other' }, { name: 'Reader', role: 'reader' }, 1);
  await file('admin', 'orders', 'region,amount\neast,1000\nwest,2000\nowner-only,900000\n');
  await file('admin', 'regions', 'region\neast\nwest\nowner-only\n');
  await file('other', 'orders', 'region,amount\neast,4\nwest,6\nreader-unmatched,100\n');
  if (!missingRight) await file('other', 'regions', 'region\neast\nwest\n');
  await save('left', simple('orders')); await save('right', simple('regions')); await save('sales', pipeline);
  await publish(); await role();
  const backend = async (user = 'other', ns = 'one') => {
    const c = await login(user, ns); data.begin(c);
    return new HostedDashboards(routes, c, async () => {});
  };
  const query = async (user = 'other', ns = 'one') => {
    const b = await backend(user, ns), v = dashboardVersion(await b.get('daily'));
    return b.query(v, v.wireDefinition, 'total');
  };
  return { ...f, data, routes, login, file, save, publish, role, backend, query };
}

test('Issue 155: reader executes the publisher recipe, including nested joins and aggregation, on reader sources', async t => {
  const f = await fixture(t);
  // Same-ID reader recipes must NOT replace the publisher's recipe. The recipe
  // above joins away reader-unmatched; this substitution would return 110.
  const c = await f.login('other');
  await f.db.transaction(async db => {
    const owner = await db.query("SELECT body FROM h1_resources WHERE tenant_id = ? AND namespace_id = ? AND kind = 'prepared-dataset' AND owner_id = 'admin' AND resource_id = 'left'", [c.tenantId, c.namespaceId]);
    const body = JSON.parse(owner[0].body); body.resource.dataSetId = 'sales';
    await db.query("INSERT INTO h1_resources (tenant_id,namespace_id,kind,owner_id,resource_id,body,version) VALUES (?,?,'prepared-dataset','other','sales',?,1)", [c.tenantId, c.namespaceId, JSON.stringify(body)]);
  });
  const reads = [], original = f.sources.payload.bind(f.sources);
  f.sources.payload = (c, s) => { reads.push([c.tenantId, c.userId, s.id]); return original(c, s); };
  assert.deepEqual((await f.query()).rows, [{ value: 10 }]);
  assert.deepEqual(reads, [['tenant-one', 'other', 'orders'], ['tenant-one', 'other', 'regions']]);
  await assert.rejects(f.metadata.get(await f.login('other'), { kind: 'prepared-dataset', id: 'sales', ownerId: 'admin' }), { code: 'RESOURCE_NOT_FOUND' });
});

test('Issue 155: one missing joined source denies before payload I/O, with no owner-source fallback', async t => {
  const f = await fixture(t, { missingRight: true });
  f.sources.payload = async () => assert.fail('Denied graphs must not open any source');
  await assert.rejects(f.query(), denied);
});

test('Issue 155: source authorization on unused branches, append inputs and nested step inputs cannot be bypassed', async t => {
  for (const pipeline of [
    { ...simple('orders'), steps: [{ id: 'keep', kind: 'select', config: { columns: ['region', 'amount'] } },
      { id: 'hidden', kind: 'join', config: { source: { dataset: 'right' }, joinType: 'left', keys: [{ left: 'region', right: 'region' }], prefix: 'r_' } }], output: 'keep' },
    { ...simple('regions'), steps: [{ id: 'append', kind: 'append', config: { source: 'regions' } }] },
    { ...joined, steps: [joined.steps[0], { ...joined.steps[1], config: { ...joined.steps[1].config, groupBy: ['region'] } },
      { id: 'branch', from: 'join', kind: 'join', config: { source: { step: 'sum' }, joinType: 'left', keys: [{ left: 'region', right: 'region' }], prefix: 's_' } }] },
  ]) {
    const f = await fixture(t, { missingRight: true, pipeline });
    f.sources.payload = async () => assert.fail('Denied branches must not read payloads');
    await assert.rejects(f.query(), denied);
  }
});

test('Issue 155: owner root and nested Blaze artifacts are populated but never read or refreshed by a reader', async t => {
  const f = await fixture(t);
  await f.routes.prep.configure(await f.login(), 'left', { expectedVersion: 1, mode: 'BLAZE', intervalMinutes: null });
  await f.routes.prep.execute(await f.login(), 'left', 'refresh');
  await f.routes.prep.execute(await f.login(), 'sales', 'refresh');
  assert.equal(f.data.cache.countTenant('tenant-one'), 2);
  assert.deepEqual((await f.query('admin')).rows, [{ value: 903000 }]);
  f.data.cache.read = () => assert.fail('Reader must not consume any cached artifact, including nested outputs');
  f.data.cache.refresh = async () => assert.fail('Reader execution must not write publisher artifacts');
  assert.deepEqual((await f.query()).rows, [{ value: 10 }]);
});

test('Issue 155: reader RLS is applied before joins and aggregation; denied columns cannot be recovered through prep', async t => {
  const f = await fixture(t);
  const c = await f.login('other'), key = f.sources.key(c, 'source', 'orders'), source = await f.metadata.get(c, key);
  const rowPolicy = { rowLevel: true, rowRules: [{ id: 'east', principals: [{ type: 'user', id: 'other' }], predicate: { column: 'region', operator: 'eq', value: 'east' } }] };
  // Trusted policy administration; readers never get a policy-edit HTTP capability.
  await f.db.transaction(db => db.query("UPDATE h1_resources SET body = ?, version = version + 1 WHERE tenant_id = ? AND namespace_id = ? AND kind = 'source' AND owner_id = 'other' AND resource_id = 'orders'", [JSON.stringify({ ...source.body, policy: rowPolicy }), c.tenantId, c.namespaceId]));
  assert.deepEqual((await f.query()).rows, [{ value: 4 }]);
  await f.db.transaction(db => db.query("UPDATE h1_resources SET body = ?, version = version + 1 WHERE tenant_id = ? AND namespace_id = ? AND kind = 'source' AND owner_id = 'other' AND resource_id = 'orders'", [JSON.stringify({ ...source.body, policy: { ...rowPolicy, protectedColumns: ['amount'], columnGrants: [] } }), c.tenantId, c.namespaceId]));
  await assert.rejects(f.query(), denied);
});

test('Issue 155: revoking a source after publication or during execution denies instead of serving stale/partial data', async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.query()).rows, [{ value: 10 }]);
  const c = await f.login('other'), source = await f.metadata.get(c, f.sources.key(c, 'source', 'regions'));
  const revoke = () => f.db.transaction(async db => {
    await db.query("UPDATE h1_resources SET body = ?, version = version + 1 WHERE tenant_id = ? AND namespace_id = ? AND kind = 'source' AND owner_id = 'other' AND resource_id = 'regions'", [JSON.stringify({ ...source.body, policy: { rowLevel: true, rowRules: [] } }), c.tenantId, c.namespaceId]);
    await db.query('UPDATE h1_revisions SET policy = policy + 1 WHERE tenant_id = ? AND namespace_id = ?', [c.tenantId, c.namespaceId]);
  });
  // This mutation is trusted setup; exercise the same source revision/policy
  // update that invalidates all admitted graph snapshots.
  const original = f.sources.payload.bind(f.sources); let revoked = false;
  f.sources.payload = async (context, source) => { const result = await original(context, source); if (!revoked) { revoked = true; await revoke(); } return result; };
  await assert.rejects(f.query(), denied);
  f.sources.payload = original;
  await assert.rejects(f.query(), denied);
});

test('Issue 155: tenant isolation and fabricated published versions remain closed even with identical IDs', async t => {
  const f = await fixture(t), a = await f.backend(), av = dashboardVersion(await a.get('daily'));
  // The other tenant has all the same identities, recipe IDs and dashboard ID,
  // but its reader lacks regions. Tenant A's source/cache cannot fill that gap.
  await f.file('admin', 'orders', 'region,amount\neast,900\n', policy, 'two');
  await f.file('admin', 'regions', 'region\neast\n', policy, 'two');
  await f.file('other', 'orders', 'region,amount\neast,7\n', policy, 'two');
  await f.save('left', simple('orders'), 'admin', 'two'); await f.save('right', simple('regions'), 'admin', 'two'); await f.save('sales', joined, 'admin', 'two');
  await f.publish('two'); await f.role('two');
  const b = await f.backend('other', 'two');
  await assert.rejects(b.query(av, av.wireDefinition, 'total'), denied);
  await assert.rejects(a.query(structuredClone(av), av.wireDefinition, 'total'), denied);
  await assert.rejects(f.query('other', 'two'), denied);
  // A forged TenantContext cannot opt into the other tenant either.
  await assert.rejects(f.routes.prep.readerDashboardVisual({ ...await f.login('other'), tenantId: 'tenant-two' }, 'admin', 'sales', {}, 'total', 'urn:synthetic:sales'), denied);
});

test('Issue 155: unsupported or cyclic stored recipe shapes fail with the dashboard denial', async t => {
  const f = await fixture(t), c = await f.login(), key = { kind: 'prepared-dataset', ownerId: 'admin', id: 'right' }, original = await f.metadata.get(c, key);
  for (const pipeline of [simple({ dataset: 'sales' }), { ...simple('regions'), steps: [{ id: 'unknown', kind: 'customSql', config: { sql: 'select * from owner_data' } }] }]) {
    await f.db.transaction(db => db.query("UPDATE h1_resources SET body = ? WHERE tenant_id = ? AND namespace_id = ? AND kind = 'prepared-dataset' AND owner_id = 'admin' AND resource_id = 'right'", [JSON.stringify({ ...original.body, resource: { ...original.body.resource, opensightPrep: pipeline } }), c.tenantId, c.namespaceId]));
    await assert.rejects(f.query(), denied);
    const context = await f.login('other'), content = new EmbedContent(f.data);
    await assert.rejects(content.content(context, { anonymous: false, tags: {}, experience: { kind: 'dashboard', dashboardId: 'daily' } }), denied);
    await assert.rejects(new JobRenderer(f.data, content).render(context, { kind: 'report', dashboardId: 'daily' }, new Date()), denied);
  }
});

test('Issue 190: AI Assistant schema follows the authorized dashboard recipe and reader leaves', async t => {
  const f = await fixture(t);
  const context = await f.login('admin');
  await f.metadata.put(context, { kind: 'user', id: 'other' }, { name: 'Reader AI', role: 'reader_ai' }, 2);
  const backend = await f.backend(), v = dashboardVersion(await backend.get('daily'));
  assert.deepEqual((await backend.questionSchema(v)).columns.map(c => c.name), ['amount']);
  await assert.rejects(backend.questionSchema(structuredClone(v)), denied);
  const missing = await fixture(t, { missingRight: true });
  await missing.metadata.put(await missing.login(), { kind: 'user', id: 'other' }, { name: 'Reader AI', role: 'reader_ai' }, 2);
  const b = await missing.backend();
  await assert.rejects(b.questionSchema(dashboardVersion(await b.get('daily'))));
});

test('Issue 280: readers re-execute STORED recipes and never consume owner materializations', async t => {
  const { StoredTableFiles } = await import('../dist/stored-tables.js');
  const { dirname, join } = await import('node:path');
  const f = await fixture(t);
  f.data.storedFiles = new StoredTableFiles(join(dirname(f.path), 'computed'));
  for (const id of ['left', 'sales']) {
    await f.routes.prep.configure(await f.login(), id, { expectedVersion: 1, mode: 'STORED', intervalMinutes: null });
    await f.routes.prep.execute(await f.login(), id, 'publish');
  }
  assert.deepEqual((await f.query('admin')).rows, [{ value: 903000 }]);
  f.data.storedFiles.read = async () => assert.fail('Reader must never read owner stored rows');
  f.data.storedFiles.write = async () => assert.fail('Reader must never publish owner stored rows');
  assert.deepEqual((await f.query()).rows, [{ value: 10 }]);
  const c = await f.login('other'), key = f.sources.key(c, 'source', 'orders'), source = await f.metadata.get(c, key);
  await f.db.transaction(db => db.query("UPDATE h1_resources SET body = ?, version = version + 1 WHERE tenant_id = ? AND namespace_id = ? AND kind = 'source' AND owner_id = 'other' AND resource_id = 'orders'", [JSON.stringify({ ...source.body, policy: { rowLevel: true, rowRules: [] } }), c.tenantId, c.namespaceId]));
  await assert.rejects(f.query(), denied);
});

import { dashboardInputAccess } from '../dist/dashboard-inputs.js';
import { EmbedContent } from '../dist/embed-content.js';
import { JobRenderer } from '../dist/job-renderer.js';

const orders = { sourceId: 'orders', columns: ['region', 'amount'], predicate: { column: 'region', operator: 'eq', value: 'east' } };
const regions = { sourceId: 'regions', columns: ['region'], predicate: null };
async function promote(f, inputs, verb = 'PUT', actor = 'admin', principal = { type: 'user', id: 'other' }) {
  return f.metadata.assetTransaction(await f.login(actor), verb !== 'GET', catalog =>
    dashboardInputAccess(catalog, 'daily', 1, principal, f.clock(), verb, { inputs }));
}

test('#515 dashboard input grants check all nested recipients and recheck the reader on use', async t => {
  const f = await fixture(t, { pipeline: simple('orders') });
  const principal = { type: 'group', id: 'product' };
  await f.metadata.batch(await f.login(), [
    { key: { kind: 'group', id: 'product' }, body: { name: 'Product', userIds: [], groupIds: ['team'] }, expectedVersion: 0 },
    { key: { kind: 'group', id: 'team' }, body: { name: 'Team', userIds: ['other'] }, expectedVersion: 0 }
  ]);
  const bind = async (expectedVersion, principals) => f.sources.bind(await f.login(), 'orders', { expectedVersion,
    policy: { rowLevel: true, rowRules: [{ id: 'east', principals, predicate: orders.predicate }] } });
  await bind(1, [{ type: 'user', id: 'admin' }]);
  await assert.rejects(promote(f, [orders], 'PUT', 'admin', principal), { code: 'DASHBOARD_INPUT_NOT_GRANTABLE' });
  await bind(2, [principal]);
  await promote(f, [orders], 'PUT', 'admin', principal);
  assert.deepEqual((await f.query()).rows, [{ value: 1000 }]);
  await f.metadata.put(await f.login(), { kind: 'group', id: 'team' }, { name: 'Team', userIds: [] }, 1);
  await assert.rejects(f.query(), denied);
});

test('Issue 459: all nested join inputs must be granted, both sides filter before aggregate, owner caches are never used', async t => {
  const f = await fixture(t, { missingRight: true });
  await f.routes.prep.configure(await f.login(), 'left', { expectedVersion: 1, mode: 'BLAZE', intervalMinutes: null });
  const refused = { code: 'DASHBOARD_INPUT_NOT_GRANTABLE' };
  for (const inputs of [[orders], [regions], [orders, { ...regions, sourceId: 'unrelated' }], [{ ...orders, columns: ['amount'] }, regions]]) {
    await assert.rejects(promote(f, inputs), refused);
  }
  await assert.rejects(f.query(), denied);
  await promote(f, [orders, regions]);
  await f.routes.prep.execute(await f.login(), 'left', 'refresh');
  await f.routes.prep.execute(await f.login(), 'sales', 'refresh');
  assert.deepEqual((await f.query('admin')).rows, [{ value: 903000 }]);
  f.data.cache.read = f.data.cache.refresh = () => assert.fail('Owner cache I/O');
  assert.deepEqual((await f.query()).rows, [{ value: 1000 }]);
  // Reverse the restriction onto the lookup side. Row admission must precede the join.
  await promote(f, [{ ...orders, predicate: null }, { ...regions, predicate: { ...orders.predicate, value: 'west' } }]);
  assert.deepEqual((await f.query()).rows, [{ value: 2000 }]);
  await f.sources.retire(await f.login(), 'regions', 1);
  f.sources.dashboardPayload = () => assert.fail('No payload I/O before the complete graph passes');
  await assert.rejects(f.query(), denied);
  assert.deepEqual(await promote(f, [], 'GET'), { status: 'INPUT_NOT_GRANTABLE' });
  await promote(f, [], 'DELETE');
});

test('Issue 459: tenant, recipe, published version, STORED cache and fixed delivery boundaries survive promotion', async t => {
  const { StoredTableFiles } = await import('../dist/stored-tables.js');
  const { dirname, join } = await import('node:path');
  const f = await fixture(t, { pipeline: simple('orders') });
  f.data.storedFiles = new StoredTableFiles(join(dirname(f.path), 'computed'));
  await f.routes.prep.configure(await f.login(), 'sales', { expectedVersion: 1, mode: 'STORED', intervalMinutes: null });
  await promote(f, [orders]);
  await f.routes.prep.execute(await f.login(), 'sales', 'publish');
  assert.deepEqual((await f.query('admin')).rows, [{ value: 903000 }]);
  f.data.storedFiles.readCurrent = () => assert.fail('Owner STORED cache I/O');
  assert.deepEqual((await f.query()).rows, [{ value: 1000 }]);
  const context = await f.login('other'), content = new EmbedContent(f.data), asset = await content.asset(context, 'dashboard', 'daily');
  const visuals = await content.visuals(context, { anonymous: false, tags: {}, experience: { kind: 'dashboard', dashboardId: 'daily' } }, asset);
  assert.deepEqual(visuals[0].rows, [{ value: 1000 }]);
  const jobs = new JobRenderer(f.data, content), report = { kind: 'report', dashboardId: 'daily' };
  assert.match((await jobs.render(context, report, new Date())).html, />1,?000</);
  await f.file('admin', 'orders', 'region,amount\neast,900\n', policy, 'two');
  await f.save('sales', simple('orders'), 'admin', 'two');
  await f.publish('two'); await f.role('two');
  const a = await f.backend(), v = dashboardVersion(await a.get('daily'));
  const b = await f.backend('other', 'two');
  await assert.rejects(b.query(v, v.wireDefinition, 'total'), denied);
  await assert.rejects(a.query(structuredClone(v), v.wireDefinition, 'total'), denied);
  await assert.rejects(f.query('other', 'two'), denied);
  const otherTenant = await f.login('other', 'two');
  const grant = { anonymous: false, tags: {}, experience: { kind: 'dashboard', dashboardId: 'daily' } };
  // Both tenants have the same dashboard, publisher and input IDs. Neither
  // the first tenant's authorized asset nor its promoted upload can be reused.
  await assert.rejects(content.visuals(otherTenant, grant, asset), denied);
  await assert.rejects(jobs.render(otherTenant, report, new Date()), denied);
  await promote(f, [], 'DELETE');
  await assert.rejects(content.content(await f.login('other'), grant), denied);
  await assert.rejects(jobs.render(await f.login('other'), report, new Date()), denied);
  await promote(f, [orders]);
  await f.routes.prep.save(await f.login(), 'sales', { name: 'Replacement', expectedVersion: 2, pipeline: simple('orders') });
  f.sources.dashboardPayload = () => assert.fail('Recipe changed');
  assert.deepEqual(await promote(f, [], 'GET'), { status: 'INPUT_NOT_GRANTED' });
  await assert.rejects(f.query(), denied);
});

test('Issue 459: hidden joins and append branches cannot bypass preflight or recover a denied column', async t => {
  const pipeline = { ...simple('orders'), steps: [
    { id: 'keep', kind: 'select', config: { columns: ['region', 'amount'] } },
    { id: 'hidden', kind: 'join', config: { source: 'regions', joinType: 'left', keys: [{ left: 'region', right: 'region' }], prefix: 'r_' } },
    { id: 'append', from: 'keep', kind: 'append', config: { source: 'orders' } },
  ], output: 'keep' };
  const f = await fixture(t, { pipeline, missingRight: true });
  await assert.rejects(promote(f, [orders]), { code: 'DASHBOARD_INPUT_NOT_GRANTABLE' });
  await promote(f, [orders, regions]);
  const source = await f.sources.get(await f.login(), 'orders');
  await f.sources.bind(await f.login(), 'orders', { expectedVersion: source.version, policy: { ...policy, protectedColumns: ['amount'], columnGrants: [] } });
  f.sources.dashboardPayload = () => assert.fail('Denied column must fail before loading the upload');
  await assert.rejects(f.query(), denied);
  assert.deepEqual(await promote(f, [], 'GET'), { status: 'INPUT_NOT_GRANTABLE' });
  await assert.rejects(promote(f, [orders, regions]), { code: 'DASHBOARD_INPUT_NOT_GRANTABLE' });
  await assert.rejects(f.query(), denied);
});

test('Issue 459: object-backed file checks reader identity, projected schema and revocation during artifact I/O', async t => {
  const f = await fixture(t, { pipeline: simple('orders') });
  const key = { kind: 'source', ownerId: 'admin', id: 'orders' };
  const binding = { version: 4, connectorId: 'file', state: 'active', objectId: 'object', rowCount: 3, expiresAt: '2099-01-01T00:00:00.000Z',
    columns: [{ name: 'region', type: 'STRING' }, { name: 'amount', type: 'INTEGER' }, { name: 'private', type: 'STRING' }] };
  await f.metadata.put(await f.login(), key, { binding, policy }, 1);
  await f.metadata.put(await f.login(), { kind: 'user', id: 'other' }, { name: 'Reader', role: 'reader_ai' }, 2);
  await promote(f, [orders]);
  const b = await f.backend(), v = dashboardVersion(await b.get('daily'));
  assert.deepEqual((await b.questionSchema(v)).columns.map(c => c.name), ['region', 'amount']);
  let revoke = false;
  f.sources.artifacts = async (context, resource, verify) => {
    assert.equal(context.userId, 'other'); assert.equal(resource.ownerId, 'admin');
    assert.equal(resource.body.binding.objectId, 'object'); await verify();
    if (revoke) await promote(f, [], 'DELETE');
    return { rows: [['east', 10, 'a'], ['west', 20, 'b'], ['east', 30, 'c']] };
  };
  assert.deepEqual((await f.query()).rows, [{ value: 40 }]);
  revoke = true;
  await assert.rejects(f.query(), denied);
  await promote(f, [orders]);
  f.advance(Date.parse(binding.expiresAt) - f.clock());
  await assert.rejects(f.query(), denied);
});

test('Issue 459: author owner may promote, another co-owner may not, revocation never substitutes same-ID personal data', async t => {
  const f = await fixture(t, { pipeline: simple('orders') });
  // Both members have a source named orders. D-85 initially admits the reader's copy.
  assert.deepEqual((await f.query()).rows, [{ value: 110 }]);
  const asset = await f.metadata.get(await f.login(), { kind: 'dashboard', id: 'daily' });
  await f.metadata.put(await f.login(), { kind: 'dashboard', id: 'daily' }, { ...asset.body, grants: ['admin', 'other'].map(id => ({ principal: { type: 'user', id }, role: 'co-owner' })) }, 1);
  await f.metadata.put(await f.login(), { kind: 'user', id: 'other' }, { name: 'Co-owner', role: 'author' }, 2);
  await f.metadata.put(await f.login(), { kind: 'user', id: 'admin' }, { name: 'Owner', role: 'author' }, 1);
  await assert.rejects(promote(f, [orders], 'PUT', 'other'), { code: 'METADATA_WRITE_FORBIDDEN' });
  await promote(f, [orders]);
  assert.deepEqual((await f.query()).rows, [{ value: 1000 }]);
  await promote(f, [], 'DELETE');
  f.sources.payload = f.sources.dashboardPayload = () => assert.fail('Revoked access must not fall back to another source');
  await assert.rejects(f.query(), denied);
});

test('Issue 459: source policy and overlapping grants intersect and live database credentials cannot be promoted', async t => {
  const f = await fixture(t, { pipeline: simple('orders') });
  const principal = { type: 'user', id: 'other' }, group = { type: 'group', id: 'team' };
  await f.metadata.put(await f.login(), { kind: 'group', id: group.id }, { name: 'Team', userIds: ['other'] });
  await f.sources.bind(await f.login(), 'orders', { expectedVersion: 1, policy: { rowLevel: true,
    rowRules: [{ id: 'valid', principals: [group], predicate: { column: 'amount', operator: 'lt', value: 5000 } }] } });
  await promote(f, [{ ...orders, predicate: null }], 'PUT', 'admin', principal);
  assert.deepEqual((await f.query()).rows, [{ value: 3000 }]);
  await promote(f, [orders], 'PUT', 'admin', group);
  assert.deepEqual((await f.query()).rows, [{ value: 1000 }]);
  await f.sources.create(await f.login(), 'live', registration());
  await f.routes.prep.save(await f.login(), 'sales', { name: 'Live', pipeline: simple('live'), expectedVersion: 1 });
  assert.deepEqual(await promote(f, [], 'GET'), { status: 'INPUT_NOT_GRANTABLE' });
  await assert.rejects(promote(f, [{ ...orders, sourceId: 'live' }]), { code: 'DASHBOARD_INPUT_NOT_GRANTABLE' });
  await assert.rejects(f.query(), denied);
});
