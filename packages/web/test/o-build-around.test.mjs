import test from 'node:test';
import assert from 'node:assert/strict';
import { interpretQuestion } from '@opensight/o-interpreter';
import { activeSheet, authorReducer, dataFields, emptyDraft, validateDraft } from '../build/test/authoring.js';
import { createAuthorHistory, authorHistoryReducer } from '../build/test/author-history.js';
import { exportBundle, importBundle } from '../build/test/bundle-authoring.js';
import { oPlanItems } from '../build/test/o-dashboard.js';
import { buildAroundPlan, proposeBuildAround } from '../build/test/o-build-around.js';

const base = (q, draft = emptyDraft()) => interpretQuestion(q, dataFields(draft.calculatedFields, draft.dataset)).interpretations[0];
const restrictedDraft = columns => ({ ...emptyDraft(), dataset: { id: 'restricted', name: 'Restricted sales', columns } });

test('#485 proposals are complementary only: total, monthly trend and the other categorical breakdown', () => {
  const draft = emptyDraft(), b = base('sum revenue by region', draft), { candidates, omissions } = proposeBuildAround(b, draft);
  assert.deepEqual(omissions, []);
  assert.deepEqual(candidates.map(c => c.kind), ['total', 'trend', 'breakdown']);
  const [total, trend, breakdown] = candidates.map(c => c.interpretation);
  assert.deepEqual([total.dimensions, total.suggestedVisualType, total.measure, total.aggregation], [[], 'kpi', 'revenue', 'SUM']);
  assert.deepEqual([trend.dimensions, trend.granularity, trend.suggestedVisualType], [['order_date'], 'MONTH', 'line']);
  assert.deepEqual([breakdown.dimensions, breakdown.suggestedVisualType], [['category'], 'bar']);
});

test('#485 a manually edited answer is honored exactly: aggregation, filters and visual choice carry into every tile', () => {
  const draft = emptyDraft();
  const edited = { ...base('sum revenue by region', draft), aggregation: 'AVG', filters: [{ field: 'category', operator: 'equals', value: 'Hardware' }] };
  edited.explanation = 'avg revenue by region; category is Hardware';
  const { plan, maxAdditionalCredits } = buildAroundPlan(edited, draft);
  assert.equal(maxAdditionalCredits, 0);
  assert.equal(plan.tiles.length, 4);
  assert.deepEqual(plan.tiles[0].interpretation, edited);
  for (const tile of plan.tiles) {
    assert.equal(tile.interpretation.aggregation, 'AVG');
    assert.deepEqual(tile.interpretation.filters, edited.filters);
    assert.equal(tile.status, 'ok');
  }
  // The pinned-category filter is flagged for the category breakdown, never silently dropped.
  const { warnings } = buildAroundPlan(edited, draft);
  assert.ok(warnings.some(w => /pins category to Hardware/.test(w)));
});

test('#485 restricted dataset omits unsupported views with reasons and still commits a partial proposal', () => {
  const draft = restrictedDraft([
    { name: 'region', type: 'STRING' }, { name: 'revenue', type: 'DECIMAL' },
  ]);
  const b = base('sum revenue by region', draft), { candidates, omissions } = proposeBuildAround(b, draft);
  assert.deepEqual(candidates.map(c => c.kind), ['total']);
  assert.deepEqual(omissions.map(o => o.kind), ['trend', 'breakdown']);
  assert.match(omissions[0].reason, /No date field/);
  assert.match(omissions[1].reason, /No other categorical field/);
  const { plan } = buildAroundPlan(b, draft), items = oPlanItems(plan, draft);
  assert.equal(items.length, 2); // reviewed chart + total only
  const next = authorReducer(draft, { type: 'o-add-many', target: { kind: 'new-sheet', name: plan.sheetTitle }, items });
  validateDraft(next); assert.equal(activeSheet(next).visuals.length, 2);
});

test('#485 a tile that cannot prepare stays explicit and the healthy tiles still commit (partial proposal)', () => {
  const draft = emptyDraft(), b = base('sum revenue by region', draft), { plan } = buildAroundPlan(b, draft);
  plan.tiles[2].interpretation = { ...plan.tiles[2].interpretation, suggestedVisualType: 'kpi' }; // KPI with a grouping: invalid
  const items = oPlanItems(plan, draft);
  assert.equal(plan.tiles.length, 4);
  assert.equal(items.length, 3);
  const next = authorReducer(draft, { type: 'o-add-many', target: { kind: 'new-sheet', name: plan.sheetTitle }, items });
  validateDraft(next); assert.equal(activeSheet(next).visuals.length, 3);
});

test('#485 commit is one undo, the reviewed chart appears once with the edited interpretation, and the sheet survives save/reopen', () => {
  const draft = emptyDraft();
  const edited = { ...base('sum revenue by region', draft), aggregation: 'AVG' };
  const { plan } = buildAroundPlan(edited, draft), items = oPlanItems(plan, draft);
  const history = authorHistoryReducer(createAuthorHistory(draft), { type: 'o-add-many', target: { kind: 'new-sheet', name: plan.sheetTitle }, items });
  assert.equal(history.undo.length, 1);
  assert.deepEqual(authorHistoryReducer(history, { type: 'undo' }).draft, draft);
  const sheet = activeSheet(history.draft);
  assert.equal(sheet.visuals.length, 4);
  const reviewed = sheet.visuals.filter(v => v.o?.interpretation && JSON.stringify(v.o.interpretation) === JSON.stringify(edited));
  assert.equal(reviewed.length, 1);
  const reopened = importBundle(exportBundle(history.draft));
  validateDraft(reopened);
  const reopenedSheet = reopened.sheets.find(s => s.visuals.length === 4);
  assert.ok(reopenedSheet);
  assert.deepEqual(reopenedSheet.visuals.map(v => v.o?.interpretation), sheet.visuals.map(v => v.o?.interpretation));
});

test('#485 duplicate views are omitted, never proposed twice', () => {
  const draft = emptyDraft(), b = base('sum revenue by order_date per month', draft);
  const { candidates, omissions } = proposeBuildAround(b, draft);
  assert.ok(omissions.some(o => o.kind === 'trend' && /Same as the reviewed chart/.test(o.reason)));
  assert.ok(!candidates.some(c => c.kind === 'trend'));
  // A visual-type change alone is not a new view: a monthly bar chart does
  // not get a monthly line chart with identical grouping and values.
  const bar = { ...b, suggestedVisualType: 'bar' };
  assert.ok(proposeBuildAround(bar, draft).omissions.some(o => o.kind === 'trend'));
});

test('#485 a Top N reviewed chart flags the broader complementary scope before committing', () => {
  const draft = emptyDraft(), b = base('sum revenue by region top 1', draft);
  assert.equal(b.topN, 1);
  const { candidates } = proposeBuildAround(b, draft);
  assert.ok(candidates.length > 0);
  assert.ok(candidates.every(c => c.warnings.some(w => /limited to the top 1; this view covers every member/.test(w))));
});

test('#485 a filter on a calculated field is not warned as missing from the dataset', () => {
  const draft = { ...emptyDraft(), calculatedFields: [{ name: 'Sector', role: 'dimension', expression: '{category}' }] };
  const b = { ...base('sum revenue by region', draft), filters: [{ field: 'Sector', operator: 'equals', value: 'Hardware' }] };
  const { candidates } = proposeBuildAround(b, draft);
  assert.ok(!candidates.some(c => c.warnings.some(w => /Sector is not in the current dataset/.test(w))));
});
