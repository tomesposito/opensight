import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceFixture, registration, upload, policy } from './source-helpers.mjs';
import { EmbedSources } from '../dist/embed-sources.js';
import { HostedData } from '../dist/hosted-data.js';
import { HostedPrep } from '../dist/hosted-prep.js';
import { expireUploads } from '../dist/source-maintenance.js';
const protectedPolicy = { rowLevel: true, rowRules: [{ id: 'east', principals: [{ type: 'user', id: 'admin' }], predicate: { column: 'region', operator: 'eq', value: 'east' } }], protectedColumns: ['private'], columnGrants: [] };
const query = { dimensions: [], measures: [{ fieldId: 'total', columnName: 'amount', aggregation: 'SUM' }], filters: [] };
const pipe = input => ({ version: 1, input, steps: [] });

test('#580 discovery retains the file name and expiry without admitting expired data, then dismissal removes both payloads', async t => {
  const f = await sourceFixture(t), c = await f.login(), data = new HostedData(f.sources, undefined, f.budgets);
  const name = 'Order totals.csv', expiresAt = new Date(f.clock() + 60000).toISOString();
  const saved = await f.sources.upload(c, { ...upload(policy, expiresAt), name });
  const { id, version } = saved;
  assert.equal(saved.name, name);
  assert.equal((await data.discover(c))[0].name, name);
  await assert.rejects(f.sources.dismissExpired(c, id, version), { code: 'SOURCE_NOT_EXPIRED', status: 409 });
  f.advance(60001);
  assert.deepEqual(await data.discover(c), [{ id, name, version, connectorId: 'file', expiresAt,
    available: false, columns: [], errorCode: 'UPLOAD_EXPIRED' }]);
  await assert.rejects(data.execute(c, id, 'output', {}), { code: 'UPLOAD_EXPIRED' });
  await assert.rejects(new HostedPrep(data).save(c, 'orders', { name: 'Orders', pipeline: pipe(id), expectedVersion: 0 }), { code: 'UPLOAD_EXPIRED' });
  await assert.rejects(f.sources.dismissExpired(await f.login('one', 'other'), id, version), { code: 'RESOURCE_NOT_FOUND' });
  await assert.rejects(f.sources.dismissExpired(c, id, version + 1), { code: 'METADATA_CONFLICT' });
  const { secretId } = await f.sources.stored(c, id);
  assert.deepEqual((await f.metadata.list(c, 'secret')).map(s => s.id).sort(), [secretId, secretId + '_sample']);
  await f.sources.dismissExpired(c, id, version);
  assert.deepEqual(await data.discover(c), []);
  assert.deepEqual(await f.metadata.list(c, 'secret'), []);
  await assert.rejects(f.sources.stored(c, id), { code: 'RESOURCE_NOT_FOUND' });
});

test('#580 an upload already cleaned by the expiry sweep can be dismissed with its new version', async t => {
  const f = await sourceFixture(t), c = await f.login(), data = new HostedData(f.sources, undefined, f.budgets);
  const { id } = await f.sources.upload(c, { ...upload(policy, new Date(f.clock() + 1000).toISOString()), name: 'sales.csv' });
  await expireUploads(f.db, f.clock() + 1000);
  assert.deepEqual(await f.metadata.list(c, 'secret'), []);
  const [row] = await data.discover(c);
  assert.equal(row.name, 'sales.csv');
  assert.equal(row.version, 2);
  assert.equal(row.errorCode, 'UPLOAD_EXPIRED');
  await f.sources.dismissExpired(c, id, row.version);
  assert.deepEqual(await data.discover(c), []);
});

test('#580 failed display metadata lookup preserves the original discovery error and the rest of the list', async t => {
  const f = await sourceFixture(t), c = await f.login(), data = new HostedData(f.sources, undefined, f.budgets);
  await f.sources.create(c, 'ready', registration());
  const entries = await f.sources.catalog(c);
  let loads = 0;
  t.mock.method(f.sources, 'catalog', async () => [{ id: 'legacy', personal: false, load: async () => {
    if (++loads === 1) throw Object.assign(new Error(), { code: 'SOURCE_MIGRATION_REQUIRED' });
    throw new Error('Could not load the source');
  } }, ...entries]);
  const [legacy, ready] = await data.discover(c);
  assert.equal(loads, 2);
  assert.deepEqual(legacy, { id: 'legacy', available: false, columns: [], errorCode: 'SOURCE_MIGRATION_REQUIRED' });
  assert.equal(ready.available, true);
});

