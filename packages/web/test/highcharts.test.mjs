import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compileVisual, CompileError } from '../build/test/compiler.js';
import { compileHighchartsVisual, highchartsCovers, HIGHCHARTS_CORE_KINDS } from '../build/test/highcharts.js';
import { EXTRA_VISUALS } from '../build/test/visual-catalog.js';

const fixtures = JSON.parse(await readFile(new URL('../src/fixtures.generated.json', import.meta.url), 'utf8'));
const sales = fixtures[1].sheets[0].visuals;
const sample = kind => structuredClone(sales.find(v => Object.hasOwn(v.definition, kind)));
const body = input => Object.values(input.definition)[0];

const dim = name => ({ categoricalDimensionField: { fieldId: name, column: { columnName: name, dataSetIdentifier: 'data' } } });
const measure = name => ({ numericalMeasureField: { fieldId: name, column: { columnName: name, dataSetIdentifier: 'data' }, aggregationFunction: { simpleNumericalAggregation: 'SUM' } } });
function extraInput(kind, rows) {
  const spec = EXTRA_VISUALS[kind];
  const measures = ['scatter', 'combo'].includes(kind) ? ['a', 'b'] : ['a'];
  const wells = {};
  spec.dimensions.forEach(key => { wells[key] = ['group'].map(dim); });
  spec.measures.forEach((key, i) => { wells[key] = (spec.measures.length === 1 ? measures : measures.slice(i, i + 1)).map(measure); });
  return { source: 'bundle', path: '$.test', bindings: {}, rows: rows ?? [{ group: 'A', a: 10, b: 30 }, { group: 'B', a: 20, b: 20 }], definition: { [spec.variant]: { visualId: kind, chartConfiguration: { fieldWells: spec.wells ? { [spec.wells]: wells } : wells, ...(kind === 'area' ? { type: 'AREA' } : {}), ...(kind === 'bar100' ? { barsArrangement: 'STACKED_PERCENT' } : {}) } } } };
}

test('coverage reports exactly the D-104 core kinds', () => {
  assert.deepEqual([...HIGHCHARTS_CORE_KINDS], ['bar', 'line', 'area', 'pie', 'scatter', 'combo']);
  for (const kind of HIGHCHARTS_CORE_KINDS) assert.equal(highchartsCovers(kind), true, kind);
  for (const kind of ['kpi', 'table', 'pivot', 'waterfall', 'bar100', 'gauge', 'treemap', 'radar', 'sankey', 'histogram', 'box', 'funnel', 'heatmap', 'insight', 'wordCloud', 'filledMap', 'pointMap']) {
    assert.equal(highchartsCovers(kind), false, kind);
  }
});

test('bar compiles to a column chart with the ECharts categories and values', () => {
  const input = sample('BarChartVisual');
  const before = structuredClone(input);
  const { option, model, state } = compileHighchartsVisual(input);
  assert.equal(model.kind, 'bar');
  assert.equal(state, 'ready');
  assert.equal(option.chart.type, 'column');
  assert.deepEqual(option.xAxis.categories, ['East']);
  assert.deepEqual(option.series, [{ type: 'column', name: 'revenue', data: [500] }]);
  assert.equal(option.title.text, 'Revenue by Region');
  assert.equal(option.credits.enabled, false);
  assert.deepEqual(input, before);
});

test('horizontal stacked bar compiles to a bar chart with normal stacking', () => {
  const input = sample('BarChartVisual');
  const config = body(input).ChartConfiguration;
  config.Orientation = 'HORIZONTAL';
  config.BarsArrangement = 'STACKED';
  const { option } = compileHighchartsVisual(input);
  assert.equal(option.chart.type, 'bar');
  assert.deepEqual(option.xAxis.categories, ['East']);
  assert.equal(option.series[0].type, 'bar');
  assert.equal(option.series[0].stacking, 'normal');
});

test('line compiles with categories and values identical to the ECharts target', () => {
  const input = sample('LineChartVisual');
  const echarts = compileVisual(structuredClone(input));
  const { option } = compileHighchartsVisual(input);
  assert.equal(option.chart.type, 'line');
  assert.deepEqual(option.xAxis.categories, echarts.option.xAxis.data);
  assert.deepEqual(option.series.map(s => s.data), echarts.option.series.map(s => s.data));
  assert.equal(option.series[0].type, 'line');
});

