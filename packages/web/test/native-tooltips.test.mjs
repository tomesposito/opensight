import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement } from 'react';
import { create } from 'react-test-renderer';
import { compileVisual } from '../build/test/compiler.js';
import { nativeChart } from '../build/test/native-chart.js';
import { NativePlot } from '../build/test/native-renderer.js';
import { resolveRenderer } from '../build/test/renderer.js';
import { dim, input, measure } from './extra-input.mjs';

const body = source => Object.values(source.definition)[0];
const config = source => body(source).chartConfiguration;
const wells = source => Object.values(config(source).fieldWells)[0];
const currency = { style: 'currency', currency: 'USD', decimalPlaces: 2 };
const content = ({ title, lines }) => [title, ...lines].join('\n');

function detailed(kind, { hidden = [], aggregations = true, fieldTitle = false, rows } = {}) {
  const source = ['bar', 'line', 'pie'].includes(kind) ? {
    source: 'bundle', path: '$.test', bindings: {}, rows: rows ?? input('area').rows,
    definition: { [kind + 'ChartVisual']: { visualId: kind, chartConfiguration: {
      fieldWells: { [kind + 'ChartAggregatedFieldWells']: { category: [dim('group')], values: [measure('a')] } },
    } } },
  } : input(kind, rows);
  config(source).tooltip = { selectedTooltipType: 'DETAILED', fieldBasedTooltip: {
    tooltipTitleType: fieldTitle ? 'FIELD_ID' : 'PRIMARY_VALUE',
    aggregationVisibility: aggregations ? 'VISIBLE' : 'HIDDEN',
    tooltipFields: [
      ...hidden.map(fieldId => ({ fieldTooltipItem: { fieldId, visibility: 'HIDDEN' } })),
      { fieldTooltipItem: { fieldId: 'profit' } },
    ],
    opensightTooltipExtras: { profit: { aggregation: 'AVG', label: 'Profit {net}' } },
  } };
  source.bindings.profit = 'mean';
  source.rows = source.rows.map((row, i) => ({ ...row, mean: 12.5 + i }));
  body(source).opensightFormatting = { names: { a: 'Revenue', group: 'Region' }, metricFormats: { a: currency, profit: currency } };
  return source;
}

function prepare(source) {
  const { compiled, rendererUsed } = resolveRenderer('native').compile(source);
  assert.equal(rendererUsed, 'native');
  assert.equal(typeof compiled.option.tooltip.formatter, 'function');
  assert.ok(!compiled.table.columns.includes('profit'));
  return { compiled, chart: nativeChart(compiled), format: compiled.option.tooltip.formatter };
}

for (const kind of ['bar', 'line', 'area', 'combo', 'bar100', 'pie', 'funnel', 'scatter', 'gauge', 'heatmap', 'pointMap', 'filledMap']) {
  test('native ' + kind + ' title and every visible field match the compiled formatter', () => {
    for (const settings of [{}, { aggregations: false, fieldTitle: true, hidden: ['a'] }]) {
      const { chart, compiled, format } = prepare(detailed(kind, settings));
      assert.equal(chart.tooltips.length, compiled.table.rows.length);
      chart.tooltips.forEach((tip, dataIndex) => {
        assert.equal(content(tip), format([{ dataIndex, seriesIndex: 0 }]));
        assert.match(tip.lines.at(-1), settings.fieldTitle ? /^Profit ｛net｝: \$/ : /^Avg of Profit ｛net｝: \$/);
        assert.equal(tip.lines.some(l => l.startsWith('Revenue: $')), !settings.fieldTitle);
      });
    }
  });
}

test('native title, nulls, aliases and field order survive hidden fields and disabled aggregations', () => {
  for (const aggregations of [false, true]) {
    const source = detailed('combo', { aggregations, hidden: ['group'], rows: [{ group: '{East|x}', a: 1234.5, b: null }] });
    const { chart, format } = prepare(source);
    assert.deepEqual(chart.tooltips[0], { title: '｛East|x｝', lines: [
      'Revenue: $1,234.50', (aggregations ? 'Sum of ' : '') + 'b: (null)',
      (aggregations ? 'Avg of ' : '') + 'Profit ｛net｝: $12.50',
    ] });
    assert.equal(content(chart.tooltips[0]), format({ dataIndex: 0 }));
  }
});

test('native preserves compiler warnings for missing extras and rejects a missing cell reader', () => {
  const source = detailed('bar');
  delete source.rows[1].mean;
  const { chart, compiled, format } = prepare(source);
  assert.match(compiled.model.warnings.join(' '), /has no data in this result/);
  assert.equal(content(chart.tooltips[0]), format({ dataIndex: 0 }));
  assert.doesNotMatch(content(chart.tooltips[0]), /Profit/);
  const valid = compileVisual(detailed('bar'));
  delete valid.tooltipExtras;
  assert.throws(() => nativeChart(valid), /Missing compiled tooltip cells/);
});

