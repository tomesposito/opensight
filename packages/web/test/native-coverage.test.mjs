import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { compileVisual } from '../build/test/compiler.js';
import { resolveRenderer } from '../build/test/renderer.js';
import { nativeChart } from '../build/test/native-chart.js';
import { NativePlot } from '../build/test/native-renderer.js';
import { boxLayout, cartesianLayout, colorScale, heatmapLayout, funnelLayout, gaugeLayout, mapLayout, radarLayout, sankeyLayout, scatterLayout, treemapLayout, worldPaths, worldProjection } from '../build/test/native-layout.js';
import { DARK_THEME } from '../build/test/themes.js';
import { dim, input, measure } from './extra-input.mjs';

const config = source => Object.values(source.definition)[0].chartConfiguration;
const prepare = source => nativeChart(compileVisual(source));
function render(source, width = 520, height = 260) {
  const compiled = compileVisual(source);
  const svg = renderToStaticMarkup(createElement(NativePlot, { compiled, width, height }));
  assert.doesNotMatch(svg, /NaN|Infinity|undefined/);
  return svg;
}

// Exercise the same renderer decision and fixed-size surface as the built-in.
function coverage(kind, mark) {
  test(`native ${kind} accepts base input, draws SVG, and delegates excluded features`, () => {
    const source = input(kind);
    const result = resolveRenderer('native').compile(source);
    assert.equal(result.rendererUsed, 'native');
    assert.equal(nativeChart(result.compiled).model.kind, kind);
    assert.match(render(source), mark);
    const narrow = render({ ...source, theme: DARK_THEME }, 220, 170);
    assert.ok(narrow.includes(DARK_THEME.surface));
    assert.equal(resolveRenderer('native').compile({ ...source, selectRows: true }).rendererUsed, 'echarts');
    assert.match(render({ ...source, rows: [] }), /No results/);
    assert.match(render({ ...source, rows: null }), /Needs data/);
    const facet = ['combo', 'bar100'].includes(kind) ? { facet: {}, forecast: { enabled: true } } : { facet: {} };
    const references = { referenceLines: [{ value: 10, label: 'Goal', color: '#123456' }] };
    if (['combo', 'bar100', 'scatter'].includes(kind)) references.tooltipDetail = { type: 'detailed' };
    for (const excluded of [facet, { forecast: { enabled: true } }, references,
      { formatting: { rules: [{}] } }, { tooltipDetail: { type: 'detailed' } }]) {
      assert.throws(() => nativeChart({ ...result.compiled, model: { ...result.compiled.model, ...excluded } }), /does not support/);
    }
    config(source).tooltip = { selectedTooltipType: 'DETAILED' };
    assert.equal(resolveRenderer('native').compile(source).rendererUsed, 'echarts');
  });
}

coverage('funnel', /<path d="M[^"]+H[^"]+L[^"]+H[^"]+Z"/);
test('funnel centers stages without reordering increases and labels their value and share', () => {
  const stages = funnelLayout([10, 30], 120, 100);
  assert.deepEqual(stages.map(s => s.path), ['M40,0H80L120,50H0Z', 'M0,50H120L60,100H60Z']);
  assert.deepEqual(stages.map(s => s.share), [0.25, 0.75]);
  assert.equal(funnelLayout([0], 100, 80)[0].share, 0);
  assert.match(render(input('funnel')), /10 · 33.3%/);
});

coverage('gauge', /<path d="M[^"]+A[^"]+" stroke="#157f88"/);
test('gauge takes a dimensionless aggregate, clamps progress and retains the actual value', () => {
  const source = input('gauge', [{ a: 120 }]);
  config(source).opensightGauge = { min: -50, max: 50 };
  const layout = n => gaugeLayout(n, -50, 50, 400, 240, 12);
  const wide = gaugeLayout(50, 0, 100, 540, 198, 12);
  assert.ok(wide.y - 1.08 * wide.radius >= 0, 'the entire stroke fits above the ticks');
  assert.equal(layout(0).fraction, 0.5);
  assert.equal(layout(-70).fill, null);
  assert.equal(layout(120).fill, layout(120).track);
  assert.deepEqual(prepare(source).series[0].values, [120]);
  assert.match(render(source), />120<.*>-50<.*>50</);
  const empty = render(input('gauge', [{ a: null }]));
  assert.match(empty, />No value</);
  assert.equal(empty.match(/<path/g).length, 1);
});

