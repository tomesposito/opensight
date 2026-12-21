import test from 'node:test';
import assert from 'node:assert/strict';
import { BlazeError, BlazeStore, directSettings, executionSettings } from '../dist/blaze.js';

const blaze = { mode: 'BLAZE', intervalMinutes: null };
const incremental = { ...blaze, refreshMode: 'INCREMENTAL', watermarkColumn: 'modified', keyColumns: ['id'] };
const code = expected => error => error instanceof BlazeError && error.code === expected;

test('Blaze accepts legacy and explicit full settings and validates incremental columns', () => {
  const stored = { mode: 'STORED', intervalMinutes: null };
  assert.deepEqual(directSettings, { mode: 'DIRECT_QUERY', intervalMinutes: null });
  for (const value of [directSettings, stored, blaze, { ...blaze, refreshMode: 'FULL' }, incremental,
    { ...incremental, keyColumns: ['region', 'id'], intervalMinutes: 5 }]) {
    assert.deepEqual(executionSettings(value), value);
  }
  for (const value of [
    ...[directSettings, stored, blaze, { ...blaze, refreshMode: 'FULL' }].flatMap(settings => [
      { ...settings, watermarkColumn: 'modified' }, { ...settings, keyColumns: ['id'] },
    ]),
    ...[directSettings, stored].flatMap(settings => [{ ...settings, refreshMode: 'FULL' }, { ...incremental, ...settings }]),
    { mode: 'BLAZE' }, { mode: 'DIRECT_QUERY' }, { mode: 'STORED' }, { ...incremental, intervalMinutes: undefined },
    { ...blaze, refreshMode: 'OTHER' }, { ...blaze, refreshMode: null }, { ...blaze, refreshMode: 'INCREMENTAL' },
    { ...blaze, refreshMode: 'INCREMENTAL', watermarkColumn: 'modified' },
    { ...blaze, refreshMode: 'INCREMENTAL', keyColumns: ['id'] },
    ...[null, 1, '', '  '].map(watermarkColumn => ({ ...incremental, watermarkColumn })),
    ...[null, 'id', [], [''], ['id', ' '], [1], ['id', null], ['id', 'id']].map(keyColumns => ({ ...incremental, keyColumns })),
  ]) assert.throws(() => executionSettings(value), code('BLAZE_CONFIG_INVALID'), JSON.stringify(value));
});

test('changing the incremental definition resets the snapshot, scheduling alone preserves it', async () => {
  const store = new BlazeStore();
  const load = async table => {
    table.start([{ name: 'id', type: 'INTEGER' }, { name: 'modified', type: 'INTEGER' }]);
    table.row([1, 2]);
  };
  store.configure('a', blaze);
  await store.refresh('a', load);
  store.configure('a', { ...blaze, refreshMode: 'FULL' });
  assert.equal(store.status('a').state, 'ready');
  assert.equal(store.status('a').watermark, null);
  assert.equal(store.status('a').lastChange, null);
  for (const settings of [incremental, { ...incremental, keyColumns: ['id', 'modified'] },
    { ...incremental, keyColumns: ['id', 'modified'], watermarkColumn: 'id' }, blaze]) {
    store.configure('a', settings);
    assert.throws(() => store.read('a'), code('BLAZE_NOT_READY'));
    assert.equal(store.status('a').watermark, null);
    assert.equal(store.status('a').lastChange, null);
    await store.refresh('a', load);
    store.configure('a', { ...structuredClone(settings), intervalMinutes: 10 });
    assert.equal(store.status('a').intervalMinutes, 10);
    assert.equal(store.read('a').table.rowCount, 1);
    assert.deepEqual(store.status('a').keyColumns, settings.keyColumns);
  }
});

const columns = [{ name: 'id', type: 'INTEGER' }, { name: 'modified', type: 'INTEGER' }, { name: 'name', type: 'STRING' }];
const load = (rows, schema = columns, inputs = []) => async table => {
  table.start(schema);
  for (const row of rows) table.row(row);
  table.setCachedInputs(inputs);
};
function configured(limits, settings = incremental) {
  const store = new BlazeStore(limits);
  store.configure('a', settings);
  return store;
}