test('hosted previews and saves bound metadata transactions for source admission and publication (#446)', async t => {
  const f = await sourceFixture(t), context = await f.login();
  const data = new HostedData(f.sources, undefined, f.budgets), source = await f.sources.upload(context, upload());
  const transactions = t.mock.method(f.db, 'transaction');
  const admitted = await data.admit(context, source.id, 'prep');
  // One scoped principal snapshot, one adapter-specific source lookup and
  // one final revision check, independent of the number of principals.
  assert.ok(transactions.mock.callCount() <= 3, `source admission used ${transactions.mock.callCount()} transactions`);
  transactions.mock.resetCalls();
  await data.finish(context, [admitted, admitted], admitted.revisions);
  assert.equal(transactions.mock.callCount(), 1);
  const stale = { ...admitted, revisions: { ...admitted.revisions, policy: admitted.revisions.policy - 1 } };
  await assert.rejects(data.finish(context, [admitted, stale], admitted.revisions), { code: 'METADATA_REVISED' });
});

test('hosted discovery bounds metadata work while applying each source policy and owner scope (#578)', async t => {
  const f = await sourceFixture(t), c = await f.login(), data = new HostedData(f.sources, undefined, f.budgets);
  await f.sources.create(await f.login('two'), 'foreign', registration());
  await f.sources.create(await f.login('one', 'other'), 'other', registration());
  await f.sources.create(c, 'denied', { ...registration(), policy: { rowLevel: true, rowRules: [] } });
  await f.sources.create(c, 'restricted', { ...registration(), policy: protectedPolicy });
  const transactions = t.mock.method(f.db, 'transaction');
  for (let size = 1; size <= 20; size++) {
    await f.sources.create(c, 'source-' + size, registration());
    if (size !== 1 && size !== 20) continue;
    for (const path of ['discovery', 'ai']) {
      transactions.mock.resetCalls();
      const rows = await data.discover(c, path);
      // One principal snapshot, one owner list and one final revision check.
      assert.ok(transactions.mock.callCount() <= 3, `${path} used ${transactions.mock.callCount()} transactions`);
      assert.equal(rows.length, size + 2);
      assert.deepEqual(rows[0], { id: 'denied', connectorId: 'postgresql', version: 1, available: false, columns: [], errorCode: 'ROW_ACCESS_DENIED' });
      assert.equal(rows[1].id, 'restricted');
      assert.deepEqual(rows[1].columns.map(column => column.name), ['region', 'amount']);
      assert.ok(rows.slice(2).every(row => row.available && row.id.startsWith('source-') && row.columns.length === 3));
      assert.doesNotMatch(JSON.stringify(rows), /secretId|credentials|password|endpointId/);
    }
  }
  const embedded = new HostedData(new EmbedSources(f.metadata, f.key, f.endpoints), undefined, f.budgets);
  await assert.rejects(embedded.discover(c), { code: 'EMBED_SOURCE_UNRESOLVED' });
  await assert.rejects(data.discover({ ...c }), { code: 'TENANT_CONTEXT_REQUIRED' });
});

test('discovery rejects mid-list policy changes and rechecks expiry at publication (#578)', async t => {
  const f = await sourceFixture(t), c = await f.login(), data = new HostedData(f.sources, undefined, f.budgets);
  await f.sources.create(c, 'report', registration());
  const catalog = f.sources.catalog.bind(f.sources);
  t.mock.method(f.sources, 'catalog', async context => {
    const rows = await catalog(context);
    await f.sources.bind(context, 'report', { expectedVersion: 1, policy: protectedPolicy });
    return rows;
  }, { times: 1 });
  await assert.rejects(data.discover(c), { code: 'METADATA_REVISED' });
  await f.sources.upload(c, upload(policy, new Date(f.clock() + 60000).toISOString()));
  const revisions = await f.metadata.revisions(c);
  data.begin(c);
  const rows = await data.discover(c);
  assert.deepEqual(rows.find(row => row.id === 'report').columns.map(column => column.name), ['region', 'amount']);
  f.advance(61000);
  await assert.rejects(data.publication(c, revisions), { code: 'UPLOAD_EXPIRED' });
});

