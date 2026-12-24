import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { create } from 'react-test-renderer';
import { interpretQuestion } from '@opensight/o-interpreter';
import { ORDER_SALES } from '../scripts/marketing-tour/orders.mjs';
import { compareMembers, extractMembers, monthlyDifferences } from '../build/test/o-followup.js';
import { oVocabulary, prepareOVisual } from '../build/test/o-authoring.js';
import { buildAuthorQuery } from '../build/test/author-query.js';
import { executeFixtureQuery } from '../build/test/fixture-query.js';
import { emptyDraft } from '../build/test/authoring.js';
import { AccessProvider } from '../build/test/access.js';
import { OEntry } from '../build/test/OEntry.js';
import { LiveAuthorVisual } from '../build/test/LiveAuthorVisual.js';

const sales = Object.entries(ORDER_SALES);
const grouped = sales.map(([region, amounts]) => ({ region, value: amounts.reduce((a, b) => a + b) }));
const monthly = sales.flatMap(([region, amounts]) => amounts.map((value, i) =>
  ({ region, month: '2026-' + String(i + 1).padStart(2, '0'), value })));
const members = extractMembers(grouped, 'region', 'value');
const pair = compareMembers(members, 'East', 'West');
const breakdown = rows => monthlyDifferences(rows, 'region', 'month', pair.a, pair.b);

test('#484 Orders sums and signed monthly differences reconcile in calendar order', () => {
  assert.deepEqual(pair, { a: { member: 'East', value: 44000 }, b: { member: 'West', value: 33670 }, difference: 10330 });
  assert.equal(compareMembers(members, 'West', 'East').difference, -10330);
  const result = breakdown(monthly.toReversed());
  assert.equal(result.periods.length, 12);
  assert.deepEqual(result.periods[2], { period: '2026-03', aValue: 2100, bValue: 2820, difference: -720 });
  assert.deepEqual(result.periods[11], { period: '2026-12', aValue: 5890, bValue: 3150, difference: 2740 });
  assert.equal(result.total, 10330);
  assert.equal(result.reconciles, true);
});

test('#542 decimal monthlies that differ only by float rounding reconcile; a real cent-level change does not', () => {
  // Codex repro from the issue: grouped A is computed as 0.1 + 0.2 and B as
  // 0.05 + 0.05, while the monthly rows carry the same amounts separately.
  const groupedRows = [
    { region: 'East', value: 0.1 + 0.2 }, { region: 'West', value: 0.05 + 0.05 },
  ];
  const decimalPair = compareMembers(extractMembers(groupedRows, 'region', 'value'), 'East', 'West');
  const decimalMonthly = [
    { region: 'East', month: '2026-01', value: 0.10 }, { region: 'West', month: '2026-01', value: 0.05 },
    { region: 'East', month: '2026-02', value: 0.20 }, { region: 'West', month: '2026-02', value: 0.05 },
  ];
  const result = monthlyDifferences(decimalMonthly, 'region', 'month', decimalPair.a, decimalPair.b);
  assert.equal(result.reconciles, true);
  // One monthly value a cent higher is a real mismatch, not rounding noise.
  const changed = monthlyDifferences(decimalMonthly.map(row =>
    row.region === 'East' && row.month === '2026-02' ? { ...row, value: 0.21 } : row),
    'region', 'month', decimalPair.a, decimalPair.b);
  assert.equal(changed.reconciles, false);
});

test('#484 missing members, invalid sums and incomplete periods cannot yield a partial comparison', () => {
  assert.deepEqual(compareMembers(members, 'West', 'Unknown'), { problem: 'FOLLOWUP_MEMBER_MISSING' });
  for (const value of [null, undefined, '44000', Infinity, NaN]) {
    assert.deepEqual(extractMembers([{ region: 'East', value }], 'region', 'value'), { problem: 'FOLLOWUP_INCOMPLETE' });
  }
  for (const rows of [[], monthly.slice(1), [...monthly, monthly[0]], [{ region: 'East', value: 1 }, ...monthly]]) {
    assert.deepEqual(breakdown(rows), { problem: 'FOLLOWUP_INCOMPLETE' });
  }
  // The gap alone can still match when both input sums changed.
  const changed = breakdown(monthly.map(row => ({ ...row, value: row.value + 1 })));
  assert.equal(changed.total, 10330);
  assert.equal(changed.reconciles, false);
});