test('area compiles to an area chart from the same definition', () => {
  const { option, model } = compileHighchartsVisual(extraInput('area'));
  assert.equal(model.kind, 'area');
  assert.equal(option.chart.type, 'area');
  assert.deepEqual(option.xAxis.categories, ['A', 'B']);
  assert.deepEqual(option.series, [{ type: 'area', name: 'a', data: [10, 20], connectNulls: false }]);
});

test('pie compiles to named points; donut thickness becomes innerSize', () => {
  const { option } = compileHighchartsVisual(sample('PieChartVisual'));
  assert.equal(option.chart.type, 'pie');
  assert.equal(option.series[0].type, 'pie');
  assert.equal(option.series[0].innerSize, undefined);
  assert.deepEqual(option.series[0].data, [{ name: 'Hardware', y: 200 }, { name: 'Software', y: 300 }]);

  const donut = sample('PieChartVisual');
  body(donut).ChartConfiguration.DonutOptions = { ArcOptions: { ArcThickness: 'MEDIUM' } };
  const compiled = compileHighchartsVisual(donut);
  assert.equal(compiled.option.series[0].innerSize, '42%');
});

test('scatter compiles to x/y points with measure axis titles', () => {
  const { option, model } = compileHighchartsVisual(extraInput('scatter'));
  assert.equal(model.kind, 'scatter');
  assert.equal(option.chart.type, 'scatter');
  assert.equal(option.xAxis.title.text, 'a');
  assert.equal(option.yAxis.title.text, 'b');
  assert.deepEqual(option.series[0].data, [{ name: 'A', x: 10, y: 30 }, { name: 'B', x: 20, y: 20 }]);
});

test('combo compiles the first measure as columns and the rest as lines', () => {
  const { option, model } = compileHighchartsVisual(extraInput('combo'));
  assert.equal(model.kind, 'combo');
  assert.equal(option.chart.type, 'column');
  assert.deepEqual(option.series.map(s => [s.type, s.data]), [['column', [10, 20]], ['line', [30, 20]]]);
});

test('model, table and state pass through from the shared compile', () => {
  const input = sample('BarChartVisual');
  const echarts = compileVisual(structuredClone(input));
  const highcharts = compileHighchartsVisual(input);
  assert.deepEqual(highcharts.model, echarts.model);
  assert.deepEqual(highcharts.table, echarts.table);
  assert.equal(highcharts.state, echarts.state);
  assert.equal(compileHighchartsVisual({ ...sample('BarChartVisual'), rows: [] }).state, 'empty');
  assert.equal(compileHighchartsVisual({ ...sample('BarChartVisual'), rows: null }).state, 'unavailable');
});

test('uncovered kinds are refused with a not-covered CompileError', () => {
  assert.throws(() => compileHighchartsVisual(sample('KPIVisual')), error => error instanceof CompileError && /not covered by the Highcharts compile target/.test(error.message));
  assert.throws(() => compileHighchartsVisual(extraInput('waterfall')), /not covered by the Highcharts compile target/);
  assert.throws(() => compileHighchartsVisual(extraInput('bar100')), /not covered by the Highcharts compile target/);
});

test('a forecast-enabled line visual is refused instead of misrepresenting its band (#437)', () => {
  const input = sample('LineChartVisual');
  input.rows = Array.from({ length: 12 }, (_, i) => ({ month: `2025-${String(i + 1).padStart(2, '0')}`, revenue: 100 + 10 * i + ((i % 3) - 1) * 2 }));
  body(input).ChartConfiguration.ForecastConfigurations = [{ PeriodsForward: 3, PeriodsBackward: 2, PredictionInterval: 95, Seasonality: 'NONE' }];
  // The shared compile itself is fine — only the Highcharts translation is not covered.
  assert.equal(compileVisual(structuredClone(input)).model.forecast.enabled, true);
  assert.throws(() => compileHighchartsVisual(input), error => error instanceof CompileError && /forecast is not covered by the Highcharts compile target/.test(error.message));
});

test('produced options are plain JSON with no library code or functions', () => {
  for (const input of [sample('BarChartVisual'), sample('PieChartVisual'), extraInput('scatter'), extraInput('combo')]) {
    const { option } = compileHighchartsVisual(input);
    assert.deepEqual(JSON.parse(JSON.stringify(option)), option);
  }
});
