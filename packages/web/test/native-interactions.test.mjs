import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement, useReducer } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { create } from 'react-test-renderer';
import { AuthorCanvas } from '../build/test/Author.js';
import { authorReducer, emptyDraft } from '../build/test/authoring.js';
import { EmbedVisualCard } from '../build/test/EmbedVisualCard.js';
import { VisualActionMenu } from '../build/test/VisualActionMenu.js';
import { VisualCard } from '../build/test/VisualCard.js';
import { EChartsVisual } from '../build/test/EChartsVisual.js';
import { NativePlot, NativeVisual } from '../build/test/native-renderer.js';
import { visibleChart } from '../build/test/native-chart.js';
import { cartesianLayout } from '../build/test/native-layout.js';
import { coveredRange } from '../build/test/native-brush.js';
import { RendererContext, resolveRenderer } from '../build/test/renderer.js';
import { rowSelection, brushSelection, supportsPointSelection } from '../build/test/visual-selection.js';
import { dim, input, measure } from './extra-input.mjs';

const rows = [
  { group: 'A', region: 'West', a: 10, b: 500 },
  { group: 'B', region: 'East', a: 25, b: 900 },
  { group: 'C', region: 'West', a: 15, b: 300 },
  { group: 'D', region: 'East', a: 30, b: 600 },
];
const config = source => Object.values(source.definition)[0].chartConfiguration;
function visual(kind, { facets = false, data = rows } = {}) {
  const source = ['line', 'bar', 'pie'].includes(kind) ? {
    source: 'bundle', path: '$.test', bindings: {}, rows: data,
    definition: { [kind + 'ChartVisual']: { visualId: kind, chartConfiguration: {
      fieldWells: { [kind + 'ChartAggregatedFieldWells']: {
        category: [dim('group')], values: (kind === 'pie' ? ['a'] : ['a', 'b']).map(measure),
      } },
    } } },
  } : input(kind, data);
  if (facets) Object.values(config(source).fieldWells)[0].smallMultiples = [dim('region')];
  return { ...source, id: kind, placement: { column: 0, columns: 36, row: 0, rows: 6 } };
}

const size = { width: 660, height: 320 };
const renderer = resolveRenderer('native');
const compile = source => renderer.compile({ ...source, selectRows: true });
const click = node => act(() => node.props.onClick({ stopPropagation() {} }));
const legend = (root, name) => root.findByProps({ role: 'button', 'aria-label': name });
const point = (root, index, series = 0) => root.find(node =>
  node.type !== 'rect' && node.props['data-point'] === index && node.props['data-series'] === series);
const band = (root, index) => root.findByProps({ 'data-hit': index });
const panel = (root, i) => root.findByProps({ 'data-panel': i });
const brush = root => root.find(node => node.type === 'g' && !!node.props.onPointerDown);

async function mount(t, child) {
  const { IS_REACT_ACT_ENVIRONMENT, ResizeObserver } = globalThis;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  let view;
  t.after(async () => {
    await act(() => view?.unmount());
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT, ResizeObserver });
  });
  await act(() => {
    view = create(createElement(RendererContext.Provider, { value: 'native' }, child), {
      createNodeMock: element => element.props.className === 'chart' ? { clientWidth: size.width, clientHeight: size.height } : null,
    });
  });
  assert.ok(view.root.findAllByType(NativePlot).length);
  assert.equal(view.root.findAllByType(EChartsVisual).length, 0);
  return view.root;
}

