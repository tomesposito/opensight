import test from 'node:test';
import assert from 'node:assert/strict';
import { verifiedAnswerInput, verifiedAnswerRegistry } from '../dist/verified-answer-model.js';
import { VerifiedAnswerStore } from '../dist/verified-answer-store.js';
import { resourceLinks } from '../dist/metadata-resources.js';
import { sourceFixture } from './source-helpers.mjs';
import { sales, unsafeQueries } from './verified-answer-cases.mjs';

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

test('#564 only complete double-quoted values can be saved as query placeholders', () => {
  const invalid = { code: 'VERIFIED_ANSWER_PLACEHOLDER_INVALID', status: 400 };
  for (const vettedQuery of unsafeQueries) {
    assert.throws(() => verifiedAnswerInput({ ...sales, vettedQuery }), invalid, vettedQuery);
  }
  assert.throws(() => verifiedAnswerInput({ questionPattern: 'Sales?', vettedQuery: 'sum revenue"' }), invalid);
  assert.throws(() => verifiedAnswerInput({ ...sales, questionPattern: 'Sales for {area}?' }),
    { code: 'VERIFIED_ANSWER_PLACEHOLDER_MISMATCH', status: 400 });
  const valid = { questionPattern: 'Sales for "North {place}"?', vettedQuery: sales.vettedQuery + ' where category is "Office"' };
  assert.deepEqual(verifiedAnswerInput(valid), valid);
});

test('#564 older queries stay readable and can be repaired, but cannot be saved unchanged', () => {
  const store = new VerifiedAnswerStore([], 'sales', 'author');
  const legacy = { ...store.create(sales), vettedQuery: 'sum revenue where region is {place}' };
  const loaded = new VerifiedAnswerStore(verifiedAnswerRegistry({ entries: [legacy] }, 'sales'), 'sales', 'author');
  const unsafe = { ...sales, vettedQuery: legacy.vettedQuery };
  const invalid = { code: 'VERIFIED_ANSWER_PLACEHOLDER_INVALID', status: 400 };
  assert.throws(() => loaded.create(unsafe), invalid);
  assert.throws(() => loaded.update(legacy.id, 1, unsafe), invalid);
  assert.deepEqual(loaded.all(), [legacy]);
  assert.equal(loaded.update(legacy.id, 1, sales).vettedQuery, sales.vettedQuery);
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
