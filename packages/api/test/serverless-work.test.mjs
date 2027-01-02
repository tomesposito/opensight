import { HostedUsage } from '../dist/hosted-usage.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ServerlessWork } from '../dist/serverless-work.js';
import { serverlessDataPath } from '../dist/serverless-application.js';
import { HostedData } from '../dist/hosted-data.js';
import { InvocationScope } from '../dist/runtime-scope.js';
import { TenantBudgets } from '../dist/budgets.js';
import { MetadataError } from '../dist/metadata-db.js';
import { uploadFixture } from './serverless-upload-helpers.mjs';
import { objectStorage } from './manifest-helpers.mjs';
const query = { dimensions: [], measures: [{ fieldId: 'total', columnName: 'amount', aggregation: 'SUM' }], filters: [] };
async function invoke(f, storage, run, close) {
  return new InvocationScope(Date.now() + 28000).run(async invocation => {
    const budgets = new TenantBudgets(f.budgets, c => f.metadata.assertContext(c));
    const work = new ServerlessWork(f.coordinator, f.manifests, f.dispatch, f.ledger, storage.transfer(invocation), budgets, invocation, close ?? (async () => {}));
    const data = new HostedData(f.sources, undefined, budgets, work.cache, work), context = f.contexts[0]; data.begin(context);
    try { return await run({ work, data, context, invocation }); } finally { await work.finish(); }
  });
}
test('SR2d HTTP work retains admission through publication, closes transfers before release, and hydrates on the next invocation', async t => {
  const f = await uploadFixture(t, { computeAttempts: 2 }), storage = objectStorage();
  f.metadata.usage = new HostedUsage(f.db, f.entitlements);
  await invoke(f, storage, async ({ data, context }) => {
    await data.refresh(context, f.target().id);
    assert.equal((await f.rows('sr_admission'))[0].state, 'held');
    assert.equal((await f.rows('sr_object'))[0].state, 'live');
    assert.equal((await f.rows('sr_outbox')).filter(r => r.kind === 'object-cleanup').length, 1);
    await data.publication(context, await f.metadata.revisions(context));
  }, async () => { assert.equal((await f.rows('sr_admission'))[0].state, 'held'); });
  assert.equal((await f.rows('sr_admission'))[0].state, 'released');
  await invoke(f, storage, async ({ data, context }) => {
    const direct = await data.execute(context, f.target().id, 'query', { mode: 'DIRECT_QUERY', query });
    const hydrated = await data.execute(context, f.target().id, 'query', { mode: 'BLAZE', query });
    assert.deepEqual(hydrated, direct);
    assert.equal((await f.rows('sr_admission')).filter(r => r.state === 'held').length, 1);
  });
  assert.equal((await f.rows('sr_admission')).length, 2, 'sequential data work shares one invocation admission');
  assert.ok((await f.rows('sr_admission')).every(r => r.state === 'released'));
  assert.deepEqual((await f.rows('h8_usage_events')).map(r => r.outcome), ['admitted', 'admitted']);
  await assert.rejects(invoke(f, storage, ({ data, context }) => data.execute(context, f.target().id, 'preview', {})),
    { code: 'USAGE_LIMIT_EXCEEDED', status: 429 });
});
test('SR2d refresh prearms superseded-object cleanup before removing readability; failed recovery send changes nothing', async t => {
  const f = await uploadFixture(t), storage = objectStorage();
  await invoke(f, storage, ({ data, context }) => data.refresh(context, f.target().id));
  const previous = (await f.rows('sr_manifest'))[0].body;
  const recover = f.transport.recover; f.transport.recover = async () => { throw new MetadataError('RECOVERY_UNAVAILABLE', 503); };
  await assert.rejects(invoke(f, storage, ({ data, context }) => data.refresh(context, f.target().id)), { code: 'RECOVERY_UNAVAILABLE' });
  assert.equal((await f.rows('sr_manifest'))[0].body, previous);
  assert.equal(storage.objects.size, 1);
  f.transport.recover = recover;
  await invoke(f, storage, ({ data, context }) => data.refresh(context, f.target().id));
  assert.equal(storage.objects.size, 2);
  const target = (await f.rows('sr_cleanup_target'))[0], cleanup = (await f.rows('sr_outbox')).find(r => r.kind === 'artifact-cleanup');
  assert.equal(cleanup.aggregate_id, target.cleanup_id);
  assert.equal((await f.rows('sr_object')).find(r => r.object_id === target.object_id).object_version, 'version-1');
});
test('SR2d failed socket shutdown retains admission and an aborted invocation never releases its hold early', async t => {
  for (const abort of [false, true]) {
    const f = await uploadFixture(t), storage = objectStorage();
    const result = invoke(f, storage, async ({ data, context, invocation }) => {
      await data.execute(context, f.target().id, 'query', { mode: 'DIRECT_QUERY', query });
      if (abort) invocation.controller.abort();
    }, async () => { if (!abort) throw new MetadataError('TRANSFER_CLOSE_FAILED', 503); });
    await assert.rejects(result, { code: abort ? 'INVOCATION_DEADLINE_EXCEEDED' : 'TRANSFER_CLOSE_FAILED' });
    assert.equal((await f.rows('sr_admission'))[0].state, 'held');
  }
});
test('SR2d invocation gate permits durable data/jobs and refuses legacy payloads and operator paths', () => {
  for (const path of ['/api/uploads/reservations', '/api/namespaces/one/operations/op', '/api/sources/source/dismiss', '/api/sources/source/query', '/api/datasets/data/prep', '/api/jobs', '/api/jobs/job/runs', '/api/namespaces/one/jobs']) assert.equal(serverlessDataPath(path), true);
  for (const path of ['/api/uploads', '/api/uploads/upload_old', '/api/host/tenants', '/api/operations/op/secret', '/api/sources/source/query/extra']) assert.equal(serverlessDataPath(path), false);
});