test('#498 native legend toggles redraw marks, stacks and scales without changing compiled data', async t => {
  const result = compile(visual('bar'));
  const element = result.renderChart({});
  const { chart } = element.props;
  const before = JSON.stringify(result.compiled);
  const root = await mount(t, element);
  const bars = () => root.findAll(node => node.type === 'rect' && node.props.rx !== undefined);
  const max = plot => cartesianLayout(plot, size.width, size.height).ticks.at(-1).value;
  const highest = plot => root.findAllByType('text').some(node => node.children.join('') === max(plot).toLocaleString('en-US'));
  const visible = visibleChart(chart, new Set(['b']));
  assert.ok(max(chart) >= 900 && max(visible) < 100);
  assert.ok(highest(chart));
  assert.equal(bars().length, 8);
  await click(legend(root, 'b'));
  assert.equal(legend(root, 'b').props['aria-pressed'], false);
  assert.ok(legend(root, 'b').props.opacity < 1);
  assert.ok(highest(visible) && !highest(chart));
  assert.deepEqual(bars().map(node => node.props.fill), Array(4).fill(chart.series[0].color));
  await click(legend(root, 'a'));
  assert.equal(bars().length, 0);
  await act(() => legend(root, 'a').props.onKeyDown({ key: ' ', preventDefault() {} }));
  await click(legend(root, 'b'));
  assert.equal(bars().length, 8);
  assert.ok(highest(chart));
  assert.equal(JSON.stringify(result.compiled), before);
  assert.equal(chart.series.length, 2);
  const percent = compile(input('bar100')).renderChart({}).props.chart;
  const layout = cartesianLayout(visibleChart(percent, new Set(['a'])), size.width, size.height);
  assert.deepEqual(layout.data[0][0], { base: 0, tip: 75 });
  assert.equal(layout.ticks.at(-1).value, 100);
});

test('#498 pie legends preserve source indexes, recompute shares and restore even the last slice', async t => {
  const result = compile(visual('pie', { data: rows.slice(0, 2) }));
  const selected = [];
  const root = await mount(t, result.renderChart({ onResultSelect: row => selected.push(row) }));
  const slices = () => root.findAllByType('path');
  assert.equal(slices().length, 2);
  await click(legend(root, 'A'));
  assert.equal(slices().length, 1);
  assert.equal(slices()[0].props['data-point'], 1);
  assert.ok(root.findAllByType('text').some(node => node.children.join('') === '100%'));
  await click(slices()[0]);
  await click(legend(root, 'B'));
  assert.equal(slices().length, 0);
  await click(legend(root, 'A'));
  await click(legend(root, 'B'));
  assert.equal(slices().length, 2);
  assert.deepEqual(selected, [rows[1]]);
});

test('#498 shared facet legend hides the combo bar in every panel without turning a line into a bar', async t => {
  const result = compile(visual('combo', { facets: true }));
  const indexes = [], received = [];
  const resultRow = result.compiled.resultRow;
  result.compiled.resultRow = (i, j) => { indexes.push([i, j]); return resultRow(i, j); };
  const root = await mount(t, result.renderChart({ onResultSelect: (row, compiled) => received.push([row, compiled]) }));
  await click(legend(root, 'a'));
  for (const i of [0, 1]) {
    assert.equal(panel(root, i).findAllByType('path').length, 1);
    assert.equal(panel(root, i).findAllByProps({ 'data-series': 0 }).length, 0);
    await click(point(panel(root, i), 1, 1));
  }
  assert.deepEqual(indexes, [[1, 1], [1, 3]]);
  assert.deepEqual(received, [[rows[2], result.compiled], [rows[3], result.compiled]]);
});

test('#498 shared pie legend toggles a category wherever it occurs, and color keys stay passive', async t => {
  const data = rows.map((r, i) => i === 1 ? { ...r, group: 'A' } : r);
  const root = await mount(t, compile(visual('pie', { facets: true, data })).renderChart({}));
  await click(legend(root, 'A'));
  assert.deepEqual([0, 1].map(i => panel(root, i).findAllByType('path').length), [1, 1]);
  await click(legend(root, 'A'));
  assert.deepEqual([0, 1].map(i => panel(root, i).findAllByType('path').length), [2, 2]);
  for (const kind of ['filledMap', 'heatmap']) {
    const { props } = compile(input(kind)).renderChart({});
    assert.doesNotMatch(renderToStaticMarkup(createElement(NativePlot, { ...props, ...size })), /role="button"/);
  }
});