test('incremental refresh reports inserts, advances the maximum and captures older and equal-watermark edits', async () => {
  const store = configured();
  const first = await store.refresh('a', load([[1, 8, 'A'], [2, 4, 'B'], [3, 6, 'C'], [4, 7, 'D']]));
  assert.equal(first.watermark, 8);
  assert.deepEqual(first.lastChange, { inserted: 4, updated: 0, unchanged: 0, watermarkBefore: null, watermarkAfter: 8 });
  const next = await store.refresh('a', load([[5, 10, 'E'], [2, 3, 'B2'], [3, 6, 'C'], [1, 8, 'A2'], [6, 9, 'F']]));
  assert.equal(next.watermark, 10);
  assert.deepEqual(next.lastChange, { inserted: 2, updated: 2, unchanged: 2, watermarkBefore: 8, watermarkAfter: 10 });
  assert.equal(next.rowCount, 6);
  assert.deepEqual(store.read('a').table.rows(), [
    { id: 1, modified: 8, name: 'A2' }, { id: 2, modified: 3, name: 'B2' }, { id: 3, modified: 6, name: 'C' },
    { id: 4, modified: 7, name: 'D' }, { id: 5, modified: 10, name: 'E' }, { id: 6, modified: 9, name: 'F' },
  ]);
  const older = await store.refresh('a', load([[5, 2, 'E'], [7, 1, null]]));
  assert.equal(older.watermark, 10);
  assert.deepEqual(older.lastChange, { inserted: 1, updated: 1, unchanged: 5, watermarkBefore: 10, watermarkAfter: 10 });
  assert.deepEqual(store.read('a').table.rows()[4], { id: 5, modified: 2, name: 'E' });
  older.lastChange.updated = 100;
  older.keyColumns[0] = 'other';
  assert.equal(store.status('a').lastChange.updated, 1);
  assert.deepEqual(store.status('a').keyColumns, ['id']);
});

test('empty outputs, composite string keys and ISO watermarks retain absent rows and input provenance', async () => {
  const store = configured(undefined, { ...incremental, keyColumns: ['id', 'name'] });
  const schema = [{ name: 'id', type: 'STRING' }, { name: 'modified', type: 'DATETIME' }, columns[2]];
  const early = '2026-01-01T00:00:00Z', late = '2026-03-01T00:00:00Z';
  const a = { datasetId: 'base', refreshedAt: early }, b = { ...a, refreshedAt: late };
  const empty = await store.refresh('a', load([], schema));
  assert.deepEqual(empty.lastChange, { inserted: 0, updated: 0, unchanged: 0, watermarkBefore: null, watermarkAfter: null });
  const filled = await store.refresh('a', load([['a,b', early, 'c'], ['a', early, 'b,c']], schema, [a]));
  assert.equal(filled.watermark, early);
  const updated = await store.refresh('a', load([['a', late, 'b,c']], schema, [b]));
  assert.deepEqual(updated.lastChange, { inserted: 0, updated: 1, unchanged: 1, watermarkBefore: early, watermarkAfter: late });
  assert.deepEqual(store.read('a').table.cachedInputs, [a, b]);
  const kept = await store.refresh('a', load([], schema, [b]));
  assert.deepEqual(kept.lastChange, { inserted: 0, updated: 0, unchanged: 2, watermarkBefore: late, watermarkAfter: late });
  assert.deepEqual(store.read('a').table.cachedInputs, [a, b]);
  assert.deepEqual(store.read('a').table.rows(), [{ id: 'a,b', modified: early, name: 'c' }, { id: 'a', modified: late, name: 'b,c' }]);
});

async function failsClosed(store, candidate, expected) {
  const before = store.status('a');
  await assert.rejects(store.refresh('a', candidate), code(expected));
  assert.throws(() => store.read('a'), code(expected));
  const after = store.status('a');
  assert.equal(after.state, 'error');
  assert.equal(after.error.code, expected);
  assert.equal(after.bytes, 0);
  assert.equal(after.rowCount, null);
  assert.equal(after.lastRefreshedAt, before.lastRefreshedAt);
  assert.equal(after.watermark, before.watermark);
  assert.deepEqual(after.lastChange, before.lastChange);
}

