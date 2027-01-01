import test from 'node:test';
import assert from 'node:assert/strict';
import { benchmarkInput, benchmarkRecord, benchmarkRunRecord } from '../dist/benchmark-model.js';
import { BenchmarkStore } from '../dist/benchmark-store.js';
import { insertResource, resourceLinks } from '../dist/metadata-resources.js';
import { ensureMetricKind } from '../dist/metadata-schema.js';
import { sourceFixture } from './source-helpers.mjs';

const question = { question: 'sum amount by region', expectedRows: [{ region: 'East', amount: 4, tagged: true, note: null }], notes: 'Check total', orderSignificant: false };
const spec = { name: 'Daily', questions: [question, { question: 'count rows', expectedRows: [] }] };
const stamp = { authorization: 1, policy: 1, configuration: 1 };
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

test('#570 run records accept legacy outcomes or complete, strictly validated answer sources', () => {
  const verified = { kind: 'verified', verifiedAnswerId: 'total', version: 3 };
  const provider = { kind: 'provider' };
  const outcomes = [
    { question: 'Total', passed: true, provenance: verified },
    { question: 'Count', passed: false, expectedRows: [], actualRows: [{ count: 1 }], provenance: provider },
    { question: 'Unknown', passed: false, errorCode: 'O_UNSUPPORTED_QUESTION', provenance: provider },
  ];
  const run = { ...dataset, setId: 'daily', setVersion: 1, timestamp: '2026-01-01T00:00:00.000Z', authorization: 1, policy: 1,
    configuration: { mode: 'managed', provider: 'stub', model: 'synthetic', version: 1 }, passed: 1, total: 3, accuracy: 1 / 3, outcomes };
  const legacy = { ...run, outcomes: outcomes.map(({ provenance, ...rest }) => rest) };
  for (const record of [run, legacy]) assert.deepEqual(benchmarkRunRecord(JSON.parse(JSON.stringify(record))), record);
  const reject = items => assert.throws(() => benchmarkRunRecord({ ...run, outcomes: items }), { status: 400 });
  reject([legacy.outcomes[0], ...outcomes.slice(1)]);
  for (const [i, outcome] of outcomes.entries()) {
    reject(outcomes.with(i, { ...outcome, extra: true }));
    for (const provenance of [null, [], 'provider', {}, { kind: 'unknown' }, { kind: 'verified' },
      { kind: 'verified', version: 1 }, { kind: 'verified', verifiedAnswerId: 'total' },
      { ...verified, verifiedAnswerId: 'bad id' }, { ...verified, owner: 'user' },
      { ...provider, verifiedAnswerId: 'total' }, { ...provider, version: 1 }, { ...provider, prompt: 'unexpected' },
      ...[0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1].map(version => ({ ...verified, version }))]) {
      reject(outcomes.with(i, { ...outcome, provenance }));
    }
  }
});

test('#520 linked metadata store persists sets, isolates owner, tenant and dataset, and checks versions', async t => {
  const f = await sourceFixture(t);
  const one = await f.login(), two = await f.login('two'), other = await f.login('one', 'other');
  const store = (work, context = one, ref = dataset) => f.db.transaction(c => work(new BenchmarkStore(c, context, ref, stamp)));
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
    await new BenchmarkStore(c, context, dataset, stamp).create(spec);
  });
});

test('#520 history is newest first by set or dataset, survives edits, and retires evidence on access changes', async t => {
  const f = await sourceFixture(t), context = await f.login();
  const store = (work, revisions = stamp) => f.db.transaction(c => work(new BenchmarkStore(c, context, dataset, revisions)));
  await f.db.transaction(c => insertResource(c, context, { kind: 'dataset', id: 'sales' }, { definition: {}, sources: [] }));
  const a = await store(s => s.create(spec)), b = await store(s => s.create(spec));
  const result = { ...dataset, setId: a.id, setVersion: 1, timestamp: '2026-01-01T00:00:00.000Z',
    configuration: { mode: 'managed', provider: 'stub', model: 'synthetic', version: 1 }, passed: 1, total: 2, accuracy: 0.5,
    outcomes: [{ question: question.question, passed: true }, { question: 'count rows', passed: false, expectedRows: [], actualRows: [{ sensitive: 1 }] }] };
  const old = await store(s => s.saveRun(result));
  await store(s => s.update(a.id, 1, spec));
  await assert.rejects(store(s => s.saveRun(result)), { code: 'BENCHMARK_VERSION_CONFLICT' });
  const recent = await store(s => s.saveRun({ ...result, timestamp: '2026-01-03T00:00:00.000Z', setVersion: 2 }));
  const middle = await store(s => s.saveRun({ ...result, timestamp: '2026-01-02T00:00:00.000Z', setId: b.id }));
  await f.restart();
  const history = (id, offset = 0, limit = 10, revisions) => store(s => s.history(id, { offset, limit }), revisions);
  assert.deepEqual((await history()).items, [recent, middle, old]);
  assert.deepEqual((await history(a.id)).items, [recent, old]);
  const first = await history(undefined, 0, 1);
  assert.deepEqual(first.items, [recent]);
  assert.deepEqual((await history(undefined, JSON.parse(Buffer.from(first.nextCursor, 'base64')).offset)).items, [middle, old]);
  assert.deepEqual((await history(b.id, 0, 1, { ...stamp, configuration: 2 })).items, [middle]);
  for (const change of [{ policy: 2 }, { authorization: 2 }]) {
    const [entry] = (await history(b.id, 0, 1, { ...stamp, ...change })).items;
    assert.equal(entry.errorCode, 'BENCHMARK_ACCESS_CHANGED');
    assert.equal(entry.accuracy, 0.5);
    assert.ok(!JSON.stringify(entry).includes('sensitive'));
  }
  for (const change of [{ total: 1 }, { passed: 2 }, { accuracy: 1 }, { configuration: { ...result.configuration, key: 'unexpected' } }]) {
    await assert.rejects(store(s => s.saveRun({ ...result, setVersion: 2, ...change })), { status: 400 });
  }
  await store(s => s.remove(a.id, 2));
  assert.deepEqual((await history()).items, [middle]);
  await assert.rejects(history(a.id), { code: 'RESOURCE_NOT_FOUND' });
});
