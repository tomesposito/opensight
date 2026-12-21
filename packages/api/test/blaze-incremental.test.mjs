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
  for (const settings of [incremental, { ...incremental, keyColumns: ['id', 'modified'] },
    { ...incremental, keyColumns: ['id', 'modified'], watermarkColumn: 'id' }, blaze]) {
    store.configure('a', settings);
    assert.throws(() => store.read('a'), code('BLAZE_NOT_READY'));
    await store.refresh('a', load);
    store.configure('a', { ...structuredClone(settings), intervalMinutes: 10 });
    assert.equal(store.status('a').intervalMinutes, 10);
    assert.equal(store.read('a').table.rowCount, 1);
    assert.deepEqual(store.status('a').keyColumns, settings.keyColumns);
  }
});
