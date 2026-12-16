import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement, useReducer } from 'react';
import { create } from 'react-test-renderer';
import { AccessProvider } from '../build/test/access.js';
import { OEntry } from '../build/test/OEntry.js';
import { activeSheet, authorReducer, emptyDraft, validateDraft } from '../build/test/authoring.js';
import { interpretQuestion } from '@opensight/o-interpreter';
import { dataFields } from '../build/test/authoring.js';

const button = (r, label) => r.root.findAllByType('button').find(b => b.props.children === label);
const text = r => JSON.stringify(r.toJSON());
const result = question => ({ ...interpretQuestion(question, dataFields([])), question });

async function mountHosted(t, { role, status, actions }) {
  const old = globalThis.IS_REACT_ACT_ENVIRONMENT; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const aiClient = { getAIStatus: async () => status, generateO: async () => result('sum revenue by region'), planO: async () => { throw Error('unused'); }, reviseO: async () => result('sum revenue') };
  let renderer;
  const access = { mode: 'hosted', session: { id: 'u', namespaceId: 'default', role, name: 'User' }, aiClient };
  await act(() => { renderer = create(createElement(AccessProvider, { access }, createElement(OEntry, { draft: emptyDraft(), dispatch: a => actions.push(a) }))); });
  t.after(async () => { await act(() => renderer.unmount()); globalThis.IS_REACT_ACT_ENVIRONMENT = old; });
  await act(() => renderer.root.findByProps({ role: 'switch' }).props.onChange({ target: { checked: true } }));
  await act(() => renderer.root.findByProps({ id: 'o-question' }).props.onChange({ target: { value: 'revenue by region' } }));
  await act(() => button(renderer, 'Ask').props.onClick());
  return renderer;
}

test('#485 a reader with author dispatch present is never offered build-around', async t => {
  const actions = [], renderer = await mountHosted(t, { role: 'reader_ai', status: { configured: true, state: 'configured', mode: 'managed' }, actions });
  assert.equal(renderer.root.findAllByProps({ className: 'o-answer' }).length, 1);
  assert.equal(button(renderer, 'Build around this answer'), undefined);
  assert.equal(button(renderer, 'ADD TO ANALYSIS'), undefined);
  assert.equal(actions.length, 0);
});

test('#485 with one credit remaining the whole proposal is still committable at zero additional cost', async t => {
  const actions = [], credits = { period: '2026-12', limit: 10, used: 9, remaining: 1, resetsAt: '2027-01-01T00:00:00Z' };
  const renderer = await mountHosted(t, { role: 'author_ai', status: { configured: true, state: 'configured', mode: 'managed', credits }, actions });
  const open = button(renderer, 'Build around this answer');
  assert.ok(open); assert.equal(open.props.disabled, false);
  await act(() => open.props.onClick());
  assert.match(text(renderer), /Maximum additional credit cost: 0 credits/);
  await act(() => button(renderer, 'Add as new sheet').props.onClick());
  assert.equal(actions.length, 1);
  assert.equal(actions[0].type, 'o-add-many');
  assert.equal(actions[0].items.length, 4);
});

test('#485 author flow: proposal shows scope and cost first, discard preserves the answer, commit adds one sheet', async t => {
  const old = globalThis.IS_REACT_ACT_ENVIRONMENT; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let renderer, draft;
  function Harness() { const [d, dispatch] = useReducer(authorReducer, emptyDraft()); draft = d; return createElement(OEntry, { draft: d, dispatch }); }
  await act(() => { renderer = create(createElement(Harness)); });
  t.after(async () => { await act(() => renderer.unmount()); globalThis.IS_REACT_ACT_ENVIRONMENT = old; });
  await act(() => renderer.root.findByProps({ id: 'o-question' }).props.onChange({ target: { value: 'sum revenue by region' } }));
  await act(() => button(renderer, 'Ask').props.onClick());
  assert.ok(button(renderer, 'Build around this answer'));
  await act(() => button(renderer, 'Build around this answer').props.onClick());
  assert.match(text(renderer), /Maximum additional credit cost: 0 credits/);
  assert.match(text(renderer), /Reviewed chart: Showing sum of revenue by region/);
  assert.match(text(renderer), /Proposed scope — review before adding/);
  // Discard preserves the original answer: it is still on screen and actionable.
  const discards = renderer.root.findAllByType('button').filter(b => b.props.children === 'Discard proposed sheet');
  await act(() => discards[discards.length - 1].props.onClick());
  assert.ok(button(renderer, 'ADD TO ANALYSIS'));
  assert.ok(button(renderer, 'Build around this answer'));
  assert.equal(draft.sheets.length, 1);
  // Commit: one new sheet, reviewed chart plus the three complementary views.
  await act(() => button(renderer, 'Build around this answer').props.onClick());
  await act(() => button(renderer, 'Add as new sheet').props.onClick());
  assert.equal(draft.sheets.length, 2);
  assert.equal(activeSheet(draft).visuals.length, 4);
  validateDraft(draft);
  assert.match(text(renderer), /Built a dashboard around the reviewed answer\./);
});

test('#485 breaking the reviewed chart by hand blocks the commit instead of dropping it', async t => {
  const old = globalThis.IS_REACT_ACT_ENVIRONMENT; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let renderer, draft;
  function Harness() { const [d, dispatch] = useReducer(authorReducer, emptyDraft()); draft = d; return createElement(OEntry, { draft: d, dispatch }); }
  await act(() => { renderer = create(createElement(Harness)); });
  t.after(async () => { await act(() => renderer.unmount()); globalThis.IS_REACT_ACT_ENVIRONMENT = old; });
  await act(() => renderer.root.findByProps({ id: 'o-question' }).props.onChange({ target: { value: 'sum revenue by region' } }));
  await act(() => button(renderer, 'Ask').props.onClick());
  await act(() => button(renderer, 'Build around this answer').props.onClick());
  const section = renderer.root.findByProps({ 'aria-label': 'Build around this answer' });
  // KPI with a grouping cannot prepare: the reviewed tile is now broken.
  await act(() => section.findByProps({ 'aria-label': 'Visual step' }).props.onChange({ target: { value: 'kpi' } }));
  assert.match(text(renderer), /The reviewed chart no longer prepares/);
  assert.equal(button(renderer, 'Add as new sheet').props.disabled, true);
  assert.equal(draft.sheets.length, 1);
});