test('#498 native click selection matches rowSelection with tooltips disabled and interleaved facets', async t => {
  const source = visual('line', { facets: true });
  config(source).tooltip = { tooltipVisibility: 'HIDDEN' };
  const result = compile(source);
  const selections = [];
  const interaction = { onSelect: value => selections.push(value) };
  assert.equal(result.rendererUsed, 'native');
  const root = await mount(t, result.renderChart({ interaction }));
  assert.equal(result.compiled.model.tooltip, false);
  assert.equal(band(panel(root, 1), 0).props.onPointerEnter, undefined);
  await click(band(panel(root, 1), 0));
  await click(point(panel(root, 0), 1, 1));
  assert.deepEqual(selections, [rowSelection(result.compiled, 1), rowSelection(result.compiled, 2)]);
});

test('#498 click selection leaves hover, keyboard navigation and Escape independent', async t => {
  const selections = [];
  const result = compile(visual('line'));
  const root = await mount(t, result.renderChart({ interaction: { onSelect: value => selections.push(value) } }));
  const key = key => act(() => root.findByType('svg').props.onKeyDown({ key }));
  const title = () => root.findByProps({ role: 'tooltip' }).findByType('strong').children.join('');
  await act(() => band(root, 2).props.onPointerEnter());
  assert.equal(title(), 'C');
  const keyHeight = legend(root, 'a').findByType('rect').props.height;
  assert.ok(root.findByProps({ role: 'tooltip' }).props.style.top > keyHeight);
  await click(band(root, 2));
  assert.equal(title(), 'C');
  await key('ArrowRight');
  assert.equal(title(), 'D');
  await key('ArrowLeft');
  assert.equal(title(), 'C');
  await key('Escape');
  assert.equal(root.findAllByProps({ role: 'tooltip' }).length, 0);
  assert.deepEqual(selections, [rowSelection(result.compiled, 2)]);
});

test('#498 excluded kinds have no selectable marks or brush handlers', async t => {
  const excluded = ['wordCloud', 'histogram', 'box', 'treemap', 'filledMap', 'sankey'];
  for (const kind of excluded) assert.equal(supportsPointSelection(kind), false);
  assert.equal(compile(input('wordCloud')).rendererUsed, 'echarts');
  const root = await mount(t, createElement('div', {}, ...excluded.slice(1).map(kind =>
    createElement('section', { key: kind }, compile(input(kind)).renderChart({
      interaction: { onSelect: assert.fail, brush: true },
    })))));
  assert.equal(root.findAllByType(NativePlot).length, 5);
  assert.equal(root.findAll(node => !!node.props.onPointerDown || node.props['data-point'] !== undefined).length, 0);
  for (const mark of root.findAll(node => node.props['data-hit'] !== undefined)) assert.equal(mark.props.onClick, undefined);
});

test('#498 native result selection resolves the original series for a late callback and ignores missing rows', async t => {
  const result = renderer.compile(visual('line'));
  const calls = [], received = [];
  const element = result.renderChart({ onResultSelect: (row, compiled) => received.push([row, compiled]),
    interaction: { onSelect: assert.fail } });
  assert.equal(result.rendererUsed, 'native');
  assert.equal(element.type, NativeVisual);
  const { compiled } = element.props;
  const original = compiled.resultRow;
  compiled.resultRow = (i, j) => { calls.push([i, j]); return i === 2 ? undefined : original(i, j); };
  const root = await mount(t, element);
  assert.equal(band(root, 0).props.onClick, undefined, 'blank space cannot identify one of two series');
  await click(point(root, 1, 1));
  await click(point(root, 2, 0));
  assert.deepEqual(calls, [[1, 1], [2, 0]]);
  assert.deepEqual(received, [[original(1, 1), compiled]]);
});

test('#498 a native embed click projects the correct facet to host selection and custom actions', async t => {
  const visualSource = { ...visual('line', { facets: true }), contextColumns: { group: 'group', region: 'region', amount: 'b' } };
  const received = [];
  const events = { emit: event => received.push(event), customActions: [
    { id: 'total', label: 'Use amount', columns: ['amount'] },
    { id: 'missing', label: 'Unmapped', columns: ['b'] },
  ] };
  const root = await mount(t, createElement(EmbedVisualCard, { visual: visualSource, events }));
  await click(point(panel(root, 1), 1, 1));
  await click(root.findByProps({ 'aria-label': 'Run action' }));
  await click(root.findByProps({ role: 'menuitem' }));
  assert.deepEqual(received, [
    { type: 'selection', visualId: 'line', values: { group: 'D', region: 'East' } },
    { type: 'customAction', visualId: 'line', actionId: 'total', values: { amount: 600 } },
  ]);
});