test('#484 prepared grouped and monthly fixture queries use the actual helper and month output keys', () => {
  const base = interpretQuestion('sum revenue by region', oVocabulary()).interpretations[0];
  const run = interpretation => {
    const { visual, calculatedFields } = prepareOVisual(interpretation);
    const { rows, message } = executeFixtureQuery(buildAuthorQuery(visual, calculatedFields));
    assert.ok(rows, message);
    return { visual, rows };
  };
  const { visual, rows } = run(base);
  const values = extractMembers(rows, visual.dimension, visual.measures[0]);
  assert.deepEqual(values, [{ member: 'East', value: 500 }, { member: 'West', value: 400 }]);
  const { a, b } = compareMembers(values, 'East', 'West');
  const table = run({ ...base, dimensions: ['region', 'order_date'], granularity: 'MONTH', suggestedVisualType: 'table' });
  const result = monthlyDifferences(table.rows, table.visual.dimension, table.visual.dateGrain.toLowerCase(), a, b, table.visual.measures[0]);
  assert.equal(result.total, 100);
  assert.equal(result.reconciles, true);
  assert.deepEqual(result.periods[1], { period: '2025-03', aValue: 0, bValue: 50, difference: -50 });
});

const orders = { id: 'orders', name: 'Orders', columns: [
  { name: 'region', type: 'STRING' }, { name: 'revenue', type: 'DECIMAL' }, { name: 'order_date', type: 'DATETIME' },
] };
const response = (query, rows) => ({ rows: rows.map(({ value, ...group }) => ({ ...group, [query.measures[0].fieldId]: value })) });
const text = node => typeof node === 'string' ? node : node.children.map(text).join('');
async function reader(t, { dataset = orders, queryResult, role = 'reader_ai' } = {}) {
  const old = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const calls = [];
  const client = {
    dataset,
    async queryDataset() { calls.push('unexpected dataset query'); throw Error('Dashboard scope required'); },
    async queryO(query, dashboardId, signal) {
      calls.push({ query, dashboardId, signal });
      const rows = query.dimensions.length === 2 ? monthly : grouped;
      return queryResult ? queryResult(query, rows) : response(query, rows);
    },
  };
  const access = { mode: 'hosted', session: { id: 'viewer', namespaceId: 'default', role },
    aiClient: { async getAIStatus() { return { configured: false, state: 'not-configured', mode: 'off' }; },
      async generateO() { calls.push('unexpected generation'); throw Error('AI off'); } } };
  const render = props => createElement(AccessProvider, { access }, createElement(OEntry,
    { draft: { ...emptyDraft(), dataset }, client, dashboardId: 'published', ...props }));
  let renderer;
  await act(async () => { renderer = create(render()); });
  t.after(async () => { await act(async () => renderer.unmount()); globalThis.IS_REACT_ACT_ENVIRONMENT = old; });
  const root = renderer.root;
  const button = label => root.findAllByType('button').find(b => b.props.children === label || b.props['aria-label'] === label);
  const click = async label => { assert.ok(button(label), label); await act(async () => button(label).props.onClick()); };
  const input = () => root.findByProps({ id: 'o-question' });
  const ask = async (value = 'sum revenue by region') => {
    await act(async () => input().props.onChange({ target: { value } }));
    await click('Ask');
  };
  return { root, calls, ask, button, click, input, update: props => act(async () => renderer.update(render(props))),
    panel: () => root.findByProps({ 'aria-label': 'Follow up' }), gap: () => root.findAllByProps({ className: 'o-followup-gap' }).map(text).join('') };
}

