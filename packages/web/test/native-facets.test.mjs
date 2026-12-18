import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NativePlot } from '../build/test/native-renderer.js';
import { compileVisual } from '../build/test/compiler.js';
import { nativeChart } from '../build/test/native-chart.js';
import { resolveRenderer } from '../build/test/renderer.js';
import { cartesianLayout, facetCell, facetPanels, pieLayout } from '../build/test/native-layout.js';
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

function render(source, width = 600, height = 400) {
  const svg = renderToStaticMarkup(createElement(NativePlot, { compiled: compileVisual(source), width, height }));
  assert.doesNotMatch(svg, /NaN|Infinity|undefined|(?:height|width|r)="-/);
  return svg;
}

test('native SVG clips each panel and draws the measure legend only once', () => {
  const svg = render(faceted('combo', data, { border: { enabled: true, style: 'dashed' }, background: true }));
  assert.equal(svg.match(/data-panel=/g).length, 2);
  assert.equal(svg.match(/overflow="hidden"/g).length, 4);
  assert.equal(svg.match(/fill="#f4f6f8"/g).length, 2);
  assert.doesNotMatch(svg, /stroke-dasharray|text-decoration/);
  assert.equal(svg.match(/>a<\/text>/g).length, 1);
  assert.equal(svg.match(/>b<\/text>/g).length, 1);
  assert.equal(svg.match(/data-hit="0"/g).length, 2);
  assert.equal(svg.match(/<path d="M[^"]+L/g).length, 2);
});

test('pie panels use the same category colors and one legend even with missing slices', () => {
  const source = faceted('pie');
  const { panels, legend } = nativeChart(compileVisual(source));
  assert.deepEqual(legend.map(item => item.name), ['A', 'B', 'C']);
  assert.equal(panels[0].chart.color(1), panels[1].chart.color(0));
  assert.equal(panels[1].chart.color(1), legend[2].color);
  config(source).dataLabels = { visibility: 'HIDDEN' };
  const svg = render(source);
  assert.equal(svg.match(/>B<\/text>/g).length, 1);
  assert.equal(svg.match(/<path d="M[^"]+A/g).length, 3);
});

test('small panels thin category labels, then hide labels without reversing the axes', () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ group: 'Category ' + i, region: 'Region', a: i * 10000 }));
  const source = faceted('bar', rows);
  config(source).dataLabels = { visibility: 'VISIBLE' };
  for (const orientation of ['VERTICAL', 'HORIZONTAL']) {
    config(source).orientation = orientation;
    const panel = nativeChart(compileVisual(source)).panels[0].chart;
    const narrow = cartesianLayout(panel, 160, 100);
    assert.ok(narrow.labels.length > 0 && narrow.labels.length < rows.length);
    const tiny = cartesianLayout(panel, 45, 24);
    assert.deepEqual(tiny.labels, []);
    assert.equal(tiny.showLabels, false);
    assert.ok(tiny.ticks.every(tick => !tick.text));
    assert.ok(tiny.top < tiny.bottom && tiny.left < tiny.right);
    assert.ok(tiny.bands.every(b => b.to > b.from));
  }
});

test('tiny cells keep the marks and suppress overflowing text and pie label lists', () => {
  const rows = data.map(row => ({ ...row, a: 1234567890, region: row.region.repeat(20) }));
  for (const kind of ['bar', 'line', 'pie']) {
    const source = faceted(kind, rows, { visibleRows: 5, visibleColumns: 4, gutter: true });
    config(source).dataLabels = { visibility: 'VISIBLE' };
    const svg = render(source, 240, 160);
    assert.equal(svg.match(/data-panel=/g).length, 2);
    assert.match(svg, /data-hit="1"/);
    assert.doesNotMatch(svg, /1,234,567,890|>50%<|>West|>East/);
    if (kind === 'pie') {
      const panel = nativeChart(compileVisual(source)).panels[0].chart;
      const tiny = pieLayout(panel, 50, 20);
      assert.deepEqual(tiny.labels, []);
      assert.ok(tiny.radius > 0 && tiny.radius <= 10 && tiny.lineHeight >= 0);
      assert.equal(pieLayout(panel, 300, 240).labels.length, 2);
    }
  }
});

test('native rejects a whole facet grid for an excluded feature, including a governed second axis', () => {
  for (const customize of [
    body => { body.chartConfiguration.forecastConfigurations = [{ periodsForward: 2, seasonality: 'NONE' }]; },
    body => { body.opensightReferenceLines = [{ value: 10, label: 'Goal', color: '#123456' }]; },
    body => { body.opensightFormatting = { rules: [{ fieldId: 'a', operator: 'gte', threshold: 100, color: '#123456', background: '#eeeeff' }] }; },
    body => { body.chartConfiguration.tooltip = { selectedTooltipType: 'DETAILED' }; },
    body => { body.opensightFormatting = { metricFormats: { a: { style: 'currency', currency: 'USD', decimalPlaces: 2 } } }; },
  ]) {
    const source = faceted('line', data, { gutter: true });
    customize(source.definition.lineChartVisual);
    const compiled = compileVisual(source);
    assert.throws(() => nativeChart(compiled), /does not support/);
    assert.equal(resolveRenderer('native').compile(source).rendererUsed, 'echarts');
  }
  const horizontal = faceted('bar');
  config(horizontal).orientation = 'HORIZONTAL';
  const compiled = compileVisual(horizontal);
  compiled.option.xAxis[1].axisLabel = { formatter: value => '$' + value };
  assert.throws(() => nativeChart(compiled), /does not support/);
});

test('unsupported kinds and incomplete panel data cannot render a partial native grid', () => {
  const unsupported = compileVisual(input('waterfall'));
  unsupported.model.facet = { id: 'region', column: 'region', dataSet: 'data' };
  assert.throws(() => nativeChart(unsupported), /does not support/);
  const compiled = compileVisual(faceted('combo'));
  compiled.option.series.at(-1).data.pop();
  assert.throws(() => nativeChart(compiled), /datum per panel row/);
});
