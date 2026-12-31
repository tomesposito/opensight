import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { scoreBenchmark } from '../dist/benchmark-scoring.js';
import { HostedAI } from '../dist/hosted-ai.js';
import { HostedData } from '../dist/hosted-data.js';
import { HostedDataRoutes } from '../dist/hosted-data-routes.js';
import { sourceFixture, upload } from './source-helpers.mjs';

async function fixture(t) {
  const f = await sourceFixture(t);
  t.after(() => f.budgets.close());
  const data = new HostedData(f.sources, undefined, f.budgets), routes = new HostedDataRoutes(data);
  const prompts = [], callbacks = [];
  const ai = new HostedAI(routes, f.key, {}, undefined, { fetcher: async (_, init) => {
    prompts.push(JSON.parse(JSON.parse(init.body).input));
    const text = JSON.stringify(await callbacks.shift()());
    return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text }] }] });
  } });
  const context = await f.login(), file = await f.sources.upload(context, upload());
  await routes.prep.save(context, 'sales', { name: 'Sales', pipeline: { version: 1, input: file.id, steps: [] }, expectedVersion: 0 });
  await ai.settings.save(context, { mode: 'byo', provider: 'openai', model: 'synthetic-model' });
  await ai.settings.saveKey(context, { key: randomBytes(32).toString('hex') });
  data.begin(context);
  return { ...f, data, routes, context, ai, prompts, callbacks, access: await ai.benchmarks(context, 'sales', async () => {}) };
}
test('#570 editing a verified answer between questions affects only the next benchmark run', async t => {
  const { ai, context, prompts } = await fixture(t);
  const registry = await ai.verifiedAnswers(context, 'sales', true, async () => {});
  const question = 'Total sales', definition = { questionPattern: question, vettedQuery: 'sum amount' };
  const entry = await registry.transaction(s => s.create(definition));
  const access = await ai.benchmarks(context, 'sales', async () => {});
  const item = { question, expectedRows: [{ 'O sum amount': 60 }] };
  const set = await access.transaction(true, s => s.create({ name: 'Totals', questions: [item, item] }));
  let count = 0;
  const run = await scoreBenchmark(set, await access.configuration(), async text => {
    const result = await access.execute(text);
    if (++count === 1) await registry.transaction(s => s.update(entry.id, entry.version, { ...definition, vettedQuery: 'max amount' }));
    return result;
  });
  assert.equal(run.passed, 2);
  assert.deepEqual(run.outcomes, Array(2).fill({ question, passed: true, provenance: { kind: 'verified', verifiedAnswerId: entry.id, version: 1 } }));
  const next = await ai.benchmarks(context, 'sales', async () => {});
  const rerun = await scoreBenchmark(set, await next.configuration(), next.execute);
  assert.equal(rerun.passed, 0);
  assert.deepEqual(rerun.outcomes[0].actualRows, [{ 'O max amount': 30 }]);
  assert.deepEqual(rerun.outcomes[0].provenance, { kind: 'verified', verifiedAnswerId: entry.id, version: 2 });
  assert.equal(prompts.length, 0);
});

test('#520 runner executes the provider rewrite with the editor query and guarded hosted source', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.access.configuration(), { mode: 'byo', provider: 'openai', model: 'synthetic-model', version: 2 });
  f.callbacks.push(() => ({ question: 'sum amount by region' }), () => ({ question: 'sum amount' }));
  const { rows, provenance } = await f.access.execute('total for test@example.test');
  assert.deepEqual(provenance, { kind: 'provider' });
  assert.deepEqual(rows, [{ region: 'east', 'O sum amount': 40 }, { region: 'west', 'O sum amount': 20 }]);
  assert.equal(f.prompts[0].question, 'total for [redacted]');
  assert.deepEqual(Object.keys(f.prompts[0]).sort(), ['fields', 'question']);
  assert.deepEqual((await f.access.execute('total')).rows, [{ 'O sum amount': 60 }]);
});
test('#520 runner refuses provider-supplied rows and stale provider results before execution', async t => {
  const f = await fixture(t);
  f.callbacks.push(() => ({ question: 'sum amount', rows: [{ amount: 0 }] }), async () => {
    await f.ai.settings.save(f.context, { mode: 'off' });
    return { question: 'sum amount' };
  });
  f.routes.prep.execute = () => assert.fail('must not execute');
  await assert.rejects(f.access.execute('total'), { code: 'O_INVALID_PROVIDER_RESPONSE' });
  await assert.rejects(f.access.execute('total'), { code: 'METADATA_REVISED' });
  await assert.rejects(f.access.execute('total'), { code: 'METADATA_REVISED' });
  assert.equal(f.prompts.length, 2);
});
test('#520 cancellation stops a run before a provider call', async t => {
  const f = await fixture(t);
  f.data.begin(f.context, AbortSignal.abort());
  await assert.rejects(f.access.execute('total'), { code: 'EXECUTION_CANCELLED' });
  assert.equal(f.prompts.length, 0);
});

test('#520 governed legacy execution excludes denied fields and returns only rows allowed by policy', async t => {
  const f = await fixture(t);
  const policy = { rowLevel: true, rowRules: [{ id: 'east', principals: [{ type: 'user', id: 'admin' }],
    predicate: { column: 'region', operator: 'eq', value: 'east' } }], protectedColumns: ['private'], columnGrants: [] };
  const file = await f.sources.upload(f.context, upload(policy));
  await f.metadata.put(f.context, { kind: 'dataset', id: 'legacy' }, { definition: {}, sources: [{ kind: 'source', id: file.id, ownerId: 'admin' }] });
  const context = await f.login(); f.data.begin(context);
  const access = await f.ai.benchmarks(context, 'legacy', async () => {});
  f.callbacks.push(() => ({ question: 'sum amount by region' }), () => ({ question: 'sum amount by private' }));
  assert.deepEqual((await access.execute('Revenue by region')).rows, [{ region: 'east', 'O sum amount': 40 }]);
  assert.ok(!f.prompts[0].fields.some(field => field.name === 'private'));
  await assert.rejects(access.execute('Group by hidden column'), { code: 'O_UNSUPPORTED_QUESTION' });
});
