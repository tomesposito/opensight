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

test('native small multiples keep conditional colors and detailed extras aligned across panels', () => {
  const rows = [
    { group: 'A', market: 'West', a: 10, b: 30 }, { group: 'A', market: 'East', a: 100, b: 20 },
    { group: 'B', market: 'West', a: 15, b: 120 }, { group: 'B', market: 'East', a: 5, b: 35 },
  ];
  const rule = { fieldId: 'a', operator: 'gte', threshold: 90, color: '#b32128', background: '#ffeeee' };
  for (const kind of ['bar', 'bar100', 'line', 'area', 'combo', 'pie']) {
    const source = detailed(kind, { rows, hidden: ['group'] });
    wells(source).smallMultiples = [dim('market')];
    body(source).opensightFormatting.rules = [rule];
    if (kind === 'bar') config(source).orientation = 'HORIZONTAL';
    if (kind !== 'pie') body(source).opensightReferenceLines = [{ value: 60, label: 'Plan', color: '#123456' }];
    const { chart, compiled, format } = prepare(source);
    for (const [panel, { chart: plot }] of chart.panels.entries()) {
      assert.deepEqual(plot.series[0].colors, [panel ? rule.color : undefined, undefined]);
      if (kind === 'bar') assert.equal(plot.formatX(20), '$20.00');
      assert.equal(plot.referenceLines.length, kind === 'pie' ? 0 : 1);
      for (const [dataIndex, tip] of plot.tooltips.entries()) {
        for (let j = 0; j < plot.series.length; j++) {
          const seriesIndex = panel * plot.series.length + j;
          assert.equal(content(tip), format([{ seriesIndex, dataIndex }]));
        }
        assert.equal(tip.lines[0], 'market: ' + (panel ? 'East' : 'West'));
        assert.equal(tip.lines.at(-1), 'Avg of Profit ｛net｝: $' + (12.5 + 2 * dataIndex + panel).toFixed(2));
      }
    }
    if (kind === 'bar100') {
      assert.equal(chart.panels[0].chart.series[0].values[0], 25);
      assert.ok(chart.panels[0].chart.tooltips[0].lines.includes('Revenue: $10.00'));
    }
    assert.equal(compiled.table.rows[0].length, 2 + chart.series.length);
  }
});

test('native details and colors stay on actuals alongside forecasts, reference lines and governed ticks', () => {
  const months = [12, 36, 24, 47, 28, 55].map((a, i) => ({ a, group: '2026-0' + (i + 1) }));
  for (const kind of ['line', 'area']) for (const faceted of [false, true]) {
    const rows = faceted ? months.flatMap(row => [{ ...row, market: 'West' }, { ...row, market: 'East', a: 200 + row.a }]) : months;
    const source = detailed(kind, { rows, hidden: faceted ? ['market'] : [] });
    wells(source).category = [{ dateDimensionField: { ...dim('group').categoricalDimensionField, dateGranularity: 'MONTH' } }];
    if (faceted) wells(source).smallMultiples = [dim('market')];
    config(source).forecastConfigurations = [{ periodsForward: 2, periodsBackward: 3, predictionInterval: 90, seasonality: 'NONE' }];
    body(source).opensightReferenceLines = [{ value: 60, label: 'Plan', color: '#123456' }];
    body(source).opensightFormatting.rules = [{ fieldId: 'a', operator: 'gte', threshold: 40, color: '#b32128', background: '#ffeeee' }];
    const { compiled, chart, format } = prepare(source);
    const plots = chart.panels?.map(p => p.chart) ?? [chart];
    plots.forEach((plot, seriesIndex) => {
      assert.deepEqual(plot.categories.slice(-2), ['2026-07', '2026-08']);
      assert.equal(plot.series[0].forecast.points[6].forecastKind, 'future');
      assert.equal(plot.referenceLines[0].value, 60);
      assert.equal(plot.formatY(60), '$60.00');
      assert.deepEqual(plot.series[0].colors, compiled.option.series[seriesIndex].data.map(d => d.itemStyle?.color));
      assert.equal(plot.tooltips.length, months.length);
      plot.tooltips.forEach((tip, dataIndex) => {
        assert.equal(content(tip), format([{ seriesIndex, dataIndex }]));
        assert.doesNotMatch(content(tip), /market|Forecast/);
      });
      const segment = compiled.option.series.findIndex(s => s.id === 'forecast-seg-' + seriesIndex + '-0');
      assert.ok(segment >= 0);
      // Forecast series follow all panels' parent measures. A fit can only
      // resolve within its own panel and a future point cannot borrow a row.
      assert.equal(format([{ seriesIndex: segment, dataIndex: 3 }]), content(plot.tooltips[3]));
      assert.equal(format([{ seriesIndex: segment, dataIndex: months.length }]), '');
    });
    compiled.option.series.at(-1).data.pop();
    assert.throws(() => nativeChart(compiled), /misaligned/);
  }
});