test('H3 discovery, preview, output, query and AI use the same RLS/CLS on uploads and Blaze', async t => {
  const f = await sourceFixture(t), a = await f.login(), data = new HostedData(f.sources, undefined, f.budgets), u = await f.sources.upload(a, upload(protectedPolicy));
  for (const path of ['discovery', 'ai']) assert.deepEqual((await data.schema(a, u.id, path)).columns.map(c => c.name), ['region', 'amount']);
  assert.deepEqual((await data.discover(a))[0].columns.map(c => c.name), ['region', 'amount']);
  await data.refresh(a, u.id);
  for (const mode of ['DIRECT_QUERY', 'BLAZE']) {
    for (const path of ['preview', 'output']) {
      const result = await data.execute(a, u.id, path, { mode });
      assert.deepEqual(result.rows, [{ region: 'east', amount: 10 }, { region: 'east', amount: 30 }]);
      assert.equal(result.rowCount, 2);
      await assert.rejects(data.execute(a, u.id, path, { mode, columns: ['private'] }), { code: 'COLUMN_ACCESS_DENIED' });
    }
    assert.deepEqual((await data.execute(a, u.id, 'query', { mode, query })).rows, [{ total: 40 }]);
    for (const forged of [
      { ...query, dimensions: [{ fieldId: 'secret', columnName: 'private' }] },
      { ...query, filters: [{ columnName: 'private', value: 'a' }] },
      { ...query, calculatedFields: [{ name: 'leak', expression: 'strlen({private})' }], measures: [{ fieldId: 'secret', columnName: 'leak', aggregation: 'SUM' }] },
    ]) await assert.rejects(data.execute(a, u.id, 'query', { mode, query: forged }), { code: 'UNRESOLVED_BINDING' }); // #180: planner conceals denied-column existence.
  }
});
test('H3 cross-tenant, cross-owner, unresolved policy and forged contexts deny before connector/cache I/O', async t => {
  const f = await sourceFixture(t), a = await f.login(); let io = 0;
  const data = new HostedData(f.sources, async () => { io++; throw new Error('must not open source'); }, f.budgets);
  await f.sources.create(await f.login('two'), 'foreign', registration());
  await f.sources.create(await f.login('one', 'other'), 'other', registration());
  await f.sources.create(a, 'no-rules', { ...registration(), policy: { rowLevel: true, rowRules: [] } });
  await f.sources.create(a, 'protected', { ...registration(), policy: protectedPolicy });
  for (const [id, code] of [['foreign', 'RESOURCE_NOT_FOUND'], ['other', 'RESOURCE_NOT_FOUND'], ['missing', 'RESOURCE_NOT_FOUND'], ['no-rules', 'ROW_ACCESS_DENIED']]) {
    for (const path of ['discovery', 'query', 'preview', 'output', 'ai']) await assert.rejects(data.admit(a, id, path), { code });
    await assert.rejects(data.refresh(a, id), { code });
  }
  await assert.rejects(data.execute(a, 'protected', 'output', { columns: ['private'], mode: 'BLAZE' }), { code: 'COLUMN_ACCESS_DENIED' });
  await assert.rejects(data.execute(a, 'protected', 'query', { query: { ...query, filters: [{ columnName: 'private', value: 'a' }] } }), { code: 'UNRESOLVED_BINDING' }); // #180: planner conceals denied-column existence.
  await assert.rejects(data.admit({ ...a }, 'protected', 'query'), { code: 'TENANT_CONTEXT_REQUIRED' });
  assert.equal(io, 0);
});
test('H3 source rotation, retirement, expiry and policy changes invalidate cache admission', async t => {
  const f = await sourceFixture(t), a = await f.login(), data = new HostedData(f.sources, undefined, f.budgets), u = await f.sources.upload(a, upload());
  await data.refresh(a, u.id); await f.sources.bind(a, u.id, { expectedVersion: 1, policy: protectedPolicy });
  await assert.rejects(data.execute(a, u.id, 'query', { query, mode: 'BLAZE' }), { code: 'BLAZE_NOT_READY' });
  await data.refresh(a, u.id); assert.deepEqual((await data.execute(a, u.id, 'query', { query, mode: 'BLAZE' })).rows, [{ total: 40 }]);
  await f.sources.retire(a, u.id, 2);
  await assert.rejects(data.execute(a, u.id, 'output', { mode: 'BLAZE' }), { code: 'SOURCE_RETIRED' });
  // Expiry and advancement must use the same injected clock; real worker time is unrelated.
  const exp = await f.sources.upload(a, upload(undefined, new Date(f.clock() + 60000).toISOString())); await data.refresh(a, exp.id); f.advance(61000);
  for (const mode of ['DIRECT_QUERY', 'BLAZE']) await assert.rejects(data.execute(a, exp.id, 'output', { mode }), { code: 'UPLOAD_EXPIRED' });
});
test('H3 asynchronous rotation, policy revision and owner removal prevent result publication', async t => {
  for (const change of ['rotate', 'policy', 'remove']) {
    const f = await sourceFixture(t), a = await f.login(); await f.sources.create(a, 'source', registration());
    let release, opened; const entered = new Promise(r => { opened = r; }), wait = new Promise(r => { release = r; });
    const data = new HostedData(f.sources, async (_read, _connection, _limits, sink) => { opened(); await wait; sink.start([{ name: 'amount', type: 'INTEGER' }]); sink.row([999]); }, f.budgets);
    const result = data.execute(a, 'source', 'output', { columns: ['amount'] }); await entered;
    if (change === 'rotate') await f.sources.rotate(a, 'source', { expectedVersion: 1, credentials: registration().credentials });
    else if (change === 'policy') await f.sources.bind(a, 'source', { expectedVersion: 1, policy: protectedPolicy });
    else await f.metadata.put(a, { kind: 'user', id: 'admin' }, { name: 'Removed capability', role: 'reader' }, 1);
    release(); await assert.rejects(result, { code: change === 'remove' ? 'AUTHORIZATION_REVISED' : 'METADATA_REVISED' });
  }
});
test('H3 protected prep, foreign imports, joins, append and unused branches fail before source I/O', async t => {
  const f = await sourceFixture(t), a = await f.login(); let io = 0;
  const data = new HostedData(f.sources, async () => { io++; }, f.budgets), prep = new HostedPrep(data);
  await f.sources.create(a, 'local', registration());
  await f.sources.create(a, 'protected', { ...registration(), policy: protectedPolicy });
  await f.sources.create(await f.login('two'), 'foreign', registration());
  for (const input of ['foreign', 'missing', 'protected']) {
    const code = input === 'protected' ? 'PREP_SECURITY_REJECTED' : 'RESOURCE_NOT_FOUND';
    await assert.rejects(prep.preview(a, 'draft', { pipeline: pipe(input) }), { code });
    await assert.rejects(prep.save(a, 'draft', { name: 'Draft', pipeline: pipe(input), expectedVersion: 0 }), { code });
    await assert.rejects(prep.import(a, { resource: { resourceType: 'dataset', dataSetId: 'imported', name: 'Imported', physicalTableMap: {}, importMode: 'DIRECT_QUERY', opensightPrep: pipe(input) }, expectedVersion: 0 }), { code });
    for (const step of [
      { id: 'join', kind: 'join', config: { source: input, joinType: 'inner', keys: [{ left: 'region', right: 'region' }], prefix: 'r_' } },
      { id: 'append', kind: 'append', config: { source: input } },
    ]) await assert.rejects(prep.preview(a, 'draft', { pipeline: { ...pipe('local'), steps: [step] }, through: null }), { code });
  }
  await assert.rejects(prep.preview(a, 'draft', { pipeline: pipe({ dataset: 'foreign' }) }), { code: 'RESOURCE_NOT_FOUND' });
  assert.equal(io, 0);
});
test('H3 durable prepared output graph, restart admission and cached protected-source refusal', async t => {
  const f = await sourceFixture(t); let a = await f.login(), data = new HostedData(f.sources, undefined, f.budgets), prep = new HostedPrep(data);
  const u = await f.sources.upload(a, upload());
  const pipeline = { version: 1, input: u.id, steps: [
    { id: 'east', kind: 'filter', config: { filters: [{ columnName: 'region', value: 'east' }] } },
    { id: 'total', kind: 'aggregate', config: { groupBy: [], measures: [{ name: 'sum', column: 'amount', aggregation: 'SUM' }] } },
    { id: 'branch', from: 'east', kind: 'select', config: { columns: ['region'] } },
  ], output: 'total' };
  await prep.save(a, 'prepared', { name: 'Prepared', pipeline, expectedVersion: 0 });
  await prep.execute(a, 'prepared', 'refresh');
  assert.deepEqual((await prep.execute(a, 'prepared', 'rows')).rows, [{ sum: 40 }]);
  await f.restart(); a = await f.login(); data = new HostedData(f.sources, undefined, f.budgets); prep = new HostedPrep(data);
  assert.deepEqual((await prep.get(a, 'prepared')).resource.opensightPrep, pipeline);
  await assert.rejects(prep.execute(a, 'prepared', 'rows'), { code: 'BLAZE_NOT_READY' });
  await assert.rejects(prep.get(await f.login('one', 'other'), 'prepared'), { code: 'RESOURCE_NOT_FOUND' });
  await prep.execute(a, 'prepared', 'refresh');
  await f.sources.bind(a, u.id, { expectedVersion: 1, policy: protectedPolicy });
  for (const action of ['rows', 'query', 'refresh']) await assert.rejects(prep.execute(a, 'prepared', action, action === 'query' ? query : {}), { code: 'PREP_SECURITY_REJECTED' });
});
test('H3 expired upload sources degrade the prep catalog listing without failing it', async t => {
  const f = await sourceFixture(t), a = await f.login(), data = new HostedData(f.sources, undefined, f.budgets), prep = new HostedPrep(data);
  const current = await f.sources.upload(a, upload());
  const expiring = await f.sources.upload(a, upload(undefined, new Date(f.clock() + 60000).toISOString()));
  await prep.save(a, 'current-dataset', { name: 'Current', pipeline: pipe(current.id), expectedVersion: 0 });
  await prep.save(a, 'expired-dataset', { name: 'Expired', pipeline: pipe(expiring.id), expectedVersion: 0 });
  f.advance(61000);
  // One expired source must not fail the entire authorized catalog.
  const listed = await prep.list(a);
  assert.deepEqual(listed.datasets.map(d => d.resource.dataSetId), ['current-dataset']);
  assert.deepEqual(listed.unavailable, [{ id: 'expired-dataset', errorCode: 'UPLOAD_EXPIRED' }]);
  // The composed sources listing degrades the same way.
  const sources = await data.discover(a);
  assert.ok(sources.some(s => s.id === expiring.id && s.available === false && s.errorCode === 'UPLOAD_EXPIRED'));
  assert.ok(sources.some(s => s.id === current.id && s.available === true));
  // Fail-closed reading is preserved: single-dataset and source reads still refuse.
  await assert.rejects(prep.get(a, 'expired-dataset'), { code: 'UPLOAD_EXPIRED' });
  await assert.rejects(prep.execute(a, 'expired-dataset', 'rows'), { code: 'UPLOAD_EXPIRED' });
  await assert.rejects(data.execute(a, expiring.id, 'output', {}), { code: 'UPLOAD_EXPIRED' });
  // A separate namespace sees neither workspace's definitions.
  const other = await prep.list(await f.login('two'));
  assert.deepEqual(other.datasets, []); assert.deepEqual(other.unavailable, []);
});
