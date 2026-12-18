import assert from 'node:assert/strict';
import test from 'node:test';
import { compileVisual } from '../build/test/compiler.js';
import { nativeChart } from '../build/test/native-chart.js';
import { facetCell, facetPanels } from '../build/test/native-layout.js';
import { facetLayout } from '../build/test/facet-layout.js';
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

test('native cells follow facetLayout including pinned rows, visible capacity and padding', () => {
  const source = faceted('bar', data, { visibleRows: 2, visibleColumns: 3 });
  const chart = nativeChart(compileVisual(source));
  const { shown, ...grid } = facetLayout([{ value: 'West', rows: [] }, { value: 'East', rows: [] }],
    chart.model.multiplesOptions, '', assert.fail);
  assert.deepEqual(chart.grid, grid);
  assert.equal(chart.panels.length, shown.length);
  assert.deepEqual(facetCell(grid, 4, 600, 400), { x: 200, y: 196, width: 200, height: 148 });
  const [first, second] = facetPanels(chart, 600, 400);
  assert.deepEqual(first.cell, { x: 0, y: 48, width: 200, height: 148 });
  assert.equal(second.cell.x, 200);
  assert.equal(first.frame, undefined);
  assert.equal(first.title.x, 100);
  assert.equal(first.title.fontSize, 11);
  assert.equal(first.title.fontWeight, 400);
  const [automatic] = facetPanels(nativeChart(compileVisual(faceted('bar'))), 600, 400);
  assert.equal(automatic.title.fontSize, 12);
  assert.equal(automatic.title.fontWeight, 600);
});

test('native title anchors and solid chrome follow the compiler; gutter shrinks each plot', () => {
  for (const kind of ['bar', 'pie']) {
    for (const align of ['left', 'center', 'right']) {
      const options = { title: { align, bold: true, italic: true, size: 'large', underline: true },
        border: { enabled: true, widthPx: 2, style: 'dotted', color: '#123456' }, background: true, gutter: true };
      const compiled = compileVisual(faceted(kind, data, options));
      const [first] = facetPanels(nativeChart(compiled), 600, 400);
      const { frame, title, plot } = first;
      const reference = compiled.option.grid[0];
      assert.deepEqual(frame, { x: 10, y: 7, width: 280, height: 282, stroke: reference.borderColor,
        strokeWidth: reference.borderWidth, fill: reference.backgroundColor });
      assert.equal(frame.width + frame.strokeWidth, parseFloat(reference.width) * 6);
      assert.equal(title.x, { left: 15, center: 150, right: 285 }[align]);
      assert.equal(title.textAnchor, { left: 'start', center: 'middle', right: 'end' }[align]);
      assert.equal(title.fontSize, compiled.option.title[0].textStyle.fontSize);
      assert.equal(title.fontWeight, 700);
      assert.equal(title.fontStyle, 'italic');
      assert.equal(title.textDecoration, undefined);
      assert.equal(plot.width, kind === 'pie' ? 300 * 0.92 : 300 - 2 * 9);
      assert.ok(plot.y > title.y + title.fontSize / 2);
    }
  }
});