coverage('bar100', />100%<.*<rect[^>]+fill="#157f88".*<rect[^>]+fill="#e5a046"/);
test('bar100 uses a fixed percent scale and a single stacked band even with zero totals', () => {
  const source = input('bar100', [{ group: 'A', a: 10, b: 30 }, { group: 'B', a: 0, b: 0 }]);
  config(source).orientation = 'HORIZONTAL';
  const chart = prepare(source);
  const layout = cartesianLayout(chart, 480, 220);
  assert.deepEqual(layout.data[1], [{ base: 25, tip: 100 }, { base: 0, tip: 0 }]);
  assert.equal(layout.ticks.at(-1).text, '100%');
  assert.equal(layout.at(100), layout.right);
  assert.equal(layout.bar(0, 0, 0, 25).y, layout.bar(0, 1, 25, 100).y);
  assert.equal(chart.series[1].format(chart.series[1].values[0]), '75%');
});

coverage('combo', /<rect[^>]+fill="#157f88".*<path[^>]+stroke="#e5a046"/);
test('combo centers the only bar under both lines on one signed scale with gaps', () => {
  const source = input('combo', [{ group: 'A', a: 2, b: 4, c: -10 }, { group: 'B', a: 1, b: null, c: 100 }]);
  config(source).fieldWells.comboChartAggregatedFieldWells.lineValues.push(measure('c'));
  const layout = cartesianLayout(prepare(source), 500, 300);
  const bar = layout.bar(0, 0, 0, 2);
  assert.equal(bar.x + bar.width / 2, layout.bands[0].center);
  assert.equal(bar.y, layout.at(2));
  assert.ok(layout.at(-10) <= layout.bottom && layout.at(100) >= layout.top);
  assert.equal(layout.data[1][1], null);
  assert.equal(render(source).match(/<path/g).length, 2);
});

coverage('waterfall', />Total<.*<rect[^>]+fill="#2e8b57".*<rect[^>]+fill="#2673c9"/);
test('waterfall floats signed deltas across zero and anchors the final total at zero', () => {
  const source = input('waterfall', [4, -10, 1].map((a, i) => ({ group: String(i), a })));
  const chart = prepare(source);
  const layout = cartesianLayout(chart, 500, 300);
  assert.deepEqual(layout.data[0].map(p => [p.base, p.tip]), [[0, 4], [-6, 4], [-6, -5], [-5, 0]]);
  assert.ok(layout.at(-6) <= layout.bottom);
  assert.deepEqual(chart.series[0].values, [4, -10, 1, -5]);
  assert.match(render(source), /fill="#d64545"/);
});
test('waterfall breakdowns take their synthetic subtotal bands from the compiled series', () => {
  const source = input('waterfall');
  config(source).fieldWells.waterfallChartAggregatedFieldWells.breakdowns = [dim('column')];
  const chart = prepare(source);
  assert.deepEqual(chart.categories, ['A', 'Y', 'B']);
  assert.deepEqual(chart.waterfall.map(p => [p.base, p.tip]), [[0, 10], [10, 30], [0, 30]]);
});

coverage('histogram', />Frequency<.*<rect[^>]+rx="0" fill="#157f88"/);
test('histogram uses compiled frequencies and contiguous equal-width bands, including empty bins', () => {
  const source = input('histogram', [1, 1, 10, null].map(a => ({ a })));
  config(source).fieldWells.histogramAggregatedFieldWells.opensightSample = [];
  config(source).opensightBins = 3;
  const chart = prepare(source);
  assert.deepEqual(chart.categories, ['1–4', '4–7', '7–10']);
  assert.deepEqual(chart.series[0].values, [2, 0, 1]);
  const layout = cartesianLayout(chart, 600, 250);
  const a = layout.bar(0, 0, 0, 2), b = layout.bar(1, 0, 0, 0);
  assert.equal(a.width, b.width);
  assert.ok(Math.abs(a.x + a.width - b.x) < 1e-9);
  assert.ok(layout.ticks.every(t => Number.isInteger(t.value)));
  assert.match(render({ ...source, rows: [{ a: null }] }), /No samples/);
});

coverage('scatter', /<circle cx="[^"]+" cy="[^"]+" r="6" fill="#157f88".*<circle[^>]+fill="#e5a046"/);
test('scatter uses independent scales, shared group colors, square-root sizes and omits missing coordinates', () => {
  const source = input('scatter', [
    { group: 'X', a: -2, b: 1000, size: 100 }, { group: 'X', a: 5, b: -50, size: 0 },
    { group: 'Y', a: null, b: 10, size: 5 },
  ]);
  const wells = config(source).fieldWells.scatterPlotCategoricallyAggregatedFieldWells;
  wells.size = [measure('size')];
  const chart = prepare(source);
  const { x, y, points } = scatterLayout(chart, 500, 250);
  assert.deepEqual(points.map(p => p.r), [9, 4]);
  assert.equal(chart.pointColors[0], chart.pointColors[1]);
  assert.ok(points[0].cx < x.at(0) && points[0].cy < y.at(0));
  assert.ok(points[1].cx > x.at(0) && points[1].cy > y.at(0));
  wells.category = [];
  assert.deepEqual(prepare(source).series[0].values, [-2, 5, null]);
});

