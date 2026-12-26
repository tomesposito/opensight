import test from 'node:test';
import assert from 'node:assert/strict';
import { benchmarkInput, benchmarkRecord } from '../dist/benchmark-model.js';
import { BenchmarkStore } from '../dist/benchmark-store.js';
import { insertResource, resourceLinks } from '../dist/metadata-resources.js';
import { ensureMetricKind } from '../dist/metadata-schema.js';
import { sourceFixture } from './source-helpers.mjs';

const question = { question: 'sum amount by region', expectedRows: [{ region: 'East', amount: 4, tagged: true, note: null }], notes: 'Check total', orderSignificant: false };
const spec = { name: 'Daily', questions: [question, { question: 'count rows', expectedRows: [] }] };
const dataset = { datasetId: 'sales', datasetKind: 'dataset' };
test('#520 benchmark set validation preserves typed values, rejects unknown fields, malformed rows and unbounded inputs', () => {
  assert.deepEqual(benchmarkInput(spec), spec);
  for (const input of [{ name: ' ' }, { name: 'x'.repeat(257) }, { questions: [] }, { questions: Array(51).fill(question) },
    { tenantId: 'other' }, { ownerId: 'other' }, { datasetId: 'sales' }, { version: 1 }]) {
    assert.throws(() => benchmarkInput({ ...spec, ...input }), { status: 400 });
  }
  for (const change of [{ question: '' }, { question: 'x'.repeat(2001) }, { notes: 0 }, { orderSignificant: 'false' },
    { expectedRows: null }, { expectedRows: [{ x: 1 }, { y: 1 }] }, { expectedRows: [{}] }, { expectedRows: Array(10001).fill({ x: 1 }) },
    { dashboardId: 'secret' }, ...[[], {}, undefined, Infinity, NaN].map(x => ({ expectedRows: [{ x }] }))]) {
    assert.throws(() => benchmarkInput({ ...spec, questions: [{ ...question, ...change }] }), { status: 400 });
  }
  assert.throws(() => benchmarkRecord({ ...spec, datasetKind: 'source', datasetId: 'sales' }), { code: 'BENCHMARK_DATASET_INVALID' });
  assert.throws(() => resourceLinks({ kind: 'benchmark', id: 'set' }, { ...spec, ...dataset }), { code: 'METADATA_INVALID' });
  assert.deepEqual(resourceLinks({ kind: 'benchmark', id: 'set', ownerId: 'admin' }, { ...spec, ...dataset, datasetKind: 'prepared-dataset' }),
    [{ kind: 'user', id: 'admin' }, { kind: 'prepared-dataset', id: 'sales', ownerId: 'admin' }]);
});

test('#520 linked metadata store persists sets, isolates owner, tenant and dataset, and checks versions', async t => {
  const f = await sourceFixture(t);
  const one = await f.login(), two = await f.login('two'), other = await f.login('one', 'other');
  const store = (work, context = one, ref = dataset) => f.db.transaction(c => work(new BenchmarkStore(c, context, ref)));
  await f.db.transaction(async c => {
    await insertResource(c, one, { kind: 'dataset', id: 'sales' }, { definition: {}, sources: [] });
    await insertResource(c, one, { kind: 'dataset', id: 'orders' }, { definition: {}, sources: [] });
  });
  const created = await store(s => s.create(spec));
  assert.equal(created.version, 1);
  await f.restart();
  assert.deepEqual(await store(s => s.get(created.id)), created);
  for (const [ctx, ref] of [[two, dataset], [other, dataset], [one, { ...dataset, datasetId: 'orders' }], [one, { ...dataset, datasetKind: 'prepared-dataset' }]]) {
    assert.deepEqual((await store(s => s.list({ offset: 0, limit: 10 }), ctx, ref)).items, []);
    for (const operation of [s => s.get(created.id), s => s.update(created.id, 1, spec), s => s.remove(created.id, 1)]) {
      await assert.rejects(store(operation, ctx, ref), { code: 'RESOURCE_NOT_FOUND' });
    }
  }
  await assert.rejects(store(s => s.create(spec), one, { ...dataset, datasetId: 'missing' }), { code: 'METADATA_REFERENCE_INVALID' });
  const edited = await store(s => s.update(created.id, 1, { ...spec, name: 'Weekly' }));
  assert.equal(edited.version, 2);
  assert.equal((await store(s => s.list({ offset: 0, limit: 10 }))).items[0].name, 'Weekly');
  for (const op of [s => s.update(created.id, 1, spec), s => s.remove(created.id, 1)]) await assert.rejects(store(op), { code: 'BENCHMARK_VERSION_CONFLICT' });
  await store(s => s.remove(created.id, 2));
  await assert.rejects(store(s => s.get(created.id)), { code: 'RESOURCE_NOT_FOUND' });
});

test('#520 SQLite kind upgrade preserves earlier resources and links and supports benchmark writes', async t => {
  const f = await sourceFixture(t), context = await f.login();
  await f.db.transaction(async c => {
    await insertResource(c, context, { kind: 'dataset', id: 'sales' }, { definition: {}, sources: [] });
    await insertResource(c, context, { kind: 'group', id: 'team' }, { name: 'Team', userIds: ['admin'] });
    const oldLinks = await c.query('SELECT * FROM h1_links');
    const schema = String((await c.query("SELECT sql FROM sqlite_master WHERE name = 'h1_resources'"))[0].sql);
    await c.query('CREATE TEMP TABLE links AS SELECT * FROM h1_links');
    await c.query('DROP TABLE h1_links');
    await c.query(schema.replace('h1_resources', 'old_resources').replaceAll(",'benchmark','benchmark-run'", ''));
    await c.query('INSERT INTO old_resources SELECT * FROM h1_resources');
    await c.query('DROP TABLE h1_resources');
    await c.query('ALTER TABLE old_resources RENAME TO h1_resources');
    await c.query('CREATE TABLE h1_links AS SELECT * FROM links');
    await ensureMetricKind(c, 'sqlite');
    assert.deepEqual(await c.query('SELECT * FROM h1_links'), oldLinks);
    await new BenchmarkStore(c, context, dataset).create(spec);
  });
});