async function mountSelectionEmbed(t, source) {
  const received = [];
  const events = { emit: event => received.push(event), customActions: [
    { id: 'amount', label: 'Use amount', columns: ['amount'] },
  ] };
  const visual = { ...source, contextColumns: { group: 'group', column: 'column', amount: 'a' } };
  const root = await mount(t, createElement(EmbedVisualCard, { visual, events }));
  const plot = root.findByType(NativePlot);
  const key = key => act(() => plot.findByType('svg').props.onKeyDown({ key }));
  function expectRow(row) {
    assert.equal(root.findByType(VisualActionMenu).props.selection, row);
    const { group, column } = row;
    assert.deepEqual(received.splice(0), [
      { type: 'selection', visualId: source.id, values: column === undefined ? { group } : { group, column } },
    ]);
  }
  return { plot, key, expectRow, received };
}

for (const kind of ['radar', 'waterfall']) {
  test(`#569 embedded native ${kind} clicks and keyboard selections use the original sorted rows`, async t => {
    const data = [{ group: 'B', a: 20 }, { group: 'A', a: 10 }];
    const source = visual(kind, { data });
    config(source).sortConfiguration = { categorySort: [{ fieldSort: { fieldId: 'group', direction: 'ASC' } }] };
    const { plot, key, expectRow, received } = await mountSelectionEmbed(t, source);
    const targets = plot.findAll(node => node.props['data-point'] !== undefined);
    // Waterfall deltas have a bar and a wider hit band. The total has neither target.
    const expected = kind === 'radar' ? [1, 0] : [1, 0, 1, 0];
    assert.equal(targets.length, expected.length);
    for (const [i, target] of targets.entries()) {
      await click(target);
      expectRow(data[expected[i]]);
    }
    await key('Home');
    await key('Enter');
    expectRow(data[1]);
    await key('ArrowRight');
    await key(' ');
    expectRow(data[0]);
    if (kind === 'waterfall') {
      await key('End');
      assert.doesNotMatch(plot.findByType('desc').children.join(''), /Enter or Space selects/);
      await key('Enter');
      await key(' ');
      assert.deepEqual(received, []);
      assert.equal(band(plot, 2).props.onClick, undefined);
    }
  });
}

test('#569 embedded radar vertices distinguish color groups sharing an axis', async t => {
  const data = [
    { group: 'A', column: 'West', a: 1 }, { group: 'B', column: 'East', a: 2 },
    { group: 'A', column: 'East', a: 3 },
  ];
  const source = visual('radar', { data });
  Object.values(config(source).fieldWells)[0].color = [dim('column')];
  const { plot, key, expectRow, received } = await mountSelectionEmbed(t, source);
  await key('Home');
  await key('Enter');
  assert.deepEqual(received, [], 'a shared axis alone is ambiguous');
  await click(point(plot, 2, 1));
  expectRow(data[2]);
  await key('End');
  await key(' ');
  expectRow(data[1]);
});

test('#569 embedded waterfall breakdowns select only deltas, skipping subtotals and Other', async t => {
  const data = [
    { group: 'Start', column: 'A', a: 10 }, { group: 'Start', column: 'B', a: 40 },
    { group: 'Change', column: 'B', a: 20 }, { group: 'Change', column: 'A', a: -5 },
  ];
  const source = visual('waterfall', { data });
  Object.values(config(source).fieldWells)[0].breakdowns = [dim('column')];
  config(source).sortConfiguration = { breakdownItemsLimit: { itemsLimit: 1, otherCategories: 'INCLUDE' } };
  config(source).tooltip = { selectedTooltipType: 'DETAILED' };
  const { plot, key, expectRow, received } = await mountSelectionEmbed(t, source);
  const bars = plot.findAllByProps({ role: 'img' });
  assert.equal(bars.length, 4);
  for (const i of [0, 2, 3]) {
    for (const target of [bars[i], band(plot, i)]) {
      assert.equal(target.props.onClick, undefined);
      assert.equal(target.props['data-point'], undefined);
      assert.equal(target.props.cursor, undefined);
    }
  }
  await click(bars[1]);
  expectRow(data[3]);
  for (const [i, nav] of ['Home', 'ArrowRight', 'ArrowRight', 'End'].entries()) {
    await key(nav);
    await key('Enter');
    if (i === 1) expectRow(data[3]);
    else assert.deepEqual(received, []);
  }
});