test('row and byte bounds apply to the merged snapshot even when each input fits', async () => {
  const limits = { maxRows: 2, datasetBytes: 2000, maxBytes: 4000, cellChars: 20 };
  for (const options of [{ maxRows: 1 }, { datasetBytes: 850 }]) {
    const store = configured({ ...limits, ...options });
    await store.refresh('a', load([[1, 3, 'A']]));
    await failsClosed(store, load([[2, 9, 'B']]), 'BLAZE_DATASET_TOO_LARGE');
  }
  const store = configured(limits);
  await store.refresh('a', load([[1, 3, 'A']]));
  await failsClosed(store, load([[1, 9, 'X'.repeat(21)]]), 'BLAZE_DATASET_TOO_LARGE');
});

test('invalid watermarks, keys and schema changes publish neither rows nor change reports', async () => {
  for (const candidate of [
    load([[1, null, 'A']]), load([[1, true, 'A']]), load([[1, NaN, 'A']]),
    load([[1, 9, 'A'], [2, '10', 'B']]), load([[1, '9', 'A']]),
    load([[null, 9, 'A']]), load([[1, 9, 'A'], [1, 10, 'B']]),
    load([], [columns[1], columns[0], columns[2]]),
    load([], [columns[0], columns[1], { ...columns[2], type: 'INTEGER' }]),
    load([], [columns[0], columns[1], { ...columns[2], name: 'other' }]),
    load([], columns.slice(0, 2)),
  ]) {
    const store = configured();
    await store.refresh('a', load([[1, 5, 'A']]));
    await failsClosed(store, candidate, 'BLAZE_PIPELINE_INVALID');
  }
});

test('first incremental intake validates required columns even when empty and rejects invalid rows', async () => {
  for (const candidate of [
    load([], [columns[0]]), load([], [columns[1]]), load([[1, null, 'A']]),
    load([[1, 1, 'A'], [2, '2', 'B']]), load([[1, 5, 'A'], [1, 5, 'A']]),
  ]) await failsClosed(configured(), candidate, 'BLAZE_PIPELINE_INVALID');
  const composite = configured(undefined, { ...incremental, keyColumns: ['id', 'name'] });
  await failsClosed(composite, load([[1, 5, null]]), 'BLAZE_PIPELINE_INVALID');
});

test('incremental load failure preserves history and recovery cannot move the watermark backwards', async () => {
  const store = configured();
  await store.refresh('a', load([[1, 5, 'A']]));
  await failsClosed(store, async () => { throw new Error('private'); }, 'BLAZE_REFRESH_FAILED');
  const recovered = await store.refresh('a', load([[2, 3, 'B']]));
  assert.equal(recovered.state, 'ready');
  assert.deepEqual(recovered.lastChange, { inserted: 1, updated: 0, unchanged: 0, watermarkBefore: 5, watermarkAfter: 5 });
});

test('incremental refresh hides the old snapshot, serializes intake and respects generation changes', async () => {
  for (const change of [store => store.invalidate('a'), store => store.configure('a', { ...incremental, keyColumns: ['name'] })]) {
    const store = configured();
    const first = await store.refresh('a', load([[1, 1, 'A']]));
    const gate = Promise.withResolvers();
    const pending = store.refresh('a', async table => { await gate.promise; await load([[1, 2, 'B']])(table); });
    assert.throws(() => store.read('a'), code('BLAZE_REFRESH_IN_PROGRESS'));
    await assert.rejects(store.refresh('a', load([])), code('BLAZE_BUSY'));
    assert.deepEqual(store.status('a').lastChange, first.lastChange);
    change(store);
    const changed = store.status('a');
    gate.resolve();
    await assert.rejects(pending, code('BLAZE_INVALIDATED'));
    assert.deepEqual(store.status('a'), changed);
    assert.throws(() => store.read('a'), BlazeError);
  }
});

test('explicit full refresh replaces all rows without incremental validation or change tracking', async () => {
  const store = configured(undefined, { ...blaze, refreshMode: 'FULL' });
  await store.refresh('a', load([[1, 5, 'A']]));
  const full = await store.refresh('a', load([[null, null, 'B'], [null, null, 'B']]));
  assert.equal(full.watermark, null);
  assert.equal(full.lastChange, null);
  assert.deepEqual(store.read('a').table.rows(), Array(2).fill({ id: null, modified: null, name: 'B' }));
});
