import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NativePlot } from '../build/test/native-renderer.js';
import { compileVisual } from '../build/test/compiler.js';
import { nativeChart } from '../build/test/native-chart.js';
import { axisLabels, barIntervals, cartesianLayout, categoryScale, fitText, pieLayout, pieSlices, runs, valueScale } from '../build/test/native-layout.js';
import { DARK_THEME } from '../build/test/themes.js';

const fixtures = JSON.parse(await readFile(new URL('../src/fixtures.generated.json', import.meta.url), 'utf8'));
const sales = fixtures.find(f => f.id === 'renderable-sales').sheets[0].visuals;
const sample = kind => structuredClone(sales.find(v => kind in v.definition));

test('native scale includes zero and bounds signed observations on a reversed range', () => {
  const { ticks, at } = valueScale([-17, 83], 240, 0, 5);
  assert.deepEqual(ticks, [-20, 0, 20, 40, 60, 80, 100]);
  assert.equal(at(-20), 240);
  assert.equal(at(0), 200);
  assert.equal(at(100), 0);
  assert.equal(valueScale([-15, -10], 0, 200, 3).at(0), 200);
});

test('native scale handles decimals, empty data and all-zero series', () => {
  assert.deepEqual(valueScale([0.39], 0, 1, 4).ticks, [0, 0.1, 0.2, 0.3, 0.4]);
  for (const values of [[], [0, 0]]) {
    const scale = valueScale(values, 10, 90, 4);
    assert.equal(scale.at(0), 10);
    assert.equal(scale.at(1), 90);
  }
});

test('native bar and line hit bands meet without moving a single point off center', () => {
  assert.deepEqual(categoryScale(1, 5, 105, false), [{ from: 5, center: 55, to: 105 }]);
  assert.deepEqual(categoryScale(2, 0, 100, true).map(b => b.center), [25, 75]);
  assert.deepEqual(categoryScale(3, 0, 100, false), [
    { from: 0, center: 0, to: 25 }, { from: 25, center: 50, to: 75 }, { from: 75, center: 100, to: 100 },
  ]);
});

test('native bars stack each sign separately and skip missing values', () => {
  const values = [[8, -2], [-3, null], [1, -5]];
  assert.deepEqual(barIntervals(values, true), [
    [{ base: 0, tip: 8 }, { base: 0, tip: -2 }], [{ base: 0, tip: -3 }, null],
    [{ base: 8, tip: 9 }, { base: -2, tip: -7 }],
  ]);
  assert.deepEqual(barIntervals(values, false)[2], [{ base: 0, tip: 1 }, { base: 0, tip: -5 }]);
});

test('native line and area split at nulls but include zero and isolated points', () => {
  assert.deepEqual(runs([null, 2, 0, null, null, 3, null]), [[2, 0], [3]]);
  assert.deepEqual(runs([null]), []);
});

test('native labels fit inside the plot, skip collisions, and truncate long names', () => {
  const labels = axisLabels(['East', 'West', 'Central'], [0, 20, 120], 0, 120, 12);
  assert.deepEqual(labels.map(l => l.index), [0, 2]);
  assert.ok(labels[0].x > 0 && labels[1].x < 120);
  assert.equal(fitText('Hardware', 30, 12), 'Ha…');
  assert.equal(fitText('Hardware', 5, 12), '');
});

test('native pie handles a zero sum and draws a complete ring for one nonzero slice', () => {
  assert.deepEqual(pieSlices([0, 0], 80, 0), { total: 0, slices: [] });
  const { total, slices } = pieSlices([0, 5], 80, 0.5);
  assert.equal(total, 5);
  assert.deepEqual(slices.map(s => [s.index, s.share]), [[1, 1]]);
  assert.equal(slices[0].path.match(/A80,80/g).length, 2);
  assert.equal(slices[0].path.match(/A40,40/g).length, 2);
  assert.deepEqual(pieSlices([1, 3], 80, 0).slices.map(s => s.share), [0.25, 0.75]);
});

