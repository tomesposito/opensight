import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { create } from 'react-test-renderer';
import { AccessProvider } from '../build/test/access.js';
import { OEntry } from '../build/test/OEntry.js';
import { BuildForMe } from '../build/test/BuildForMe.js';
import { emptyDraft } from '../build/test/authoring.js';
import { interpretQuestion } from '@opensight/o-interpreter';
import { dataFields } from '../build/test/authoring.js';
const context = (role, aiClient) => ({ mode: 'hosted', session: { id: 'u', namespaceId: 'default', name: 'User', role }, aiClient });
async function mount(t, component, access) {
  const before = globalThis.IS_REACT_ACT_ENVIRONMENT; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let renderer;
  await act(async () => { renderer = create(createElement(AccessProvider, { access }, component)); });
  t.after(async () => { await act(() => renderer.unmount()); globalThis.IS_REACT_ACT_ENVIRONMENT = before; });
  return renderer;
}
const status = { configured: true, state: 'configured' };
const answer = () => interpretQuestion('sum revenue', dataFields([]));

for (const mode of [undefined, 'byo']) test(`#190 ${mode ? 'hosted' : 'legacy single-node'} generation sends its supported dataset scope`, async t => {
  const requests = [], dataset = { id: 'orders', name: 'Orders', columns: [{ name: 'revenue', type: 'DECIMAL' }] };
  const aiClient = { async getAIStatus() { return { ...status, ...(mode ? { mode } : {}) }; },
    async generateO(body) { requests.push(body); return answer(); },
    async generateCalculation(body) { requests.push(body); return { suggestion: { name: 'Double', expression: '{revenue} * 2', role: 'measure', explanation: 'Double revenue.' } }; } };
  const renderer = await mount(t, createElement('div', null,
    createElement(OEntry, { draft: { ...emptyDraft(), dataset } }),
    createElement(BuildForMe, { dataset, fields: [], onInsert() {} })), context('author_ai', aiClient));
  const o = renderer.root.findByType(OEntry), calculation = renderer.root.findByType(BuildForMe);
  for (const section of [o, calculation]) await act(() => section.findByProps({ role: 'switch' }).props.onChange({ target: { checked: true } }));
  await act(() => o.findByProps({ id: 'o-question' }).props.onChange({ target: { value: 'sum revenue' } }));
  await act(() => o.findAllByType('button').find(b => b.props.children === 'Ask').props.onClick());
  await act(() => calculation.findByProps({ maxLength: 2000 }).props.onChange({ target: { value: 'Double revenue' } }));
  await act(() => calculation.findAllByType('button').find(b => b.props.children === 'Suggest expression').props.onClick());
  assert.deepEqual(requests, ['sum revenue', 'Double revenue'].map(question => ({ question, calculatedFields: [], ...(mode ? { datasetId: 'orders' } : {}) })));
});

test('generative O enables with configured provider, submits server request and ignores stale responses', async t => {
  let resolve; const requests = [];
  const aiClient = { async getAIStatus() { return status; }, generateO(body) { requests.push(body); return new Promise(r => { resolve = r; }); } };
  const renderer = await mount(t, createElement(OEntry, { draft: emptyDraft(), dashboardId: 'published' }), context('reader_ai', aiClient));
  assert.equal(renderer.root.findByProps({ role: 'switch' }).props.disabled, false);
  await act(() => renderer.root.findByProps({ role: 'switch' }).props.onChange({ target: { checked: true } }));
  await act(() => renderer.root.findByProps({ id: 'o-question' }).props.onChange({ target: { value: 'How much did we sell?' } }));
  await act(() => renderer.root.findAllByType('button').find(b => b.props.children === 'Ask').props.onClick());
  assert.deepEqual(requests[0], { question: 'How much did we sell?', calculatedFields: [], dashboardId: 'published' });
  await act(() => renderer.root.findByProps({ id: 'o-question' }).props.onChange({ target: { value: 'Changed question' } }));
  await act(() => resolve(answer()));
  assert.equal(renderer.root.findAllByProps({ className: 'o-answer' }).length, 0);
  await act(() => renderer.root.findAllByType('button').find(b => b.props.children === 'Ask').props.onClick());
  await act(() => resolve(answer()));
  assert.equal(renderer.root.findAllByProps({ className: 'o-answer' }).length, 1);
  assert.equal(renderer.root.findAllByType('button').some(b => b.props.children === 'ADD TO ANALYSIS'), false);
});
test('provider failure is displayed with no silent deterministic fallback', async t => {
  const aiClient = { async getAIStatus() { return status; }, async generateO() { throw new Error('AI_PROVIDER_FAILED: unavailable'); } };
  const renderer = await mount(t, createElement(OEntry, { draft: emptyDraft() }), context('author_ai', aiClient));
  await act(() => renderer.root.findByProps({ role: 'switch' }).props.onChange({ target: { checked: true } }));
  await act(() => renderer.root.findByProps({ id: 'o-question' }).props.onChange({ target: { value: 'sum revenue' } }));
  await act(() => renderer.root.findAllByType('button').find(b => b.props.children === 'Ask').props.onClick());
  assert.match(JSON.stringify(renderer.toJSON()), /AI_PROVIDER_FAILED/);
  assert.equal(renderer.root.findAllByProps({ className: 'o-answer' }).length, 0);
});
test('AI Build for me requires explicit insertion of a validated server suggestion', async t => {
  let inserted; const requests = [];
  const suggestion = { name: 'Double', expression: '{revenue} * 2', role: 'measure', explanation: 'Double revenue.' };
  const aiClient = { async getAIStatus() { return status; }, async generateCalculation(body) { requests.push(body); return { suggestion }; } };
  const renderer = await mount(t, createElement(BuildForMe, { fields: [], onInsert(value) { inserted = value; } }), context('author_ai', aiClient));
  await act(() => renderer.root.findByProps({ role: 'switch' }).props.onChange({ target: { checked: true } }));
  await act(() => renderer.root.findByProps({ maxLength: 2000 }).props.onChange({ target: { value: 'Double sales' } }));
  await act(() => renderer.root.findAllByType('button').find(b => b.props.children === 'Suggest expression').props.onClick());
  assert.equal(requests[0].question, 'Double sales'); assert.equal(inserted, undefined);
  await act(() => renderer.root.findAllByType('button').find(b => b.props.children === 'INSERT EXPRESSION').props.onClick());
  assert.equal(inserted.expression, '{revenue} * 2');
});
test('plain authors keep only deterministic templates and cannot fetch AI configuration', async t => {
  let calls = 0;
  const aiClient = { async getAIStatus() { calls++; return status; } };
  const renderer = await mount(t, createElement(BuildForMe, { fields: [], onInsert() {} }), context('author', aiClient));
  assert.equal(renderer.root.findByProps({ role: 'switch' }).props.disabled, true); assert.equal(calls, 0);
});