coverage('heatmap', /<rect[^>]+fill-opacity="[^"]+"[^>]*><\/rect><text[^>]*>10</);
test('heatmap keeps the compiled axis order, leaves nulls blank and scales signed values', () => {
  const source = input('heatmap', [
    { group: 'A', column: 'X', a: -5 }, { group: 'B', column: 'X', a: 5 },
    { group: 'A', column: 'Y', a: 0 }, { group: 'B', column: 'Y', a: null },
  ]);
  const chart = prepare(source);
  const { cells } = heatmapLayout(chart, 500, 240);
  assert.equal(cells.length, 3);
  assert.equal(cells[0].y, cells[1].y);
  assert.ok(cells[0].x < cells[1].x && cells[0].y > cells[2].y);
  assert.equal(cells[0].x, cells[2].x);
  const scale = colorScale(chart.series[0].values);
  assert.ok(scale.opacity(-5) < scale.opacity(0) && scale.opacity(0) < scale.opacity(5));
  assert.equal(scale.opacity(5), 1);
});

coverage('treemap', /<rect[^>]+fill="#157f88".*<text[^>]+>A<.*<rect[^>]+fill="#e5a046"/);
test('treemap slices nested levels proportionally and skips zero-area leaves', () => {
  const source = input('treemap', [
    { group: 'A', sub: 'X', a: 1 }, { group: 'A', sub: 'Y', a: 3 },
    { group: 'B', sub: 'X', a: 4 }, { group: 'B', sub: 'Z', a: 0 },
  ]);
  config(source).fieldWells.treeMapAggregatedFieldWells.groups.push(dim('sub'));
  const chart = prepare(source);
  const leaves = treemapLayout(chart.tree.nodes, 400, 200);
  assert.deepEqual(leaves.map(l => [l.x, l.y, l.width, l.height]), [[0, 0, 200, 50], [0, 50, 200, 150], [200, 0, 200, 200]]);
  assert.deepEqual(leaves.map(l => l.group), [0, 0, 1]);
  assert.match(render(source), />A \/ Y</);
  assert.match(render(input('treemap', [{ group: 'Z', a: 0 }])), /No positive values/);
});

coverage('box', /<path d="M[^"]+V[^"]+".*<rect[^>]+fill-opacity="0.2".*<line[^>]+stroke-width="3"/);
test('box positions the compiler quartiles and leaves an all-null group empty', () => {
  const source = input('box', [0, 2, 3, 10, null].map((a, i) => ({ group: i === 4 ? 'B' : 'A', sample: i, a })));
  config(source).fieldWells.boxPlotAggregatedFieldWells.groupBy.push(dim('sample'));
  const compiled = compileVisual(source);
  assert.deepEqual(compiled.option.series[0].data[0], [0, 1.5, 2.5, 4.75, 10]);
  // Changing a compiled statistic must win over the still-available samples.
  compiled.option.series[0].data[0][2] = 3;
  const chart = nativeChart(compiled);
  assert.deepEqual(chart.categories, ['A', 'B']);
  assert.deepEqual(chart.series[2].values, [3, null]);
  const layout = cartesianLayout(chart, 480, 240);
  const boxes = boxLayout(chart, layout);
  assert.equal(boxes.length, 1);
  assert.equal(boxes[0].median, layout.at(3));
  assert.equal(boxes[0].y, layout.at(4.75));
  assert.equal(boxes[0].height, layout.at(1.5) - layout.at(4.75));
});

coverage('radar', /<polygon[^>]+points="[^"]+".*<path d="M[^"]+Z" stroke="#157f88"/);
test('radar scales each signed axis independently and splits color series at nulls', () => {
  const source = input('radar', [
    { group: 'A', team: 'One', a: 1 }, { group: 'B', team: 'One', a: -100 }, { group: 'C', team: 'One', a: 50 },
    { group: 'A', team: 'Two', a: 2 }, { group: 'B', team: 'Two', a: null }, { group: 'C', team: 'Two', a: 25 },
  ]);
  config(source).fieldWells.radarChartAggregatedFieldWells.color = [dim('team')];
  const chart = prepare(source);
  assert.deepEqual(chart.series.map(s => s.name), ['One · a', 'Two · a']);
  const { axes, polygons, cx, cy } = radarLayout(chart, 500, 300);
  assert.deepEqual(axes.map(a => a.anchor), ['middle', 'start', 'end']);
  assert.equal(polygons[0].points[0].y, (cy + axes[0].y) / 2);
  assert.deepEqual(polygons[0].points[1], { x: cx, y: cy });
  assert.equal(polygons[1].points[1], null);
  assert.match(polygons[0].path, /Z$/);
  assert.equal(polygons[1].path.match(/L/g).length, 1);
  assert.match(render(source), /<path[^>]+stroke="#e5a046"[^>]+fill="none"/);
});

