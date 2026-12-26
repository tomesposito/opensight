import test from 'node:test';
import assert from 'node:assert/strict';
import { verifiedAnswerInput, verifiedAnswerRegistry } from '../dist/verified-answer-model.js';
import { VerifiedAnswerStore } from '../dist/verified-answer-store.js';
import { resourceLinks } from '../dist/metadata-resources.js';
import { sourceFixture } from './source-helpers.mjs';

const spec = { questionPattern: 'Sales in {place}', vettedQuery: 'sum amount where region is "{place}"' };
test('#521 limits the registry, validates matching names and keeps identity and timestamps server-controlled', () => {
  assert.deepEqual(verifiedAnswerInput(spec), spec);
  for (const change of [{ questionPattern: '' }, { vettedQuery: ' ' }, { questionPattern: 'q'.repeat(2001) },
    { vettedQuery: 'x'.repeat(2001) }, { owner: 'other' }, { lastVerifiedAt: 'now' }, { datasetId: 'other' },
    { version: 2 }, { questionPattern: 'a\0b' }, { questionPattern: 'Sales' }, { vettedQuery: 'sum {other}' }]) {
    assert.throws(() => verifiedAnswerInput({ ...spec, ...change }), { status: 400 });
  }
  for (const text of ['{}', '{', '}', '{{name}}', '{bad name}', '{1}', '{' + 'a'.repeat(65) + '}', '{a}'.repeat(21)]) {
    assert.throws(() => verifiedAnswerInput({ questionPattern: text, vettedQuery: text }), { code: 'VERIFIED_ANSWER_PLACEHOLDER_INVALID' });
  }
  const entries = [], store = new VerifiedAnswerStore(entries, 'sales', 'bob', () => 0);
  const first = store.create(spec);
  for (let i = 1; i < 100; i++) store.create(spec);
  assert.throws(() => store.create(spec), { code: 'VERIFIED_ANSWER_LIMIT' });
  assert.deepEqual(verifiedAnswerRegistry({ entries }, 'sales'), entries);
  for (const invalid of [[first, first], [{ ...first, updatedAt: 'bad' }], [{ ...first, version: 0 }], [{ ...first, datasetId: 'other' }]]) {
    assert.throws(() => verifiedAnswerRegistry({ entries: invalid }, 'sales'), { code: 'VERIFIED_ANSWER_REGISTRY_INVALID' });
  }
  const editor = new VerifiedAnswerStore(entries, 'sales', 'alice', () => 1000);
  const renewed = editor.update(first.id, 1, spec);
  assert.deepEqual(renewed, { ...first, version: 2, updatedAt: new Date(1000).toISOString(), lastVerifiedAt: new Date(1000).toISOString() });
  assert.equal(editor.all()[0].owner, 'bob');
  assert.throws(() => editor.remove(first.id, 1), { code: 'VERIFIED_ANSWER_VERSION_CONFLICT' });
  editor.remove(first.id, 2);
  assert.throws(() => editor.get(first.id), { code: 'RESOURCE_NOT_FOUND' });
  assert.deepEqual(resourceLinks({ kind: 'verified-answers', id: 'sales', ownerId: 'bob' }, { entries }),
    [{ kind: 'user', id: 'bob' }, { kind: 'prepared-dataset', id: 'sales', ownerId: 'bob' }]);
});

test('#521 hosted registry survives restart and is scoped by tenant, dataset and prepared owner', async t => {
  const f = await sourceFixture(t);
  const ref = { kind: 'dataset', id: 'sales' };
  const first = await f.login();
  await f.metadata.put(first, ref, { definition: {}, sources: [] });
  const transaction = async (ctx, write, work, dataset = ref) => f.metadata.verifiedAnswerTransaction(ctx, dataset, await f.metadata.revisions(ctx), write, work);
  const created = await transaction(first, true, s => s.create(spec));
  f.budgets.close();
  await f.restart();
  t.after(() => f.budgets.close());
  const current = await f.login();
  assert.deepEqual(await transaction(current, false, s => s.all()), [created]);
  for (const [ctx, dataset] of [[await f.login('two'), ref], [current, { ...ref, id: 'other' }],
    [current, { kind: 'prepared-dataset', id: 'sales', ownerId: 'admin' }]]) {
    assert.deepEqual(await transaction(ctx, false, s => s.all(), dataset), []);
    await assert.rejects(transaction(ctx, true, s => s.remove(created.id, 1), dataset), { code: 'RESOURCE_NOT_FOUND' });
  }
  const edited = await transaction(current, true, s => s.update(created.id, 1, { ...spec, questionPattern: 'Revenue for {place}' }));
  assert.deepEqual(await transaction(current, false, s => s.get(created.id)), edited);
  await transaction(current, true, s => s.remove(created.id, 2));
  assert.deepEqual(await transaction(current, false, s => s.all()), []);
  assert.deepEqual(await f.metadata.list(current, 'verified-answers'), []);
});