test('#465 prepaid job work shares its receipt with durable admission and a recovered attempt', async t => {
  const f = await uploadFixture(t, { computeAttempts: 1 }), storage = objectStorage();
  f.metadata.usage = new HostedUsage(f.db, f.entitlements);
  await f.metadata.usage.consume(f.metadata, f.contexts[0], 'computeAttempts', 'delivery');
  for (let i = 0; i < 2; i++) await invoke(f, storage, async ({ data, context }) => {
    data.begin(context, undefined, undefined, undefined, 'delivery');
    await data.execute(context, f.target().id, 'query', { query });
  });
  assert.equal((await f.rows('sr_admission')).length, 2);
  assert.deepEqual((await f.rows('h8_usage_events')).map(r => r.outcome), ['admitted']);
});

test('warehouse grants cannot issue reusable result handles past an operator revocation', async t => {
  const f = await uploadFixture(t), storage = objectStorage();
  await invoke(f, storage, async ({ work, context }) => {
    const revisions = await f.metadata.revisions(context);
    await work.run(context, false, revisions, [{ source: { binding: { version: 5 } } }], undefined, async () => {});
    await work.run(context, false, revisions, [], undefined, async () => {});
    assert.throws(() => work.resultCertificate(), { code: 'WAREHOUSE_INLINE_RESULT_REQUIRED' });
    assert.equal(storage.objects.size, 0);
  });
});

test('personal Snowflake probe spends one admission and subsequent reads stay inline', async t => {
  const f = await uploadFixture(t, { computeAttempts: 2 }), storage = objectStorage();
  f.metadata.usage = new HostedUsage(f.db, f.entitlements);
  const provider = t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const probe = JSON.parse(init.body).statement.endsWith('LIMIT 0');
    const rowType = probe ? [{ name: 'REGION', type: 'text' }]
      : [{ name: 'V0', type: 'text' }, { name: 'OVERSIZED', type: 'boolean' }];
    return Response.json({ code: '090001', sqlState: '00000', statementHandle: '00000000-0000-0000-0000-000000000001',
      data: [], resultSetMetaData: { format: 'jsonv2', rowType, numRows: 0, partitionInfo: [{ rowCount: 0 }] } });
  });
  await invoke(f, storage, async ({ data, context }) => {
    const source = await data.createSource(context, 'personal', { connectorId: 'snowflake', allowBillableReads: true,
      connection: { account: 'example-test', warehouse: 'WH', database: 'DB', role: 'READ_ONLY',
        schema: 'PUBLIC', table: 'SALES', tokenType: 'OAUTH', token: 'synthetic' } });
    assert.deepEqual(source.columns, [{ name: 'REGION', type: 'STRING' }]);
  });
  await invoke(f, storage, async ({ work, data, context }) => {
    await data.execute(context, 'personal', 'preview', {});
    assert.throws(() => work.resultCertificate(), { code: 'WAREHOUSE_INLINE_RESULT_REQUIRED' });
  });
  assert.equal(provider.mock.callCount(), 2);
  assert.equal(storage.objects.size, 0);
  assert.deepEqual((await f.rows('sr_admission')).map(r => r.state), ['released', 'released']);
  assert.deepEqual((await f.rows('h8_usage_events')).map(r => r.outcome), ['admitted', 'admitted']);
});