test('native box and histogram details use compiled statistics and frequencies, including empty groups', () => {
  for (const kind of ['box', 'histogram']) for (const hidden of [[], ['a'], ['group']]) {
    const rows = [2, 6, 10, 14, null].map(a => ({ group: a === null ? 'Empty' : 'A', a }));
    const { chart, compiled, format } = prepare(detailed(kind, { rows, hidden, fieldTitle: !!hidden.length }));
    assert.match(compiled.model.warnings.join(' '), /aggregates multiple rows/);
    assert.equal(chart.tooltips.length, compiled.option.series[0].data.length);
    chart.tooltips.forEach((tip, dataIndex) => assert.equal(content(tip), format({ dataIndex })));
  }
});

test('native waterfall resolves breakdowns and preserves single-line aggregate labels', () => {
  for (const breakdown of [true, false]) {
    const source = detailed('waterfall', { hidden: ['group'] });
    if (breakdown) wells(source).breakdowns = [dim('column')];
    const { chart, compiled, format } = prepare(source);
    const data = compiled.option.series[1].data;
    chart.tooltips.forEach((tip, i) => {
      assert.equal(content(tip), format({ data: data[i], name: data[i].name }));
      assert.equal(tip.lines.length === 0, data[i].sourceRowIndex === undefined);
    });
  }
});

test('native treemap details preserve path components and the winning leaf source index', () => {
  const source = detailed('treemap', { rows: [
    { group: 'A / B', column: null, a: 10 }, { group: 'C', column: 'Z', a: 14 },
    { group: 'A / B', column: '(null)', a: 12 },
  ] });
  wells(source).groups.push(dim('column'));
  const { chart, compiled, format } = prepare(source);
  const parents = compiled.option.series[0].data;
  assert.equal(chart.tooltips.length, 2);
  parents.forEach((parent, i) => {
    const leaf = parent.children[0];
    const treePathInfo = [{ name: 'root' }, { name: parent.name }, { name: leaf.name }];
    assert.equal(content(chart.tooltips[i]), format({ treePathInfo, data: leaf, value: leaf.value }));
  });
  assert.equal(chart.tooltips[0].title, 'A / B');
  assert.equal(chart.tooltips[0].lines.at(-1), 'Avg of Profit ｛net｝: 14.5');
  delete parents[0].children[0].sourceRowIndex;
  assert.throws(() => nativeChart(compiled), /treemap tooltip source/);
});

test('native sankey details use summed links, numeric endpoints and no fabricated extras', () => {
  const source = detailed('sankey', { hidden: ['column'], rows: [
    { group: 'A', column: 'B', a: 10 }, { group: 'A', column: 'B', a: 30 }, { group: 'B', column: 'C', a: 20 },
  ] });
  const { chart, compiled, format } = prepare(source);
  assert.match(compiled.model.warnings.join(' '), /aggregates multiple rows/);
  assert.equal(chart.tooltips.length, 2);
  compiled.option.series[0].links.forEach((data, i) => assert.equal(content(chart.tooltips[i]), format({ data })));
  assert.equal(chart.tooltips[0].lines.at(-1), 'Revenue: $40.00');
});

test('native radar details follow the hovered polygon, including gaps and hidden group labels', () => {
  for (const hidden of [[], ['column'], ['a'], ['group']]) {
    const source = detailed('radar', { hidden, rows: [
      { group: 'East', column: 'X', a: 10, b: 15 }, { group: 'West', column: 'X', a: 4, b: 32 },
      { group: 'West', column: 'Y', a: 20, b: 30 },
    ] });
    wells(source).color = [dim('column')];
    wells(source).values.push(measure('b'));
    const { chart, compiled, format } = prepare(source);
    assert.equal(chart.tooltips.length, 4);
    assert.match(compiled.model.warnings.join(' '), /aggregates multiple rows/);
    chart.tooltips.forEach((tip, seriesIndex) => assert.equal(content(tip), format({ seriesIndex })));
  }
});

test('native Tooltip displays exact detail via pointer and keyboard without basic rows', async t => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let view;
  t.after(async () => {
    await act(() => view?.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  });
  for (const kind of ['combo', 'radar', 'treemap', 'sankey', 'waterfall', 'box', 'histogram']) {
    const { compiled, chart } = prepare(detailed(kind, { hidden: ['group'] }));
    await act(() => { view = create(createElement(NativePlot, { compiled, width: 640, height: 310 })); });
    const tooltip = () => view.root.findByProps({ role: 'tooltip' }).children.map(child => child.children.join('')).join('\n');
    const key = key => act(() => view.root.findByProps({ role: 'img' }).props.onKeyDown({ key }));
    await act(() => view.root.findAllByProps({ 'data-hit': 0 })[0].props.onPointerEnter());
    assert.equal(tooltip(), content(chart.tooltips[0]), kind);
    await key('ArrowRight');
    assert.equal(tooltip(), content(chart.tooltips[chart.tooltips.length > 1 ? 1 : 0]), kind);
    await key('Escape');
    assert.equal(view.root.findAllByProps({ role: 'tooltip' }).length, 0);
    await act(() => view.unmount());
    view = undefined;
  }
});
