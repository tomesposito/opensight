import assert from 'node:assert/strict';
import test from 'node:test';
import { compileVisual } from '../build/test/compiler.js';
import { nativeChart } from '../build/test/native-chart.js';
import { dim, measure, input } from './extra-input.mjs';

const data = [
  { group: 'A', region: 'West', a: 10, b: 30 },
  { group: 'B', region: 'East', a: 2000, b: 2000 },
  { group: 'B', region: 'West', a: 30, b: 10 },
  { group: 'C', region: 'East', a: 0, b: 0 },
];
const config = source => Object.values(source.definition)[0].chartConfiguration;
function faceted(kind, rows = data, options) {
  const source = ['area', 'combo', 'bar100'].includes(kind) ? input(kind, rows) : {
    source: 'bundle', path: '$.test', bindings: {}, rows,
    definition: { [kind + 'ChartVisual']: { visualId: kind, chartConfiguration: {
      fieldWells: { [kind + 'ChartAggregatedFieldWells']: { category: [dim('group')], values: [measure('a')] } },
    } } },
  };
  const chart = config(source);
  Object.values(chart.fieldWells)[0].smallMultiples = [dim('region')];
  if (options) chart.opensightMultiplesOptions = options;
  return source;
}

test('native facet split follows interleaved rows and the compiler’s percent stacks', () => {
  const compiled = compileVisual(faceted('bar100'));
  const before = structuredClone(compiled.table);
  const { panels } = nativeChart(compiled);
  assert.deepEqual(panels.map(p => p.title), ['West', 'East']);
  assert.deepEqual(panels.map(p => p.chart.categories), [['A', 'B'], ['B', 'C']]);
  assert.deepEqual(panels.map(p => p.chart.series.map(s => s.values)), [[[25, 75], [75, 25]], [[50, 0], [50, 0]]]);
  assert.ok(panels.every(p => !p.chart.model.facet && !p.chart.model.multiplesOptions && !p.chart.legend.length));
  assert.deepEqual(compiled.table, before);
});

test('native keeps literal and rolled-up Other panels distinct, even with a one-panel cap', () => {
  const source = faceted('pie', data.map(row => ({ ...row, region: row.region === 'West' ? 'Other' : 'South' })));
  config(source).sortConfiguration = { smallMultiplesLimitConfiguration: { itemsLimit: 1 } };
  const panels = () => nativeChart(compileVisual(source)).panels.map(p => [p.title, p.chart.series[0].values]);
  assert.deepEqual(panels(), [['Other', [10, 30]], ['Other', [2000, 0]]]);
  config(source).opensightMultiplesOptions = { panelCount: 1 };
  assert.deepEqual(panels(), [['Other', [10, 30]]]);
});