test('#484 reader compares the two largest authorized sums and checks a fresh filtered monthly query', async t => {
  const ui = await reader(t);
  await ui.ask('sum revenue by region in 2026');
  assert.match(text(ui.panel()), /Sum of revenue by region · order_date in year 2026/);
  assert.deepEqual(ui.panel().findAllByType('select').map(s => s.props.value), ['East', 'West']);
  await ui.click('How far ahead?');
  assert.match(ui.gap(), /East − West.*44,000 − 33,670 = \+10,330/);
  assert.equal(ui.calls.length, 1);
  await ui.click('Show the gap by month');
  assert.equal(ui.calls.length, 2);
  const [base, next] = ui.calls;
  assert.deepEqual(ui.calls.map(c => c.dashboardId), ['published', 'published']);
  assert.deepEqual(next.query.dimensions, [...base.query.dimensions, { columnName: 'order_date', fieldId: 'order_date', granularity: 'MONTH' }]);
  assert.ok(base.query.filters.length);
  for (const key of ['measures', 'filters', 'calculatedFields']) assert.deepEqual(next.query[key], base.query[key]);
  const [original, breakdown] = ui.root.findAllByType(LiveAuthorVisual);
  assert.equal(original.props.client, breakdown.props.client);
  assert.equal(breakdown.props.visual.kind, 'table');
  const table = ui.panel().findByProps({ 'aria-label': 'Monthly differences' });
  const cells = table.findAllByType('tr').map(row => row.children.map(text));
  assert.deepEqual(cells[3], ['2026-03', '2,100', '2,820', '−720']);
  assert.deepEqual(cells[12], ['2026-12', '5,890', '3,150', '+2,740']);
  assert.deepEqual(cells.at(-1), ['Total', '44,000', '33,670', '+10,330']);
  assert.match(text(ui.panel()), /reconciles/);
  assert.equal(ui.button('Ask').props.disabled, false);
  await ui.click('View rows');
  assert.equal(ui.panel().findByProps({ 'aria-label': 'Grouped result' }).findAllByType('tbody')[0].children.length, 4);
  await ui.click('Start over');
  assert.equal(ui.gap(), '');
  assert.equal(ui.root.findAllByType(LiveAuthorVisual).length, 1);
  assert.equal(ui.panel().findAllByType('table').length, 0);
  assert.ok(ui.button('How far ahead?'));
});

test('#484 a restricted reader only gets the members returned by the scoped query', async t => {
  const ui = await reader(t, { queryResult: query => response(query, grouped.slice(0, 1)) });
  await ui.ask();
  assert.match(text(ui.root), /at least two members/);
  assert.doesNotMatch(text(ui.root), /West|33,670/);
  assert.equal(ui.button('How far ahead?'), undefined);
  assert.equal(ui.calls.length, 1);
  assert.equal(ui.calls[0].dashboardId, 'published');
});

test('#484 Top N chooses members without truncating their monthly series', async t => {
  const ui = await reader(t, { queryResult: query => executeFixtureQuery(query) });
  await ui.ask('sum revenue by region in 2025 top 2');
  await ui.click('How far ahead?');
  await ui.click('Show the gap by month');
  assert.match(text(ui.panel()), /reconciles/);
  const [base, next] = ui.calls;
  assert.deepEqual(next.query.filters, [base.query.filters[0], { columnName: 'region', values: ['East', 'West'] }]);
  assert.equal(ui.panel().findByProps({ 'aria-label': 'Monthly differences' }).findAllByType('tbody')[0].children.length, 3);
});

test('#484 date groups, multiple groups and incomplete base sums offer no comparison', async t => {
  const ui = await reader(t, { queryResult: query => response(query, [grouped[0], { region: 'West', value: null }]) });
  for (const question of ['sum revenue per month', 'sum revenue by region and order_date table', 'sum revenue by region']) {
    await ui.ask(question);
    assert.equal(ui.button('How far ahead?'), undefined);
  }
  assert.match(text(ui.root), /grouped result is incomplete/);
});

test('#484 selections, edits, repeat submissions and dashboard changes invalidate comparisons', async t => {
  const ui = await reader(t, { queryResult: query => response(query, grouped.slice(0, 3)) });
  await ui.ask('sum revenue by region in 2026');
  const selects = () => ui.panel().findAllByType('select');
  assert.deepEqual(selects()[0].findAllByType('option').map(text), ['East', 'North', 'South']);
  await ui.click('How far ahead?');
  await act(async () => selects()[0].props.onChange({ target: { value: 'South' } }));
  assert.equal(ui.gap(), '');
  await ui.click('How far ahead?');
  assert.match(ui.gap(), /South − North.*−6,060/);
  await ui.click('Start over');
  assert.deepEqual(selects().map(s => s.props.value), ['East', 'North']);
  await ui.click('How far ahead?');
  await ui.click('Remove filter order_date');
  assert.equal(ui.gap(), '');
  assert.deepEqual(ui.calls[1].query.filters, []);
  await ui.click('How far ahead?');
  await ui.click('Ask');
  assert.equal(ui.gap(), '');
  assert.equal(ui.calls.length, 3);
  await ui.click('How far ahead?');
  await ui.update({ dashboardContext: 'new filter' });
  assert.equal(ui.gap(), '');
  assert.equal(ui.button('How far ahead?'), undefined);
  assert.ok(ui.input());
});