test('#569 an embedded waterfall with only a subtotal never offers a selection', async t => {
  const source = visual('waterfall', { data: [{ group: 'Start', column: 'A', a: 10 }] });
  Object.values(config(source).fieldWells)[0].breakdowns = [dim('column')];
  const { plot, key, received } = await mountSelectionEmbed(t, source);
  assert.equal(plot.findAll(node => node.props['data-point'] !== undefined).length, 0);
  assert.doesNotMatch(plot.findByType('desc').children.join(''), /Enter or Space selects/);
  await key('Home');
  await key('Enter');
  await key(' ');
  assert.deepEqual(received, []);
});

test('#498 transformed data selects real radar vertices and waterfall deltas only', async t => {
  const radar = input('radar', [
    { group: 'A', column: 'West', a: 1 }, { group: 'B', column: 'East', a: 2 },
    { group: 'A', column: 'East', a: 3 },
  ]);
  Object.values(config(radar).fieldWells)[0].color = [dim('column')];
  const waterfall = input('waterfall', [
    { group: 'Start', column: 'A', a: 10 }, { group: 'Start', column: 'B', a: 40 },
    { group: 'Change', column: 'A', a: 20 },
  ]);
  Object.values(config(waterfall).fieldWells)[0].breakdowns = [dim('column')];
  const values = [], props = { interaction: { onSelect: selection => values.push(selection.values) } };
  const basic = compile(waterfall);
  assert.equal(basic.compiled.option.series[1].data[1].sourceRowIndex, undefined);
  const root = await mount(t, createElement('div', {}, compile(radar).renderChart(props), basic.renderChart(props)));
  const [polygon, bars] = root.findAllByType(NativePlot);
  await click(point(polygon, 2, 1));
  assert.equal(band(bars, 0).props.onClick, undefined);
  await click(band(bars, 1));
  assert.equal(band(bars, 2).props.onClick, undefined);
  assert.deepEqual(values, [{ group: 'A', column: 'East' }, { group: 'Change' }]);
});

test('#498 native clicks drill and filter other visuals in the author canvas', async t => {
  const { window } = globalThis;
  globalThis.window = { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) };
  t.after(() => { globalThis.window = window; });
  let draft = authorReducer(emptyDraft(), { type: 'add', kind: 'bar' });
  draft = authorReducer(draft, { type: 'filter-actions', actions: [{ id: 'filter', name: 'Filter', sourceField: 'region', targets: 'all', mappings: {} }] });
  draft = authorReducer(draft, { type: 'add', kind: 'bar' });
  draft = authorReducer(draft, { type: 'add', kind: 'bar' });
  draft = authorReducer(draft, { type: 'hierarchy', hierarchy: { id: 'dates', name: 'Order date',
    levels: ['YEAR', 'QUARTER', 'MONTH'].map(granularity => ({ columnName: 'order_date', granularity })) } });
  function Canvas() {
    const [state, dispatch] = useReducer(authorReducer, draft);
    return createElement(AuthorCanvas, { draft: state, dispatch });
  }
  const root = await mount(t, createElement(Canvas));
  const card = i => root.findAllByType(VisualCard)[i];
  const west = card(0).props.visual.rows.findIndex(row => row.region === 'West');
  await click(point(card(0), west));
  assert.deepEqual(card(1).props.visual.rows, [{ region: 'West', revenue: 400 }]);
  await click(point(card(0), west));
  assert.equal(card(1).props.visual.rows.length, 2);
  assert.deepEqual(card(2).props.visual.rows, [{ year: '2025', revenue: 900 }]);
  await click(root.findAllByType('button').find(button => button.props.children === 'Drill down'));
  await click(point(card(2), 0));
  assert.deepEqual(card(2).props.visual.rows, [{ quarter: '2025-Q1', revenue: 650 }, { quarter: '2025-Q2', revenue: 250 }]);
});

