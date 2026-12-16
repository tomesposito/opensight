import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement, useReducer } from 'react';
import { create } from 'react-test-renderer';
import { renderToStaticMarkup } from 'react-dom/server';
import { OEntry } from '../build/test/OEntry.js';
import { activeSheet, authorReducer, emptyDraft, validateDraft } from '../build/test/authoring.js';
import { buildAroundPlan } from '../build/test/o-build-around.js';
import { interpretQuestion } from '@opensight/o-interpreter';
import { dataFields } from '../build/test/authoring.js';

const button = (r, label) => r.root.findAllByType('button').find(b => b.props.children === label);
const text = r => JSON.stringify(r.toJSON());

test('#485 one credit remaining still affords the whole proposal: maximum additional cost is 0', () => {
  const draft = emptyDraft(), b = interpretQuestion('sum revenue by region', dataFields([])).interpretations[0];
  const { plan, maxAdditionalCredits } = buildAroundPlan(b, draft);
  assert.equal(maxAdditionalCredits, 0);
  assert.ok(maxAdditionalCredits <= 1);
  assert.ok(plan.tiles.every(t => t.status === 'ok'));
});

test('#485 a reader (no author dispatch) is never offered build-around', () => {
  const html = renderToStaticMarkup(createElement(OEntry, { draft: emptyDraft() }));
  assert.ok(!html.includes('Build around this answer'));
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