test('#190 exhaustion turns the switch off, shows balance/reset and keeps the standard interpreter usable', async t => {
  let calls = 0;
  const aiClient = { async getAIStatus() { return { configured: false, state: 'credit-limit', mode: 'managed', credits: { period: '2026-11', limit: 10, used: 10, remaining: 0, resetsAt: '2026-12-01T00:00:00Z' } }; }, async generateO() { calls++; throw Error('must not generate'); } };
  const renderer = await mount(t, createElement(OEntry, { draft: emptyDraft() }), context('author_ai', aiClient));
  assert.equal(renderer.root.findByProps({ role: 'switch' }).props.disabled, true);
  assert.equal(renderer.root.findByProps({ role: 'switch' }).props.checked, false);
  assert.equal(renderer.root.findByType('progress').props['aria-label'], 'Monthly AI Assistant credits remaining');
  assert.match(JSON.stringify(renderer.toJSON()), /Monthly AI Assistant credits are used up/);
  assert.match(JSON.stringify(renderer.toJSON()), /December 1/);
  await act(() => renderer.root.findByProps({ id: 'o-question' }).props.onChange({ target: { value: 'sum revenue by region' } }));
  await act(() => renderer.root.findAllByType('button').find(b => b.props.children === 'Ask').props.onClick());
  assert.equal(renderer.root.findAllByProps({ className: 'o-answer' }).length, 1); assert.equal(calls, 0);
});
for (const paused of ['credit-limit', 'off']) test(`#190 last delivered answer remains visible when ${paused} pauses subsequent generations`, async t => {
  let calls = 0;
  const aiClient = { async getAIStatus() { return { configured: calls === 0, state: calls ? paused === 'off' ? 'not-configured' : 'credit-limit' : 'configured', mode: calls && paused === 'off' ? 'off' : 'managed', credits: { period: '2026-11', limit: 1, used: calls, remaining: 1 - calls, resetsAt: '2026-12-01T00:00:00Z' } }; }, async generateO() { calls++; return answer(); } };
  const renderer = await mount(t, createElement(OEntry, { draft: emptyDraft() }), context('author_ai', aiClient));
  await act(() => renderer.root.findByProps({ role: 'switch' }).props.onChange({ target: { checked: true } }));
  await act(() => renderer.root.findByProps({ id: 'o-question' }).props.onChange({ target: { value: 'sum revenue' } }));
  await act(() => renderer.root.findAllByType('button').find(b => b.props.children === 'Ask').props.onClick());
  assert.equal(renderer.root.findAllByProps({ className: 'o-answer' }).length, 1);
  assert.equal(renderer.root.findByProps({ role: 'switch' }).props.checked, false);
  await act(() => renderer.root.findAllByType('button').find(b => b.props.children === 'Ask').props.onClick());
  assert.equal(calls, 1);
  assert.equal(renderer.root.findAllByProps({ className: 'o-answer' }).length, 1);
  assert.match(JSON.stringify(renderer.toJSON()), /interpreter · No AI/);
});

test('#521 shows verified provenance only on the original checked answer', async t => {
  const provenance = { kind: 'verified', verifiedAnswerId: 'checked', owner: 'alex', lastVerifiedAt: '2026-12-22T13:30:00.000Z' };
  const responses = [{ ...answer(), provenance }, answer()];
  const aiClient = { async getAIStatus() { return status; }, async generateO() { return responses.shift(); } };
  const renderer = await mount(t, createElement(OEntry, { draft: emptyDraft() }), context('author_ai', aiClient));
  const { root } = renderer;
  const ask = () => act(async () => { root.findAllByType('button').find(b => b.props.children === 'Ask').props.onClick(); });
  const label = () => root.findByProps({ className: 'o-answer' }).findByType('strong').children.join('');
  await act(async () => root.findByProps({ role: 'switch' }).props.onChange({ target: { checked: true } }));
  await act(async () => root.findByProps({ id: 'o-question' }).props.onChange({ target: { value: 'Total sales' } }));
  await ask();
  assert.equal(label(), 'Verified answer');
  assert.equal(root.findByType('time').children.join(''), '2026-12-22');
  assert.match(JSON.stringify(renderer.toJSON()), /alex/);
  await act(async () => root.findByProps({ 'aria-label': 'Aggregation step' }).props.onChange({ target: { value: 'AVG' } }));
  assert.doesNotMatch(JSON.stringify(renderer.toJSON()), /Verified answer|alex|Last verified/);
  await ask();
  assert.equal(label(), 'Interpreted question');
  assert.doesNotMatch(JSON.stringify(renderer.toJSON()), /Verified answer|alex|Last verified/);
});