// Mock a translated, scaled SVG viewport. Dispatch the handlers on the
// actual rendered group, including pointer capture and the following click.
function pointer(root, horizontal = false) {
  const captured = [];
  const target = { closest: () => ({ setPointerCapture: id => captured.push(id) }) };
  const currentTarget = { getScreenCTM: () => ({
    a: 2, b: 0, c: 0, d: 2,
    inverse: () => ({ a: 0.5, b: 0, c: 0, d: 0.5, e: -12, f: -24 }),
  }) };
  const send = (name, pos, pointerId = 1) => act(() => brush(root).props[name]({
    target, currentTarget, pointerId, button: 0, isPrimary: true,
    clientX: horizontal ? 99 : (pos + 12) * 2, clientY: horizontal ? (pos + 24) * 2 : 99,
  }));
  return { captured, send };
}

test('#498 native cartesian brush selects covered centers in both directions and suppresses the resulting click', async t => {
  const result = compile(visual('line'));
  const selected = [];
  const root = await mount(t, result.renderChart({ interaction: { brush: true, onSelect: value => selected.push(value), onClear: assert.fail } }));
  const layout = cartesianLayout(root.findByType(NativePlot).props.chart, size.width, size.height);
  const { bands } = layout;
  const { send, captured } = pointer(root);
  const overlay = () => root.findAllByProps({ 'data-brush': '' });
  for (const [a, b] of [[1, 3], [3, 1]]) {
    const start = bands[a].center, end = bands[b].center;
    assert.deepEqual(coveredRange(bands, start, end), [1, 3]);
    await send('onPointerDown', start);
    await send('onPointerMove', end, 2);
    assert.equal(overlay().length, 0);
    await send('onPointerMove', end);
    assert.equal(overlay()[0].props.width, Math.abs(end - start));
    assert.equal(overlay()[0].props.height, layout.bottom - layout.top);
    await send('onPointerUp', end);
    assert.equal(overlay().length, 0);
    await send('onLostPointerCapture', end);
    let stopped = false;
    brush(root).props.onClickCapture({ stopPropagation: () => { stopped = true; } });
    assert.equal(stopped, true);
  }
  assert.deepEqual(captured, [1, 1]);
  assert.deepEqual(selected, [brushSelection(result.compiled, [1, 3]), brushSelection(result.compiled, [3, 1])]);
});

test('#498 a click does not brush, empty and interrupted brushes clear exactly once', async t => {
  const result = compile(visual('line'));
  const selected = [];
  const root = await mount(t, result.renderChart({ interaction: {
    brush: true, onSelect: value => selected.push(value), onClear: () => selected.push('clear'),
  } }));
  const { bands } = cartesianLayout(root.findByType(NativePlot).props.chart, size.width, size.height);
  const { send } = pointer(root);
  const start = bands[0].center + 15, end = bands[1].center - 15;
  await send('onPointerDown', start);
  await send('onPointerUp', end);
  for (const interruption of ['onPointerCancel', 'onLostPointerCapture']) {
    await send('onPointerDown', start);
    await send('onPointerMove', bands[2].center);
    await send(interruption, end);
    await send('onPointerUp', end);
  }
  await send('onPointerDown', start);
  await send('onPointerUp', start);
  brush(root).props.onClickCapture({ stopPropagation: assert.fail });
  assert.deepEqual(selected, ['clear', 'clear', 'clear']);
  await click(band(root, 0));
  assert.deepEqual(selected.at(-1), rowSelection(result.compiled, 0));
});

