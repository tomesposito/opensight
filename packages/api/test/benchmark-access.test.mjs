import test from 'node:test';
import assert from 'node:assert/strict';
import { HostedAI } from '../dist/hosted-ai.js';
import { HostedData } from '../dist/hosted-data.js';
import { HostedDataRoutes } from '../dist/hosted-data-routes.js';
import { sourceFixture, upload } from './source-helpers.mjs';

const spec = { name: 'Sales', questions: [{ question: 'sum amount', expectedRows: [] }] };
async function fixture(t) {
  const f = await sourceFixture(t);
  t.after(() => f.budgets.close());
  const routes = new HostedDataRoutes(new HostedData(f.sources, undefined, f.budgets));
  const ai = new HostedAI(routes, f.key, {});
  const context = await f.login(), file = await f.sources.upload(context, upload());
  await routes.prep.save(context, 'sales', { name: 'Sales', pipeline: { version: 1, input: file.id, steps: [] }, expectedVersion: 0 });
  const access = (c, dataset = 'sales') => ai.benchmarks(c, dataset, async () => {});
  return { ...f, context, routes, file, access };
}
test('#520 benchmark access requires a verified dataset binding even for admins and fails on changed authority', async t => {
  const f = await fixture(t), access = await f.access(f.context);
  await assert.rejects(f.access({ ...f.context }), { code: 'TENANT_CONTEXT_REQUIRED' });
  await assert.rejects(f.access(await f.login('one', 'other')), { code: 'RESOURCE_NOT_FOUND' });
  await assert.rejects(f.access(await f.login('two')), { code: 'RESOURCE_NOT_FOUND' });
  await assert.rejects(f.access(f.context, 'absent'), { code: 'RESOURCE_NOT_FOUND' });
  await f.routes.prep.save(f.context, 'sales', { name: 'Edited', pipeline: { version: 1, input: f.file.id, steps: [] }, expectedVersion: 1 });
  await assert.rejects(access.transaction(true, s => s.create(spec)), { code: 'METADATA_REVISED' });
  const current = await f.access(f.context);
  assert.deepEqual((await current.transaction(false, s => s.list({ offset: 0, limit: 5 }))).items, []);
  await f.metadata.put(f.context, { kind: 'user', id: 'admin' }, { name: 'Changed', role: 'reader_ai' }, 1);
  await assert.rejects(current.transaction(true, s => s.create(spec)), { code: 'AUTHORIZATION_REVISED' });
  await assert.rejects(f.access(await f.login()), { code: 'SECURITY_BUILD_REQUIRED' });
});
test('#520 protected legacy dataset with missing policy and another author’s input both fail closed', async t => {
  const f = await fixture(t);
  const source = { kind: 'source', id: f.file.id, ownerId: 'admin' };
  await f.metadata.put(f.context, { kind: 'dataset', id: 'legacy' }, { definition: { RowLevelPermissionDataSet: {} }, sources: [source] });
  for (const user of ['admin', 'other']) await assert.rejects(f.access(await f.login('one', user), 'legacy'), { code: 'SECURITY_REJECTED' });
});
