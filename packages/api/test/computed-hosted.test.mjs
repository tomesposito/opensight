import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sourceFixture, upload } from './source-helpers.mjs';
import { HostedData } from '../dist/hosted-data.js';
import { HostedDataRoutes } from '../dist/hosted-data-routes.js';
import { HostedPrep } from '../dist/hosted-prep.js';
import { V1Routes } from '../dist/v1-routes.js';
import { HostedUsage, initializeUsage, resourceBytes } from '../dist/hosted-usage.js';
import { StoredTableFiles, storedCapacity } from '../dist/stored-tables.js';
import { BlazeTable } from '../dist/blaze.js';
const settings = { mode: 'STORED', intervalMinutes: null };
async function fixture(t) {
  const f = await sourceFixture(t);
  const setup = () => {
    const data = new HostedData(f.sources, undefined, f.budgets); data.storedFiles = new StoredTableFiles(join(dirname(f.path), 'tables'), f.metadata.retainedGenerations);
    const prep = new HostedPrep(data); return { data, prep };
  };
  const source = await f.sources.upload(await f.login(), upload()), { data, prep } = setup();
  await prep.save(await f.login(), 'computed', { name: 'Computed', pipeline: { version: 1, input: source.id, steps: [] }, expectedVersion: 0 });
  await prep.configure(await f.login(), 'computed', { ...settings, expectedVersion: 1 });
  return { ...f, source, data, prep, setup, f };
}
const storedKey = (context, id) => ({ kind: 'prepared-dataset', id, ownerId: context.userId });
async function nestedFixture(t) {
  const f = await fixture(t), c = await f.login();
  await f.prep.execute(c, 'computed', 'publish');
  await f.prep.save(c, 'nested', { name: 'Nested', pipeline: { version: 1, input: { dataset: 'computed' }, steps: [] }, expectedVersion: 0 });
  await f.prep.configure(c, 'nested', { ...settings, expectedVersion: 1 });
  return { ...f, c };
}
// Complete a competing refresh without acquiring this request's compute slot:
// write a real immutable artifact, atomically swap its pointer, retire G1.
async function replaceChild(f) {
  const { c, data, metadata } = f, previous = await metadata.get(c, storedKey(c, 'computed'));
  const table = new BlazeTable(data.limits(c)); table.start(previous.body.materialization.columns); table.row(['new', 99, 'generation-two']);
  const key = JSON.stringify([c.tenantId, c.namespaceId, c.userId, 'prep', 'computed']);
  const value = await data.storedFiles.write(key, table, previous.body.materialization.stamp, data.limits(c).datasetBytes + 1024 * 1024);
  await metadata.materialization(c, 'computed', previous.version, { value, reserve: 0 });
  await data.storedFiles.remove(key, previous.body.materialization);
  return value;
}
test('load captures the generation selected under the stored-child read lease (#306)', async t => {
  const f = await nestedFixture(t), { c, prep, data } = f;
  const first = (await f.metadata.get(c, storedKey(c, 'computed'))).body.materialization;
  const read = data.storedFiles.read.bind(data.storedFiles);
  let replacement, consumed;
  data.storedFiles.read = async (key, value, limits) => {
    if (!replacement && JSON.parse(key).at(-1) === 'computed') replacement = await replaceChild(f);
    return read(key, value, limits);
  };
  const load = prep.load.bind(prep);
  prep.load = async (...args) => { consumed = await load(...args); return consumed; };
  const preview = await prep.preview(c, 'nested', {});
  assert.ok(replacement); assert.notEqual(replacement.generation, first.generation);
  assert.deepEqual([...consumed], [['computed', first.generation]]);
  assert.deepEqual(preview.rows.map(row => row.amount), [10, 20, 30]);
  assert.deepEqual((await prep.execute(c, 'computed', 'rows')).rows.map(row => row.amount), [99]);
});
test('stored parents stamp only generations actually read and detect subsequent refreshes (#306)', async t => {
  const f = await nestedFixture(t), { c, prep } = f;
  await prep.execute(c, 'nested', 'publish');
  const child = (await f.metadata.get(c, storedKey(c, 'computed'))).body.materialization;
  const parent = (await f.metadata.get(c, storedKey(c, 'nested'))).body.materialization;
  assert.deepEqual(JSON.parse(parent.stamp)[2], [['computed', 2, child.generation]]);
  assert.equal((await prep.get(c, 'nested')).execution.state, 'current');
  await prep.save(c, 'outer', { name: 'Outer', pipeline: { version: 1, input: { dataset: 'nested' }, steps: [] }, expectedVersion: 0 });
  await prep.configure(c, 'outer', { ...settings, expectedVersion: 1 });
  const read = f.data.storedFiles.read.bind(f.data.storedFiles), reads = [];
  f.data.storedFiles.read = async (...args) => { reads.push(JSON.parse(args[0]).at(-1)); return read(...args); };
  await prep.execute(c, 'outer', 'publish');
  assert.deepEqual(reads, ['nested']);
  const outer = (await f.metadata.get(c, storedKey(c, 'outer'))).body.materialization;
  assert.deepEqual(JSON.parse(outer.stamp)[2], [['nested', 2, parent.generation], ['computed', 2, null]]);
  assert.equal((await prep.get(c, 'outer')).execution.state, 'current');
  const replacement = await replaceChild(f);
  assert.notEqual(replacement.generation, child.generation);
  assert.equal((await prep.get(c, 'nested')).execution.state, 'stale');
  assert.deepEqual((await prep.execute(c, 'nested', 'rows')).rows.map(row => row.amount), [10, 20, 30]);
});
for (const action of ['publish', 'refresh']) for (const point of ['read', 'load', 'publication']) {
  test(`parent ${action} rejects a child refresh at ${point} and cleans up (#306)`, async t => {
    const f = await nestedFixture(t), { c, prep, data, metadata } = f;
    if (action === 'refresh') await prep.execute(c, 'nested', 'publish');
    const before = (await metadata.get(c, storedKey(c, 'nested'))).body.materialization;
    const first = (await metadata.get(c, storedKey(c, 'computed'))).body.materialization;
    let replacement, candidate, rows;
    const read = data.storedFiles.read.bind(data.storedFiles);
    data.storedFiles.read = async (key, value, limits) => {
      if (point === 'read' && !replacement && JSON.parse(key).at(-1) === 'computed') replacement = await replaceChild(f);
      return read(key, value, limits);
    };
    const load = prep.load.bind(prep);
    prep.load = async (...args) => {
      const consumed = await load(...args);
      if (args[1] === 'nested') {
        rows = args[3].rows();
        if (point === 'load' && !replacement) replacement = await replaceChild(f);
      }
      return consumed;
    };
    const materialization = metadata.materialization.bind(metadata);
    metadata.materialization = async (context, id, version, update, expected) => {
      if (id === 'nested' && update.value?.state === 'current') {
        candidate = update.value;
        if (point === 'publication' && !replacement) replacement = await replaceChild(f);
      }
      return materialization(context, id, version, update, expected);
    };
    await assert.rejects(prep.execute(c, 'nested', action), { code: 'STORED_GENERATION_CHANGED' });
    assert.ok(replacement); assert.notEqual(replacement.generation, first.generation);
    assert.deepEqual(rows.map(row => row.amount), [10, 20, 30]);
    assert.deepEqual(JSON.parse(candidate.stamp)[2], [['computed', 2, first.generation]]);
    const after = (await metadata.get(c, storedKey(c, 'nested'))).body;
    assert.equal(Number(after.storedReservationBytes), 0);
    if (before) {
      assert.equal(after.materialization.generation, before.generation);
      assert.equal(after.materialization.state, 'refresh-failed');
      assert.equal(after.materialization.error.code, 'STORED_GENERATION_CHANGED');
      assert.ok(after.materialization.failedAt);
      assert.deepEqual((await prep.execute(c, 'nested', 'rows')).rows.map(row => row.amount), [10, 20, 30]);
    } else assert.equal(after.materialization, undefined);
    const key = JSON.stringify([c.tenantId, c.namespaceId, c.userId, 'prep', 'nested']);
    await assert.rejects(read(key, candidate, data.limits(c)), { code: 'STORED_ARTIFACT_INVALID' });
    // Retry consumes G2 and can publish; neither the reservation nor the
    // per-dataset refresh exclusion leaked out of the rejected attempt.
    assert.equal((await prep.execute(c, 'nested', action)).state, 'current');
    const retried = (await metadata.get(c, storedKey(c, 'nested'))).body.materialization;
    assert.deepEqual(JSON.parse(retried.stamp)[2], [['computed', 2, replacement.generation]]);
    assert.deepEqual((await prep.execute(c, 'nested', 'rows')).rows.map(row => row.amount), [99]);
    assert.equal((await prep.get(c, 'nested')).execution.state, 'current');
  });
}
test('materialization checks dependency definitions and generations in its publication transaction (#306)', async t => {
  const f = await nestedFixture(t), { c, prep, metadata } = f;
  await prep.execute(c, 'nested', 'publish');
  const parent = await metadata.get(c, storedKey(c, 'nested')), child = await metadata.get(c, storedKey(c, 'computed'));
  const dependency = { id: 'computed', version: child.version, generation: child.body.materialization.generation };
  for (const [change, code] of [
    [{ generation: '00000000-0000-4000-8000-000000000000' }, 'STORED_GENERATION_CHANGED'],
    [{ version: child.version + 1 }, 'STORED_DEFINITION_CHANGED'],
    [{ id: 'missing' }, 'STORED_DEFINITION_CHANGED'],
  ]) {
    await assert.rejects(metadata.materialization(c, 'nested', parent.version, {
      value: parent.body.materialization, reserve: 123, expectedDependencies: [{ ...dependency, ...change }],
    }), { code });
    assert.deepEqual((await metadata.get(c, storedKey(c, 'nested'))).body, parent.body);
  }
  await metadata.materialization(c, 'nested', parent.version, { value: parent.body.materialization, expectedDependencies: [dependency] });
});
for (const kind of ['direct-recipe', 'append', 'join']) {
  test(`stored generations are captured through ${kind} references (#306)`, async t => {
    const f = await nestedFixture(t), { c, prep, metadata } = f;
    let pipeline;
    if (kind === 'direct-recipe') {
      await prep.save(c, 'bridge', { name: 'Bridge', pipeline: { version: 1, input: { dataset: 'computed' }, steps: [] }, expectedVersion: 0 });
      assert.equal((await prep.get(c, 'bridge')).execution.mode, 'DIRECT_QUERY');
      pipeline = { version: 1, input: { dataset: 'bridge' }, steps: [] };
    } else {
      const config = kind === 'append' ? { source: f.source.id }
        : { source: { dataset: 'computed' }, joinType: 'inner', keys: [{ left: 'region', right: 'region' }], prefix: 'r_' };
      pipeline = { version: 1, input: kind === 'append' ? { dataset: 'computed' } : f.source.id, steps: [{ id: 'step', kind, config }] };
    }
    await prep.save(c, 'nested', { name: 'Nested', pipeline, expectedVersion: 2 });
    await prep.execute(c, 'nested', 'publish');
    const child = (await metadata.get(c, storedKey(c, 'computed'))).body.materialization;
    const parent = (await metadata.get(c, storedKey(c, 'nested'))).body.materialization;
    const dependencies = JSON.parse(parent.stamp)[2];
    assert.deepEqual(dependencies.filter(([, , generation]) => generation !== null), [['computed', 2, child.generation]]);
    assert.equal(parent.rowCount, kind === 'append' ? 6 : kind === 'join' ? 5 : 3);
    assert.equal((await prep.get(c, 'nested')).execution.state, 'current');
    await replaceChild(f);
    assert.equal((await prep.get(c, 'nested')).execution.state, 'stale');
  });
}
test('publication fails closed if execution omits a stored dependency generation (#306)', async t => {
  const f = await nestedFixture(t), { c, prep, metadata } = f;
  const load = prep.load.bind(prep);
  prep.load = async (...args) => { await load(...args); return new Map(); };
  await assert.rejects(prep.execute(c, 'nested', 'publish'), { code: 'STORED_GENERATION_CHANGED' });
  const parent = (await metadata.get(c, storedKey(c, 'nested'))).body;
  assert.equal(parent.materialization, undefined);
  assert.equal(Number(parent.storedReservationBytes), 0);
});
test('hosted publish is durable, refresh errors retain rows, and source revisions label stale', async t => {
  const f = await fixture(t), { prep } = f;
  const first = await prep.execute(await f.login(), 'computed', 'publish');
  assert.equal(first.state, 'current'); assert.equal(first.rowCount, 3);
  const old = (await prep.execute(await f.login(), 'computed', 'rows')).rows;
  const load = prep.load.bind(prep); prep.load = async () => { throw Object.assign(new Error('Named source failure'), { code: 'PREP_SOURCE_NOT_FOUND' }); };
  await assert.rejects(prep.execute(await f.login(), 'computed', 'refresh'), { code: 'PREP_SOURCE_NOT_FOUND' });
  const failed = (await prep.get(await f.login(), 'computed')).execution;
  assert.equal(failed.state, 'refresh-failed'); assert.equal(failed.error.message, 'Named source failure'); assert.ok(failed.failedAt);
  assert.deepEqual((await prep.execute(await f.login(), 'computed', 'rows')).rows, old); prep.load = load;
  await prep.execute(await f.login(), 'computed', 'refresh');
  const c = await f.login(), source = await f.metadata.get(c, { kind: 'source', id: f.source.id, ownerId: c.userId });
  await f.metadata.put(c, { kind: 'source', id: f.source.id, ownerId: c.userId }, source.body, source.version);
  assert.equal((await prep.get(await f.login(), 'computed')).execution.state, 'stale');
  await f.f.restart();
  const restarted = f.setup();
  assert.deepEqual((await restarted.prep.execute(await f.f.login(), 'computed', 'rows')).rows, old);
});
test('a recipe save keeps the generation a concurrent refresh published (#356)', async t => {
  const { prep, metadata, data, login } = await fixture(t), c = await login();
  const id = 'computed', key = storedKey(c, id);
  await prep.execute(c, id, 'publish');
  const previous = await metadata.get(c, key);
  const batch = metadata.batch.bind(metadata);
  let refreshed;
  t.mock.method(metadata, 'batch', async (...args) => {
    // The save has read the old generation. Retire it before the definition write.
    await prep.execute(c, id, 'refresh');
    refreshed = (await metadata.get(c, key)).body.materialization;
    assert.notEqual(refreshed.generation, previous.body.materialization.generation);
    const fileKey = JSON.stringify([c.tenantId, c.namespaceId, c.userId, 'prep', id]);
    await assert.rejects(data.storedFiles.read(fileKey, previous.body.materialization, data.limits(c)), { code: 'STORED_ARTIFACT_INVALID' });
    return batch(...args);
  }, { times: 1 });

  await prep.save(c, id, { name: 'Edited', pipeline: previous.body.resource.opensightPrep, expectedVersion: previous.version });
  const saved = await metadata.get(c, key);
  assert.equal(saved.version, previous.version + 1);
  assert.equal(saved.body.resource.name, 'Edited');
  assert.deepEqual(saved.body.materialization, refreshed);
  assert.deepEqual((await prep.execute(c, id, 'rows')).rows.map(row => row.amount), [10, 20, 30]);
});
test('an imported recipe edit retains a storage reservation made after its read (#356)', async t => {
  const { prep, metadata, login } = await fixture(t), c = await login();
  const id = 'computed', key = storedKey(c, id), previous = await metadata.get(c, key);
  const batch = metadata.batch.bind(metadata);
  t.mock.method(metadata, 'batch', async (...args) => {
    await metadata.materialization(c, id, previous.version, { reserve: 4096 });
    return batch(...args);
  }, { times: 1 });

  await prep.import(c, { resource: { ...previous.body.resource, name: 'Imported' }, expectedVersion: previous.version });
  const saved = await metadata.get(c, key);
  assert.equal(saved.body.resource.name, 'Imported');
  assert.equal(saved.body.storedReservationBytes, 4096);
  assert.equal(saved.body.materialization, undefined);
});
test('materialization value writes are generation compare-and-swap (#305)', async t => {
  const f = await fixture(t); await f.prep.execute(await f.login(), 'computed', 'publish');
  const c = await f.login(), key = { kind: 'prepared-dataset', id: 'computed', ownerId: c.userId };
  const resource = await f.metadata.get(c, key), current = resource.body.materialization;
  const stale = { ...current, state: 'stale' };
  await assert.rejects(f.metadata.materialization(c, 'computed', resource.version, { value: stale, expectedGeneration: '00000000-0000-4000-8000-000000000000' }), { code: 'STORED_GENERATION_CHANGED' });
  const after = await f.metadata.get(c, key);
  assert.equal(after.body.materialization.generation, current.generation); assert.equal(after.body.materialization.state, 'current');
  await f.metadata.materialization(c, 'computed', resource.version, { value: stale, expectedGeneration: current.generation });
  const marked = await f.metadata.get(c, key);
  assert.equal(marked.body.materialization.state, 'stale'); assert.equal(marked.body.materialization.generation, current.generation);
});
test('a delayed stale marking cannot restore a generation a refresh replaced (#305)', async t => {
  const f = await fixture(t), { prep } = f;
  await prep.execute(await f.login(), 'computed', 'publish');
  const rows = (await prep.execute(await f.login(), 'computed', 'rows')).rows;
  const c = await f.login(), key = { kind: 'prepared-dataset', id: 'computed', ownerId: c.userId };
  const firstGeneration = (await f.metadata.get(c, key)).body.materialization.generation;
  // Mutate the source so the published generation's stamp no longer matches:
  // the next status request will try to mark that generation stale.
  const source = await f.metadata.get(c, { kind: 'source', id: f.source.id, ownerId: c.userId });
  await f.metadata.put(c, { kind: 'source', id: f.source.id, ownerId: c.userId }, source.body, source.version);
  // Interleave: while the status request is paused before persisting its stale
  // marking, a refresh publishes a new generation and removes the old file.
  const metadata = f.metadata, original = metadata.materialization.bind(metadata);
  let interleaved = false, refreshedGeneration;
  metadata.materialization = async (context, id, version, update, expected) => {
    if (!interleaved && update.value?.state === 'stale' && update.expectedGeneration) {
      interleaved = true;
      await prep.execute(await f.login(), 'computed', 'refresh');
      refreshedGeneration = (await f.metadata.get(await f.login(), key)).body.materialization.generation;
    }
    return original(context, id, version, update, expected);
  };
  const status = await prep.get(await f.login(), 'computed');
  metadata.materialization = original;
  assert.equal(interleaved, true); assert.ok(refreshedGeneration); assert.notEqual(refreshedGeneration, firstGeneration);
  assert.equal(status.execution.state, 'current');
  const pointer = (await f.metadata.get(c, key)).body.materialization;
  assert.equal(pointer.generation, refreshedGeneration); assert.equal(pointer.state, 'current');
  assert.deepEqual((await prep.execute(await f.login(), 'computed', 'rows')).rows, rows);
});
test('a failed refresh against a superseded generation still releases its reservation (#305)', async t => {
  const f = await fixture(t), { prep } = f;
  await prep.execute(await f.login(), 'computed', 'publish');
  const c = await f.login(), key = { kind: 'prepared-dataset', id: 'computed', ownerId: c.userId };
  const snapshot = await prep.stored(c, 'computed'); // generation G1, captured before the next refresh
  await prep.execute(await f.login(), 'computed', 'refresh'); // publishes G2
  const current = (await f.metadata.get(c, key)).body;
  assert.notEqual(current.materialization.generation, snapshot.materialization.generation);
  assert.equal(Number(current.storedReservationBytes ?? 0), 0);
  // A refresh that started from the G1 snapshot now fails: its failure record
  // must not overwrite G2, and its capacity reservation must not leak.
  const load = prep.load.bind(prep), stored = prep.stored.bind(prep);
  prep.load = async () => { throw Object.assign(new Error('Named source failure'), { code: 'PREP_SOURCE_NOT_FOUND' }); };
  prep.stored = async () => snapshot;
  await assert.rejects(prep.execute(await f.login(), 'computed', 'refresh'), { code: 'PREP_SOURCE_NOT_FOUND' });
  prep.load = load; prep.stored = stored;
  const after = (await f.metadata.get(c, key)).body;
  assert.equal(after.materialization.generation, current.materialization.generation);
  assert.equal(after.materialization.state, 'current');
  assert.equal(Number(after.storedReservationBytes ?? 0), 0);
});
test('hosted stored datasets feed other computed pipelines; foreign owners cannot read or refresh', async t => {
  const f = await fixture(t); await f.prep.execute(await f.login(), 'computed', 'publish');
  await f.prep.save(await f.login(), 'nested', { name: 'Nested', pipeline: { version: 1, input: { dataset: 'computed' }, steps: [] }, expectedVersion: 0 });
  await f.prep.configure(await f.login(), 'nested', { ...settings, expectedVersion: 1 });
  f.sources.payload = async () => assert.fail('A nested stored input must read its artifact');
  assert.equal((await f.prep.execute(await f.login(), 'nested', 'publish')).rowCount, 3);
  const query = { dimensions: [], measures: [{ fieldId: 'total', columnName: 'amount', aggregation: 'SUM' }], filters: [] };
  assert.deepEqual((await f.prep.execute(await f.login(), 'nested', 'query', query)).rows, [{ total: 60 }]);
  for (const context of [await f.login('one', 'other'), await f.login('two', 'admin')]) for (const action of ['rows', 'refresh', 'publish']) {
    await assert.rejects(f.prep.execute(context, 'computed', action), { code: 'RESOURCE_NOT_FOUND' });
  }
});
test('hosted storage admission uses the durable quota gauge and stops before pipeline execution', async t => {
  const { HostedUsage, initializeUsage } = await import('../dist/hosted-usage.js');
  const f = await fixture(t); await initializeUsage(f.db);
  const usage = new HostedUsage(f.db, { defaults: { apiCalls: 1000, computeAttempts: 1000, storageBytes: 1 }, tenants: {} });
  f.metadata.usage = usage;
  f.prep.load = async () => assert.fail('Over-quota publish must stop before pipeline execution');
  await assert.rejects(f.prep.execute(await f.login(), 'computed', 'publish'), error => {
    assert.equal(error.code, 'USAGE_LIMIT_EXCEEDED'); assert.equal(error.detail.limitBytes, 1); assert.ok(error.detail.overageBytes > 0); return true;
  });
  assert.equal((await f.prep.get(await f.login(), 'computed')).execution.state, 'empty');
});
test('download egress uses existing reservations, refuses known over-cap sizes before bytes, and records exact served bytes', async t => {
  const { HostedUsage, initializeUsage } = await import('../dist/hosted-usage.js');
  const { sendTableDownload } = await import('../dist/table-download.js');
  const { createServer } = await import('node:http'); const { once } = await import('node:events');
  const f = await fixture(t); await initializeUsage(f.db); await f.prep.execute(await f.login(), 'computed', 'publish');
  const c = await f.login();
  let bytes; await f.prep.download(c, 'computed', { format: 'csv' }, async result => { const chunks = []; for await (const chunk of result.body) chunks.push(chunk); bytes = Buffer.concat(chunks); assert.equal(bytes.length, result.byteLength); });
  const usage = new HostedUsage(f.db, { defaults: { apiCalls: 100, computeAttempts: 100, storageBytes: 100000000, egressBytes: bytes.length }, tenants: {} });
  const tooLarge = await usage.reserveEgress(c);
  await assert.rejects(usage.assertEgressSize(tooLarge, bytes.length + 1), { code: 'USAGE_LIMIT_EXCEEDED' }); await usage.releaseEgress(tooLarge);
  const server = createServer((_req, res) => void f.prep.download(c, 'computed', { format: 'csv' }, result => sendTableDownload(res, result, { usage, scope: c })));
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.close(); server.closeAllConnections(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}`); assert.equal(response.status, 200); assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  // Allow the async durable settlement at stream completion to finish.
  for (let i = 0; i < 50; i++) { const row = await f.db.transaction(db => db.query("SELECT admitted FROM h8_usage WHERE metric = 'egressBytes'")); if (Number(row[0]?.admitted) === bytes.length) break; await new Promise(r => setTimeout(r, 10)); }
  const row = await f.db.transaction(db => db.query("SELECT admitted FROM h8_usage WHERE metric = 'egressBytes'")); assert.equal(Number(row[0].admitted), bytes.length);
  await assert.rejects(usage.reserveEgress(c), { code: 'USAGE_LIMIT_EXCEEDED' });
  f.prep.downloadsEnabled = false; await assert.rejects(f.prep.download(c, 'computed', { format: 'csv' }, async () => assert.fail('disabled download transmitted')), { code: 'DOWNLOADS_DISABLED' });
});
test('#308 hosted download holds admission until its transmission callback completes, including failure', async t => {
  const f = await fixture(t); await f.prep.execute(await f.login(), 'computed', 'publish');
  const c = await f.login();
  for (const fail of [false, true]) {
    const entered = Promise.withResolvers(), finish = Promise.withResolvers();
    const pending = f.prep.download(c, 'computed', { format: 'csv' }, async result => {
      assert.ok(result.byteLength); entered.resolve(); await finish.promise;
      if (fail) throw new Error('transmission failed');
    });
    const outcome = fail ? assert.rejects(pending, /transmission failed/) : pending;
    await entered.promise; assert.equal(f.budgets.node().running, 1);
    finish.resolve(); await outcome; assert.equal(f.budgets.node().running, 0);
  }
});
test('delete cleanup cannot remove a generation a recreated dataset publishes during it (#357)', async t => {
  const f = await fixture(t), { prep, metadata } = f, c = await f.login();
  const id = 'computed', key = storedKey(c, id);
  await prep.execute(c, id, 'publish');
  const before = await metadata.get(c, key);
  // Recreate the dataset in the middle of the delete: once the metadata
  // removal lands, save + configure a fresh dataset under the same id.
  const removeMetadata = metadata.remove.bind(metadata);
  let recreated = false;
  metadata.remove = async (...args) => {
    const result = await removeMetadata(...args);
    await prep.save(c, id, { name: 'Recreated', pipeline: before.body.resource.opensightPrep, expectedVersion: 0 });
    await prep.configure(c, id, { ...settings, expectedVersion: 1 });
    recreated = true;
    return result;
  };
  // The delete's next pointer read is its keep-set read. Attempt the
  // recreated dataset's publish at exactly that moment: deletion must
  // already hold the same per-key exclusion as publication — acquired
  // before the keep set is read, not just around the reconcile — so the
  // publish cannot commit a generation the pending cleanup would delete.
  // The outcome is captured, not asserted here: on the pre-fix code this
  // read sits inside a catch-all, which would swallow an assertion too.
  const stored = prep.stored.bind(prep);
  let attempted = false, attempt;
  prep.stored = async (...args) => {
    if (recreated && !attempted) {
      // The guard is set before the call: execute() re-enters stored()
      // synchronously, and checking a not-yet-assigned promise would
      // recurse through the wrapper until the stack blows.
      attempted = true;
      attempt = await prep.execute(c, id, 'publish').then(() => 'committed', (error) => String(error.code));
    }
    return stored(...args);
  };
  await prep.remove(c, id, before.version);
  metadata.remove = removeMetadata; prep.stored = stored;
  assert.ok(recreated); assert.equal(attempt, 'STORED_REFRESH_IN_PROGRESS');
  // Once the delete settles, the recreated dataset publishes and reads back.
  assert.equal((await prep.execute(c, id, 'publish')).state, 'current');
  assert.deepEqual((await prep.execute(c, id, 'rows')).rows.map(r => r.amount), [10, 20, 30]);
});
test('a v1 asset-route delete serializes its cleanup against a recreate publish (#408, mirroring #357)', async t => {
  const f = await fixture(t), { prep, metadata, data } = f, c = await f.login();
  const id = 'computed', key = storedKey(c, id);
  await prep.execute(c, id, 'publish');
  const before = await metadata.get(c, key);
  const fileKey = JSON.stringify([c.tenantId, c.namespaceId, c.userId, 'prep', id]);
  const generationPath = join(dirname(f.path), 'tables', createHash('sha256').update(fileKey).digest('hex'), `${before.body.materialization.generation}.parquet`);
  // Drive the real v1 route in-process: V1Routes over a HostedDataRoutes
  // sharing this fixture's data, so the delete takes the exact branch and
  // transaction wrapper a DELETE /api/v1/datasets/{id} request takes.
  const routes = new HostedDataRoutes(data), v1 = new V1Routes(routes, {});
  t.after(() => v1.close());
  // Recreate the dataset in the middle of the delete: once the asset
  // transaction lands, save + configure a fresh dataset under the same id.
  const assetTransaction = metadata.assetTransaction.bind(metadata);
  let recreated = false;
  metadata.assetTransaction = async (...args) => {
    const result = await assetTransaction(...args);
    if (!recreated) {
      await prep.save(c, id, { name: 'Recreated', pipeline: before.body.resource.opensightPrep, expectedVersion: 0 });
      await prep.configure(c, id, { ...settings, expectedVersion: 1 });
      recreated = true;
    }
    return result;
  };
  // Same interleave as #357: the delete's keep-set read (on the routes' own
  // prep instance) attempts the recreated dataset's publish; the delete
  // must already hold the per-key exclusion publication uses, so the
  // publish cannot commit a generation the pending cleanup would retire.
  const stored = routes.prep.stored.bind(routes.prep);
  let attempted = false, attempt;
  routes.prep.stored = async (...args) => {
    if (recreated && !attempted) {
      attempted = true;
      attempt = await prep.execute(c, id, 'publish').then(() => 'committed', (error) => String(error.code));
    }
    return stored(...args);
  };
  const response = { headers: {}, statusCode: 0, body: undefined,
    setHeader(name, value) { this.headers[name] = value; },
    writeHead(status) { this.statusCode = status; },
    end(json) { this.body = JSON.parse(json); } };
  const request = { method: 'DELETE', headers: { 'if-match': `"${before.version}"` }, resume() {} };
  assert.equal(await v1.route(request, response, `/api/v1/datasets/${id}`, c, async () => {}), true);
  metadata.assetTransaction = assetTransaction; routes.prep.stored = stored;
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body, { id, removed: true });
  assert.ok(recreated); assert.equal(attempt, 'STORED_REFRESH_IN_PROGRESS');
  // The deleted dataset's generation is gone before anything republishes:
  // a later publish reconciles orphans on its own, so this must be checked
  // now, while the recreated dataset is still unpublished.
  await assert.rejects(stat(generationPath), { code: 'ENOENT' });
  // Once the delete settles, the recreated dataset publishes and reads back.
  assert.equal((await prep.execute(c, id, 'publish')).state, 'current');
  assert.deepEqual((await prep.execute(c, id, 'rows')).rows.map(r => r.amount), [10, 20, 30]);
});
test('delete cleanup aborts when the keep-set read fails for any reason but a confirmed delete (#357)', async t => {
  const f = await fixture(t), { prep, metadata, data } = f, c = await f.login();
  const id = 'computed', key = storedKey(c, id);
  await prep.execute(c, id, 'publish');
  const before = await metadata.get(c, key), current = before.body.materialization;
  // A sibling orphan generation the cleanup would normally reclaim.
  const table = new BlazeTable(data.limits(c)); table.start(current.columns); table.row(['orphan', 1, 'generation-two']);
  const fileKey = JSON.stringify([c.tenantId, c.namespaceId, c.userId, 'prep', id]);
  const orphan = await data.storedFiles.write(fileKey, table, current.stamp, data.limits(c).datasetBytes + 1024 * 1024);
  const stored = prep.stored.bind(prep); let calls = 0;
  prep.stored = async (...args) => { calls++; if (calls === 2) throw Object.assign(new Error('metadata read failed'), { code: 'METADATA_UNAVAILABLE' }); return stored(...args); };
  let reconciles = 0;
  const reconcile = data.storedFiles.reconcileKey.bind(data.storedFiles);
  data.storedFiles.reconcileKey = async (...args) => { reconciles++; return reconcile(...args); };
  await assert.rejects(prep.remove(c, id, before.version), { code: 'METADATA_UNAVAILABLE' });
  prep.stored = stored; data.storedFiles.reconcileKey = reconcile;
  assert.equal(reconciles, 0);
  // Cleanup never ran on a guessed keep set: the orphan is still on disk.
  assert.equal((await data.storedFiles.read(fileKey, orphan, data.limits(c))).rowCount, 1);
});
test('a delete rejected before its metadata removal keeps the cache entry (#357 review)', async t => {
  const f = await fixture(t), { prep, metadata, data } = f, c = await f.login();
  const id = 'computed', key = storedKey(c, id);
  await prep.execute(c, id, 'publish');
  const before = await metadata.get(c, key);
  let invalidations = 0;
  const invalidate = data.cache.invalidate.bind(data.cache);
  data.cache.invalidate = async (...args) => { invalidations++; return invalidate(...args); };
  await assert.rejects(prep.remove(c, id, before.version + 99));
  assert.equal(invalidations, 0);
  // The dataset is untouched and still reads back.
  assert.deepEqual((await prep.execute(c, id, 'rows')).rows.map(r => r.amount), [10, 20, 30]);
  await prep.remove(c, id, before.version);
  assert.equal(invalidations, 1);
  data.cache.invalidate = invalidate;
});
test('publish retires the generation read under its lock, not a superseded pre-lock pointer (#357)', async t => {
  const f = await fixture(t), { prep, metadata, data } = f, c = await f.login();
  const id = 'computed', key = storedKey(c, id);
  await prep.execute(c, id, 'publish');
  const first = (await metadata.get(c, key)).body.materialization;
  const fileKey = JSON.stringify([c.tenantId, c.namespaceId, c.userId, 'prep', id]);
  // Pause a real publish between its pre-lock pointer read (the first
  // generation) and its lock acquisition: inside that window a competing
  // commit swaps in a second generation, and a reader takes a lease on it.
  // The competing generation is committed directly (the replaceChild style
  // of the #306 tests) with deliberately different content, so its encoded
  // size differs from the first generation's: the retained charge assertion
  // below can then tell the two generations' bytes apart (#357 review).
  const exclusive = data.storedFiles.exclusive.bind(data.storedFiles);
  const held = Promise.withResolvers(), gate = Promise.withResolvers();
  let interleaved = false, second, reading;
  data.storedFiles.exclusive = async (exKey, work) => {
    if (!interleaved && exKey === fileKey) {
      interleaved = true;
      const table = new BlazeTable(data.limits(c)); table.start(first.columns); table.row(['intermediate', 99, 'generation-two']);
      second = await data.storedFiles.write(fileKey, table, first.stamp, data.limits(c).datasetBytes + 1024 * 1024);
      await metadata.materialization(c, id, (await metadata.get(c, key)).version, { value: second, reserve: 0 });
      assert.notEqual(second.generation, first.generation);
      assert.notEqual(second.bytes, first.bytes);
      reading = data.storedFiles.readCurrent(fileKey, async () => { held.resolve(); await gate.promise; return second; }, data.limits(c));
      await held.promise;
    }
    return exclusive(exKey, work);
  };
  await prep.execute(c, id, 'publish');
  data.storedFiles.exclusive = exclusive;
  assert.ok(interleaved); assert.ok(second);
  const third = (await metadata.get(c, key)).body.materialization;
  assert.notEqual(third.generation, second.generation);
  // The charge follows the intermediate generation selected under the lock.
  assert.equal(Number((await metadata.get(c, key)).body.storedReservationBytes), 0);
  const charges = await f.db.transaction(conn => conn.query(
    'SELECT bytes FROM h1_retained_generations WHERE tenant_id = ? AND namespace_id = ? AND owner_id = ? AND resource_id = ? AND generation = ?',
    [c.tenantId, c.namespaceId, c.userId, id, second.generation]));
  assert.deepEqual(charges.map(row => row.bytes), [second.bytes]);
  gate.resolve();
  assert.equal((await reading).rowCount, 1); // the lease read the second generation intact
  // Release settled the deferred unlink: nothing of the second remains.
  await assert.rejects(data.storedFiles.read(fileKey, second, data.limits(c)), { code: 'STORED_ARTIFACT_INVALID' });
  assert.deepEqual((await prep.execute(c, id, 'rows')).rows.map(r => r.amount), [10, 20, 30]);
});

async function leasedDataset(t) {
  const f = await fixture(t), c = await f.login(), id = 'computed';
  const pointer = async () => (await f.metadata.get(c, storedKey(c, id))).body.materialization;
  const usage = () => f.db.transaction(connection => resourceBytes(connection, c));
  const fileKey = JSON.stringify([c.tenantId, c.namespaceId, c.userId, 'prep', id]);
  const lease = work => f.data.storedFiles.readCurrent(fileKey, async () => {
    const value = await pointer();
    await work(value);
    return value;
  }, f.data.limits(c));
  await f.prep.execute(c, id, 'publish');
  return { ...f, c, id, pointer, usage, fileKey, lease };
}

test('successive publishes charge every leased generation until the final release (#361)', async t => {
  const f = await leasedDataset(t), files = f.data.storedFiles;
  let beforeRelease, retiredBytes;
  const read = await f.lease(async first => {
    await f.prep.execute(f.c, f.id, 'publish');
    await f.lease(async second => {
      await f.prep.execute(f.c, f.id, 'refresh');
      const current = await f.pointer();
      assert.equal(new Set([first.generation, second.generation, current.generation]).size, 3);
      // Repeated remove and reconcile must be idempotent while files are leased.
      assert.equal(await files.remove(f.fileKey, second), false);
      await files.reconcileKey(f.fileKey, [current.generation]);
      retiredBytes = first.bytes + second.bytes;
      const rows = await f.db.transaction(c => c.query('SELECT body FROM h1_resources WHERE tenant_id = ? AND namespace_id = ?', [f.c.tenantId, f.c.namespaceId]));
      const metadataBytes = rows.reduce((total, row) => total + Buffer.byteLength(row.body), 0);
      beforeRelease = await f.usage();
      assert.equal(beforeRelease, metadataBytes + current.bytes + retiredBytes);
      assert.equal(await files.pendingBytes(f.fileKey), retiredBytes);
    });
    assert.equal(await f.usage(), beforeRelease, 'another reader still owns the lease');
  });
  assert.equal(read.rowCount, 3);
  assert.equal(await f.usage(), beforeRelease - retiredBytes);
  assert.equal(await files.pendingBytes(f.fileKey), 0);
});

test('retained bytes refuse a publish until the final unlink makes the same reservation fit (#361)', async t => {
  const f = await leasedDataset(t);
  await initializeUsage(f.db);
  await f.lease(async first => {
    await f.prep.execute(f.c, f.id, 'refresh');
    const current = await f.pointer(), capacity = storedCapacity(f.data.limits(f.c));
    const storageBytes = await f.usage() - first.bytes + capacity + String(capacity).length - 1;
    f.metadata.usage = new HostedUsage(f.db, { defaults: { apiCalls: 100, computeAttempts: 100, storageBytes }, tenants: {} });
    const load = t.mock.method(f.prep, 'load');
    await assert.rejects(f.prep.execute(f.c, f.id, 'publish'), error => {
      assert.equal(error.code, 'USAGE_LIMIT_EXCEEDED');
      assert.equal(error.detail.overageBytes, first.bytes);
      return true;
    });
    assert.equal(load.mock.callCount(), 0);
    assert.equal((await f.pointer()).generation, current.generation);
  });
  assert.equal((await f.prep.execute(f.c, f.id, 'publish')).state, 'current');
});

test('deleting a leased dataset keeps its files charged across same-id recreation until release (#361)', async t => {
  const f = await leasedDataset(t);
  let beforeRelease, retainedBytes;
  await f.lease(async first => {
    await f.prep.execute(f.c, f.id, 'refresh');
    const old = await f.metadata.get(f.c, storedKey(f.c, f.id));
    retainedBytes = first.bytes + old.body.materialization.bytes;
    await f.prep.remove(f.c, f.id, old.version);
    const rows = await f.db.transaction(c => c.query('SELECT body FROM h1_resources WHERE tenant_id = ? AND namespace_id = ?', [f.c.tenantId, f.c.namespaceId]));
    assert.equal(await f.usage(), rows.reduce((total, row) => total + Buffer.byteLength(row.body), retainedBytes));
    await f.prep.save(f.c, f.id, { pipeline: old.body.resource.opensightPrep, name: 'Recreated', expectedVersion: 0 });
    await f.prep.configure(f.c, f.id, { ...settings, expectedVersion: 1 });
    await f.prep.execute(f.c, f.id, 'publish');
    beforeRelease = await f.usage();
  });
  assert.equal(await f.usage(), beforeRelease - retainedBytes);
  assert.equal((await f.prep.execute(f.c, f.id, 'rows')).rowCount, 3);
});