test('#498 horizontal brush uses only that facet’s category axis and row order', async t => {
  const source = visual('bar', { facets: true });
  config(source).orientation = 'HORIZONTAL';
  const result = compile(source);
  const selected = [];
  const root = await mount(t, result.renderChart({ interaction: { brush: true, onSelect: value => selected.push(value) } }));
  const east = panel(root, 1);
  const { send } = pointer(east, true);
  const a = band(east, 0).props, b = band(east, 1).props;
  await send('onPointerDown', a.y);
  await send('onPointerMove', b.y + b.height);
  assert.equal(east.findByProps({ 'data-brush': '' }).props.width, a.width);
  await send('onPointerUp', b.y + b.height);
  assert.deepEqual(selected, [{ values: { group: 'B' }, range: ['B', 'D'] }]);
});

test('#498 no brush without opt-in or on non-category plots', async t => {
  const plots = ['line', 'pie', 'pointMap', 'scatter', 'heatmap', 'funnel'].map(kind => {
    const result = compile(['line', 'pie'].includes(kind) ? visual(kind) : input(kind));
    return createElement('section', { key: kind }, result.renderChart({ interaction: { brush: kind !== 'line', onSelect: assert.fail } }));
  });
  const root = await mount(t, createElement('div', {}, ...plots));
  assert.equal(root.findAll(node => !!node.props.onPointerDown).length, 0);
});

test('#498 a synthetic Other never leaks an adjacent result to the embed host', async t => {
  const source = visual('pie');
  config(source).sortConfiguration = { categoryItemsLimit: { itemsLimit: 1, otherCategories: 'INCLUDE' } };
  const result = compile(source);
  const root = await mount(t, result.renderChart({ onResultSelect: assert.fail }));
  assert.equal(result.compiled.table.rows[1][0], 'Other');
  await click(point(root, 1));
});

test('#498 future facet bands never select another panel’s actual row', async t => {
  const data = [12, 30, 17, 25, 22, 37].flatMap((a, i) => ['West', 'East'].map(region =>
    ({ region, group: '2025-0' + (i + 1), a, b: 100 - a })));
  const source = visual('line', { facets: true, data });
  const wells = Object.values(config(source).fieldWells)[0];
  wells.category = [{ dateDimensionField: { ...dim('group').categoricalDimensionField, dateGranularity: 'MONTH' } }];
  config(source).forecastConfigurations = [{ periodsForward: 3, periodsBackward: 3, predictionInterval: 90, seasonality: 'NONE' }];
  const result = compile(source);
  const root = await mount(t, result.renderChart({ interaction: { brush: true, onSelect: assert.fail } }));
  await click(legend(root, 'a'));
  const west = panel(root, 0);
  assert.equal(west.findAllByType('polygon').length, 1);
  const fit = west.findAll(node => node.props['data-forecast'] < 6)[0];
  assert.equal(fit.props.pointerEvents, 'visiblePainted');
  assert.equal(fit.props.onClick, undefined);
  assert.equal(band(west, 6).props.onClick, undefined);
  const { send } = pointer(west);
  await send('onPointerDown', band(west, 6).props.x);
  await send('onPointerUp', band(west, 8).props.x);
  await click(legend(root, 'b'));
  assert.equal(west.findAllByType('polygon').length, 0);
});

test('#498 an empty gauge cannot select its placeholder as an embed result', async t => {
  const root = await mount(t, compile(input('gauge', [{ a: null }])).renderChart({ onResultSelect: assert.fail }));
  assert.equal(band(root, 0).props.onClick, undefined);
});

test('#498 compact pies keep every legend toggle reachable, including hidden categories', async t => {
  const result = compile(visual('pie'));
  const root = await mount(t, createElement(NativePlot, { compiled: result.compiled, width: 200, height: 170 }));
  const next = () => click(legend(root, 'Next legend entries'));
  const previous = () => click(legend(root, 'Previous legend entries'));
  const slices = () => root.findAllByType('path').filter(node => node.props['data-hit'] !== undefined);
  assert.equal(slices().length, 4);
  await next();
  await click(legend(root, 'D'));
  assert.equal(slices().length, 3);
  await previous();
  await click(legend(root, 'A'));
  await next();
  assert.equal(legend(root, 'D').props['aria-pressed'], false);
  await click(legend(root, 'D'));
  assert.deepEqual(slices().map(node => node.props['data-hit']), [1, 2, 3]);
});
