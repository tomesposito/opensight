import test from 'node:test';
import assert from 'node:assert/strict';
import { QueryWatch } from '../dist/query-watch.js';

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