test('native chart reads the compiled theme, alias and series without changing ECharts options', () => {
  const compiled = compileVisual({ ...sample('LineChartVisual'), theme: DARK_THEME });
  const before = structuredClone(compiled.option);
  const chart = nativeChart(compiled);
  assert.deepEqual(chart.categories, compiled.option.xAxis.data);
  assert.deepEqual(chart.series[0].values, [400, 0, 100]);
  assert.equal(chart.series[0].color, DARK_THEME.palette[0]);
  assert.equal(chart.theme.surface, DARK_THEME.surface);
  assert.equal(chart.theme.text, DARK_THEME.textColor);
  assert.deepEqual(compiled.option, before);
});

test('native labels match data table grouping and preserve small measures', () => {
  const input = sample('BarChartVisual');
  input.rows = [{ region: 1000, revenue: 0.0001 }];
  const chart = nativeChart(compileVisual(input));
  assert.equal(chart.categories[0], '1,000');
  assert.equal(chart.series[0].format(chart.series[0].values[0]), '0.0001');
});

test('native layout transposes horizontal bars and keeps a negative bar left of zero', () => {
  const input = sample('BarChartVisual');
  input.definition.BarChartVisual.ChartConfiguration.Orientation = 'HORIZONTAL';
  input.rows = [{ region: 'East', revenue: -3 }, { region: 'West', revenue: 7 }];
  const layout = cartesianLayout(nativeChart(compileVisual(input)), 400, 220);
  const a = layout.bar(0, 0, 0, -3), b = layout.bar(1, 0, 0, 7);
  assert.ok(a.y < b.y);
  assert.equal(a.x + a.width, layout.at(0));
  assert.equal(b.x, layout.at(0));
  assert.ok(b.x + b.width <= layout.right);
});

test('native chart respects the compiler donut radius and refuses unsupported configurations', () => {
  const input = sample('PieChartVisual');
  input.definition.PieChartVisual.ChartConfiguration.DonutOptions = { ArcOptions: { ArcThickness: 'MEDIUM' } };
  const compiled = compileVisual(input);
  assert.equal(nativeChart(compiled).hole, 0.6);
  for (const override of [{ facet: {}, referenceLines: [{}] }, { forecast: { enabled: true } }, { tooltipDetail: { type: 'detailed' } }]) {
    assert.throws(() => nativeChart({ ...compiled, model: { ...compiled.model, ...override } }), /does not support/);
  }
  assert.throws(() => nativeChart(compileVisual(sample('KPIVisual'))), /does not support/);
});

test('native pie labels move below the plot on narrow cards', () => {
  const chart = nativeChart(compileVisual(sample('PieChartVisual')));
  const wide = pieLayout(chart, 560, 260), narrow = pieLayout(chart, 310, 260);
  assert.ok(wide.labels.every(label => label.x > wide.x + wide.radius));
  assert.ok(narrow.labels.every(label => label.y > narrow.y + narrow.radius && label.y < 260));
  assert.equal(narrow.x, 155);
});

const render = input => renderToStaticMarkup(createElement(NativePlot, { compiled: compileVisual(input), width: 520, height: 240 }));

test('native SVG renders the sales marks and escapes category text', () => {
  const input = sample('BarChartVisual');
  input.rows = [{ region: '<North>', revenue: 30 }];
  const bar = render(input);
  assert.match(bar, /<rect[^>]+fill="#157f88"/);
  assert.match(bar, /&lt;North&gt;/);
  assert.match(render(sample('LineChartVisual')), /<path d="M[^"]+L[^"]+L/);
  assert.match(render(sample('PieChartVisual')), />40%<\/text>/);
});

test('native SVG distinguishes unavailable, empty and zero-sum charts', () => {
  const input = sample('PieChartVisual');
  assert.match(render({ ...input, rows: null }), /Needs data/);
  assert.match(render({ ...input, rows: [] }), /No results/);
  assert.match(render({ ...input, rows: [{ category: 'A', revenue: 0 }] }), /No positive values/);
});