coverage('sankey', /<path d="M[^"]+C[^"]+v[^"]+C[^"]+Z".*<rect[^>]+fill="#157f88"/);
test('sankey sums pairs, takes longest depth and stacks ribbons at a common flow scale', () => {
  const source = input('sankey', [
    { group: 'B', column: 'C', a: 6 }, { group: 'A', column: 'C', a: 2 },
    { group: 'A', column: 'B', a: 2 }, { group: 'A', column: 'B', a: 4 },
    { group: 'D', column: 'C', a: 1 },
  ]);
  const chart = prepare(source);
  assert.deepEqual(chart.series[0].values, [6, 2, 6, 1]);
  const { nodes, links } = sankeyLayout(chart.sankey, 480, 240);
  const [b, c, a, d] = nodes;
  assert.deepEqual([a.depth, b.depth, c.depth, d.depth], [0, 1, 2, 0]);
  assert.deepEqual(render(source).match(/<title>.*?<\/title>/g),
    ['<title>B · 6</title>', '<title>C · 9</title>', '<title>A · 8</title>', '<title>D · 1</title>']);
  assert.ok(a.y + a.height < d.y);
  assert.equal(links[0].height, b.height);
  assert.equal(links[2].height, 3 * links[1].height);
  assert.ok(Math.abs(c.inY - c.y - c.height) < 1e-9);
  assert.ok(Math.abs(a.outY - a.y - a.height) < 1e-9);
});

coverage('filledMap', /<path d="M[^"]+Z" data-country="France" fill="#157f88"/);
test('filled map preserves islands and holes, centers the overview and distinguishes missing data', () => {
  const paths = worldPaths();
  assert.ok(paths.find(p => p.name === 'Kyrgyzstan').path.includes('ZM'));
  assert.ok(paths.find(p => p.name === 'Japan').path.includes('ZM'));
  assert.deepEqual(worldProjection(362, 202, 20), { x: 181, y: 111, scale: 1 });
  const source = input('filledMap', [{ group: 'Japan', a: 0 }, { group: 'France', a: null }]);
  const svg = render(source);
  assert.match(svg, /fill-rule="evenodd"/);
  assert.match(svg, /data-country="Japan" fill="#157f88" fill-opacity="0.14"/);
  assert.match(svg, /data-country="France" fill="[^"]+" fill-opacity="0.08"/);
  assert.equal(svg.match(/data-country=/g).length, paths.length);
  assert.doesNotMatch(svg, /<image|href=/);
});

coverage('pointMap', /data-country="France".*<circle cx="[^"]+" cy="[^"]+" r="[^"]+" fill="#157f88"/);
test('point map projects latitude north, longitude east and fits sized points at the world boundaries', () => {
  const source = input('pointMap', [
    { lat: 0, lon: 0, a: 0 }, { lat: 90, lon: 180, a: 100 }, { lat: -90, lon: -180, a: 2500 },
  ]);
  const chart = prepare(source);
  assert.equal(chart.categories[1], '90°, 180°');
  const { points } = mapLayout(chart, 412, 232);
  assert.deepEqual(points, [{ cx: 206, cy: 116, r: 3 }, { cx: 386, cy: 26, r: 8 }, { cx: 26, cy: 206, r: 25 }]);
  assert.doesNotMatch(render(source), /<image|href=/);
});

test('native uses the compiled currency formatter for waterfall ticks', () => {
  const source = input('waterfall');
  source.definition.waterfallChartVisual.opensightFormatting = {
    metricFormats: { a: { style: 'currency', currency: 'USD', decimalPlaces: 2 } },
  };
  const compiled = compileVisual(source);
  assert.equal(compiled.option.yAxis.axisLabel.formatter(7), '$7.00');
  assert.equal(resolveRenderer('native').compile(source).rendererUsed, 'native');
  const { ticks } = cartesianLayout(nativeChart(compiled), 520, 260);
  const svg = render(source);
  for (const { value, text } of ticks) {
    assert.equal(text, compiled.option.yAxis.axisLabel.formatter(value));
    assert.ok(svg.includes('>' + text + '</text>'));
  }
});

test('word cloud and narrative insights stay outside chart coverage', () => {
  for (const kind of ['wordCloud', 'insight']) {
    assert.throws(() => prepare(input(kind)), /does not support/);
  }
});