test('#484 a new question cancels the breakdown and ignores a late result', async t => {
  const pending = Promise.withResolvers();
  const ui = await reader(t, { queryResult: (query, rows) => rows === monthly ? pending.promise : response(query, rows) });
  await ui.ask();
  await ui.click('How far ahead?');
  await ui.click('Show the gap by month');
  await ui.ask('average revenue by region');
  assert.equal(ui.calls[1].signal.aborted, true);
  await act(async () => pending.resolve(response(ui.calls[1].query, monthly)));
  assert.equal(ui.gap(), '');
  assert.equal(ui.button('How far ahead?'), undefined);
  assert.equal(ui.root.findAllByType(LiveAuthorVisual).length, 1);
});

test('#484 after access narrows, Start over reauthorizes the base query before offering member choices', async t => {
  let restricted = false;
  const ui = await reader(t, { queryResult(query, rows) {
    return response(query, restricted ? rows.filter(r => r.region === 'East') : rows);
  } });
  await ui.ask();
  await ui.click('How far ahead?');
  restricted = true;
  await ui.click('Show the gap by month');
  assert.equal(ui.panel().findAllByType('select').length, 0);
  assert.equal(ui.gap(), '');
  await ui.click('Start over');
  assert.equal(ui.calls.length, 3);
  assert.deepEqual(ui.calls[2].query, ui.calls[0].query);
  assert.equal(ui.calls[2].dashboardId, 'published');
  assert.equal(ui.button('How far ahead?'), undefined);
  assert.match(text(ui.root), /at least two members/);
  assert.doesNotMatch(text(ui.root), /West/);
});

for (const problem of ['denied', 'empty', 'incomplete', 'changed totals']) test(`#484 ${problem} monthly result prompts a fresh question without a stale gap`, async t => {
  const ui = await reader(t, { queryResult(query, rows) {
    if (rows !== monthly) return response(query, rows);
    if (problem === 'denied') throw Error('ACCESS_DENIED');
    return response(query, problem === 'empty' ? [] : problem === 'incomplete' ? rows.slice(1) : rows.filter(r => r.month !== '2026-01'));
  } });
  await ui.ask();
  await ui.click('How far ahead?');
  await ui.click('Show the gap by month');
  assert.match(text(ui.panel()), /ask again/);
  assert.equal(ui.gap(), '');
  assert.equal(ui.root.findAllByProps({ 'aria-label': 'Monthly differences' }).length, 0);
});

test('#484 the monthly publication must match the governed sum that executed', async t => {
  const metric = { name: 'Net sales', id: 'net', version: 1, defaultAggregation: 'SUM', expression: '{revenue}', synonyms: [],
    format: { style: 'number', decimalPlaces: 0 }, description: '' };
  const ui = await reader(t, { dataset: { ...orders, metrics: [metric] }, queryResult: (query, rows) =>
    ({ ...response(query, rows), metrics: [{ ...metric, version: rows === monthly ? 2 : 1 }] }) });
  await ui.ask('sum Net sales by region');
  await ui.click('How far ahead?');
  assert.match(ui.gap(), /10,330/);
  await ui.click('Show the gap by month');
  assert.equal(ui.gap(), '');
  assert.match(text(ui.panel()), /metric version changed/);
});

test('#484 no monthly option without a date', async t => {
  const ui = await reader(t, { dataset: { ...orders, columns: orders.columns.slice(0, 2) } });
  await ui.ask();
  await ui.click('How far ahead?');
  assert.equal(ui.button('Show the gap by month'), undefined);
});

test('#484 no AI Assistant for a reader without AI access', async t => {
  const restricted = await reader(t, { role: 'reader' });
  assert.equal(restricted.button('Ask'), undefined);
  assert.deepEqual(restricted.calls, []);
});
