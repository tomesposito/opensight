import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { create } from 'react-test-renderer';
import { compileVisual } from '../build/test/compiler.js';
import { nativeChart } from '../build/test/native-chart.js';
import { cartesianLayout, scatterLayout, textWidth } from '../build/test/native-layout.js';
import { NativePlot } from '../build/test/native-renderer.js';
import { resolveRenderer } from '../build/test/renderer.js';
import { dim, input, measure } from './extra-input.mjs';

const rows = [10, 23, 12, 35, 21, 43].map((a, i) => ({ month: '2025-0' + (i + 1), a, b: 100 - a }));
const goal = { value: 80, label: 'Target', color: '#ad3129' };
const body = source => Object.values(source.definition)[0];
const config = source => body(source).chartConfiguration;
const wells = source => Object.values(config(source).fieldWells)[0];

function visual(kind, data = rows) {
  if (kind !== 'bar' && kind !== 'line') return input(kind, data);
  return { source: 'bundle', path: '$.test', bindings: {}, rows: data,
    definition: { [kind + 'ChartVisual']: { visualId: kind, chartConfiguration: {
      fieldWells: { [kind + 'ChartAggregatedFieldWells']: { category: [dim('month')], values: [measure('a')] } },
    } } } };
}

function forecast(kind, data = rows, options = {}) {
  const source = visual(kind, data);
  wells(source).category = [{ dateDimensionField: { ...dim('month').categoricalDimensionField, dateGranularity: 'MONTH' } }];
  config(source).forecastConfigurations = [{ periodsForward: 3, periodsBackward: 3, predictionInterval: 90, seasonality: 'NONE', ...options }];
  return source;
}

function reference(kind, lines = [goal]) {
  const source = visual(kind, rows.map(row => ({ ...row, group: row.month })));
  body(source).opensightReferenceLines = lines;
  return source;
}

function native(source) {
  const { compiled, rendererUsed } = resolveRenderer('native').compile(source);
  assert.equal(rendererUsed, 'native');
  const chart = nativeChart(compiled);
  const svg = renderToStaticMarkup(createElement(NativePlot, { compiled, width: 750, height: 300 }));
  assert.doesNotMatch(svg, /NaN|Infinity|undefined/);
  return { compiled, chart, svg };
}

for (const kind of ['bar', 'bar100', 'line', 'area', 'combo', 'scatter']) {
  test('native ' + kind + ' draws each compiled reference line once on the y scale', () => {
    const { compiled, chart, svg } = native(reference(kind, [goal, { value: 20, label: '', color: '#25659b' }]));
    const marks = compiled.option.series[0].markLine.data;
    assert.deepEqual(chart.referenceLines, marks.map(m => ({ value: m.yAxis, label: m.name, color: m.lineStyle.color })));
    assert.equal(chart.referenceLines[1].label, '20');
    const layout = (kind === 'scatter' ? scatterLayout : cartesianLayout)(chart, 750, 300);
    const { left, right, top, bottom, references } = layout;
    const y = (kind === 'scatter' ? layout.y.at : layout.at)(goal.value);
    assert.deepEqual(references[0].line, { x1: left, x2: right, y1: y, y2: y });
    assert.ok(y >= top && y <= bottom);
    assert.equal(svg.match(/stroke-dasharray=/g).length, 2);
    assert.match(svg, /stroke="#ad3129" stroke-dasharray=/);
    assert.match(svg, /fill="#ad3129"[^>]*>Target<\/text>/);
    assert.match(svg, /fill="#25659b"[^>]*>20<\/text>/);
  });
}

test('native outlying references extend the value axis and keep long labels inside both orientations', () => {
  for (const kind of ['bar', 'scatter']) for (const horizontal of kind === 'bar' ? [false, true] : [false]) {
    const lines = [-800, 1200].map(value => ({ ...goal, label: 'Wide target '.repeat(30), value }));
    const source = reference(kind, lines);
    if (horizontal) config(source).orientation = 'HORIZONTAL';
    const { chart, compiled } = native(source);
    const { size } = chart.theme;
    const layout = (kind === 'scatter' ? scatterLayout : cartesianLayout)(chart, 260, 180);
    const { left, right, top, bottom } = layout;
    const at = kind === 'scatter' ? layout.y.at : layout.at;
    if (kind === 'scatter') assert.ok(layout.x.ticks.at(-1) < 100);
    for (const [i, { line, x, y, text, textAnchor }] of layout.references.entries()) {
      const value = lines[i].value, pos = at(value);
      assert.equal(compiled.option.series[0].markLine.data[i][horizontal ? 'xAxis' : 'yAxis'], value);
      if (horizontal) {
        assert.deepEqual(line, { x1: pos, x2: pos, y1: top, y2: bottom });
        assert.ok(pos >= left && pos <= right);
      } else assert.ok(pos >= top && pos <= bottom);
      assert.match(text, /…$/);
      const width = textWidth(text, size), start = textAnchor === 'end' ? x - width : x;
      assert.ok(start >= left && start + width <= right);
      assert.ok(y - size / 2 >= top && y + size / 2 <= bottom);
    }
  }
});

test('native percent bars keep the 0–100 domain and clip only outside references', () => {
  const source = reference('bar100', [-1, 0, 100, 101].map(value => ({ ...goal, value, label: '' })));
  config(source).orientation = 'HORIZONTAL';
  const { chart, svg } = native(source);
  const layout = cartesianLayout(chart, 420, 260);
  assert.deepEqual([layout.ticks[0].value, layout.ticks.at(-1).value], [0, 100]);
  assert.deepEqual(layout.references.map(r => r.text), ['0', '100']);
  assert.deepEqual(layout.references.map(r => r.line.x1), [layout.left, layout.right]);
  assert.equal(svg.match(/stroke-dasharray=/g).length, 2);
});

test('a narrow plot reserves the forecast horizon and moves bar labels clear of reference lines', () => {
  const line = nativeChart(compileVisual(forecast('line')));
  const { labels } = cartesianLayout(line, 280, 240);
  assert.equal(labels.at(-1).text, '2025-09');
  assert.ok(labels.length < line.categories.length);
  const bar = nativeChart(compileVisual(reference('bar', [{ ...goal, value: 25 }])));
  const layout = cartesianLayout(bar, 280, 240);
  const box = layout.bar(0, 0, 0, 22);
  const { y } = layout.barLabel(box, '22');
  assert.ok(y < box.y && Math.abs(y - layout.references[0].line.y1) > bar.theme.size / 2);
});

test('native references repeat once in every supported facet panel', () => {
  for (const kind of ['bar', 'bar100', 'line', 'area', 'combo']) {
    const source = reference(kind);
    wells(source).smallMultiples = [dim('region')];
    source.rows = source.rows.map((row, i) => ({ ...row, region: i % 2 ? 'East' : 'West' }));
    const { chart, svg } = native(source);
    assert.deepEqual(chart.panels.map(p => p.chart.referenceLines), [[goal], [goal]]);
    assert.equal(svg.match(/>Target<\/text>/g).length, 2);
  }
});

function checkForecast(compiled, chart, panel = 0) {
  const { series, xAxis } = compiled.option;
  assert.deepEqual(chart.categories, (Array.isArray(xAxis) ? xAxis[panel] : xAxis).data);
  for (const [mi, { forecast, values }] of chart.series.entries()) {
    const part = name => series.find(s => s.id === 'forecast-' + name + '-' + panel + '-' + mi);
    const seg = part('seg'), lo = part('band-lo'), hi = part('band-hi');
    assert.deepEqual(values, series[panel * chart.series.length + mi].data);
    assert.equal(chart.categories.length, values.length + compiled.model.forecast.periodsForward);
    assert.deepEqual(forecast.points, seg.data);
    assert.equal(forecast.color, seg.lineStyle.color);
    assert.deepEqual(forecast.band.lower, lo.data);
    assert.deepEqual(forecast.band.upper, lo.data.map((v, i) => v === null ? null : v + hi.data[i]));
    assert.equal(forecast.dividerIndex, seg.markLine?.data[0].xAxis);
  }
}

for (const kind of ['line', 'area']) {
  test('native ' + kind + ' uses compiled forecast values, bands, labels and divider', () => {
    const { compiled, chart, svg } = native(forecast(kind));
    checkForecast(compiled, chart);
    assert.deepEqual(chart.categories.slice(-3), ['2025-07', '2025-08', '2025-09']);
    const { points, dividerIndex, band } = chart.series[0].forecast;
    assert.deepEqual(points.map(p => p?.forecastKind), [undefined, undefined, undefined, 'fit', 'fit', 'join', 'future', 'future', 'future']);
    assert.equal(dividerIndex, 5);
    const { bands, at, forecasts, top, bottom } = cartesianLayout(chart, 750, 300);
    assert.equal(forecasts[0].divider, bands[5].center);
    assert.ok(band.upper.at(-1) > Math.max(...chart.series[0].values));
    assert.ok(at(band.upper.at(-1)) >= top && at(band.lower.at(-1)) <= bottom);
    assert.equal(forecasts[0].polygons[0].split(' ')[0], bands[5].center + ',' + at(band.lower[5]));
    assert.match(svg, /<polygon [^>]*fill-opacity="0.16"/);
    assert.match(svg, /<path [^>]*fill="none"[^>]*stroke-dasharray=/);
    assert.equal(svg.includes('fill-opacity="0.14"'), kind === 'area');
    assert.equal(svg.match(/stroke="#98a4ab"/g).length, 1);
    assert.match(svg, /data-hit="8"/);
    assert.match(svg, />2025-09<\/text>/);
  });

  test('native ' + kind + ' reads separate compiled forecasts for each panel and measure alongside references', () => {
    const source = forecast(kind, rows.flatMap((row, i) => [
      { ...row, region: 'West' }, ...(i < 5 ? [{ ...row, a: 1000 + row.a, region: 'East' }] : []),
    ]));
    body(source).opensightReferenceLines = [goal];
    wells(source).smallMultiples = [dim('region')];
    wells(source).values.push(measure('b'));
    const { compiled, chart, svg } = native(source);
    assert.deepEqual(chart.panels.map(p => p.chart.categories.length), [9, 8]);
    chart.panels.forEach((p, panel) => checkForecast(compiled, p.chart, panel));
    assert.equal(svg.match(/fill-opacity="0.16"/g).length, 4);
    assert.equal(svg.match(/stroke="#98a4ab"/g).length, 2);
    assert.equal(svg.match(/>Target<\/text>/g).length, 2);
    compiled.option.series.at(-1).xAxisIndex = 0;
    assert.throws(() => nativeChart(compiled), /misaligned/);
  });
}

test('native tooltip matches the compiler for fit, join and future periods without phantom actuals', async t => {
  const compiled = compileVisual(forecast('line'));
  const { series, tooltip } = compiled.option;
  const seg = series.find(s => s.id === 'forecast-seg-0-0');
  const old = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let renderer;
  t.after(async () => {
    await act(() => renderer.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = old;
  });
  await act(() => { renderer = create(createElement(NativePlot, { compiled, width: 600, height: 260 })); });
  const content = node => typeof node === 'string' ? node : node.children.map(content).join(' ');
  for (const i of [3, 5, 6]) {
    await act(() => renderer.root.findByProps({ 'data-hit': i }).props.onPointerEnter());
    const text = content(renderer.root.findByProps({ role: 'tooltip' }));
    const data = seg.data[i];
    const expected = tooltip.formatter([{ seriesId: seg.id, seriesName: seg.name, value: data.value, data }]);
    assert.ok(text.includes(compiled.option.xAxis.data[i]));
    if (i === 5) {
      assert.doesNotMatch(text, /Forecast/);
      assert.match(text, /a 43/);
    } else {
      assert.ok(text.includes(expected), text);
      assert.match(text, i === 3 ? /a 35.*a \(Forecast fit\):/ : /a \(Forecast\): .* · 90% interval .*–/);
    }
    assert.doesNotMatch(text, /No value/);
  }
});

test('native uses the compiled segment and labels even if their values change independently of history', () => {
  const compiled = compileVisual(forecast('line'));
  const seg = compiled.option.series.at(-1);
  seg.data[3].value = -810;
  seg.data[6] = { forecastKind: 'future', value: 200, lower: -865, upper: 1400 };
  compiled.option.series[1].data[6] = -865;
  compiled.option.series[2].data[6] = 2265;
  compiled.option.xAxis.data[6] = 'Compiled future label';
  const chart = nativeChart(compiled);
  const { at, top, bottom, forecasts } = cartesianLayout(chart, 750, 300);
  assert.equal(chart.categories[6], 'Compiled future label');
  assert.equal(forecasts[0].segments[0][0].y, at(-810));
  assert.equal(forecasts[0].segments[0][3].y, at(200));
  assert.ok(at(-865) <= bottom && at(1400) >= top);
});

test('native splits forecast strokes and polygons at nulls and preserves reordered joins', () => {
  for (const data of [[...rows].reverse(), [...rows.slice(0, -1), { ...rows.at(-1), a: null }]]) {
    const { chart, compiled, svg } = native(forecast('area', data));
    checkForecast(compiled, chart);
    const { forecasts, bands } = cartesianLayout(chart, 750, 300);
    assert.equal(forecasts[0].segments.length, 2);
    assert.equal(forecasts[0].segments[1][0].x, bands[6].center);
    assert.equal(forecasts[0].divider, bands[5].center);
    assert.equal(forecasts[0].polygons.length, 2);
    assert.equal(svg.match(/stroke-dasharray="6 4"/g).length, 2);
  }
});

test('native backward-only fits have no band, future categories or divider', () => {
  const { chart, svg } = native(forecast('line', rows, { periodsForward: 0 }));
  assert.equal(chart.categories.length, rows.length);
  assert.equal(chart.series[0].forecast.points[3].forecastKind, 'fit');
  assert.match(svg, /stroke-dasharray="6 4"/);
  assert.doesNotMatch(svg, /#98a4ab|<polygon/);
});

test('native keeps plain actuals when the compiler skips forecasting, including in individual panels and measures', () => {
  const short = rows.slice(0, 3);
  const { chart, svg, compiled } = native(forecast('area', short));
  assert.match(compiled.forecastNote, /Not enough history/);
  assert.equal(chart.series[0].forecast, undefined);
  assert.deepEqual(chart.categories, short.map(row => row.month));
  assert.doesNotMatch(svg, /Not enough history|stroke-dasharray|<polygon|data-hit="3"/);
  const source = forecast('line', [...short.map(row => ({ ...row, region: 'East' })),
    ...rows.map(row => ({ ...row, a: null, region: 'West' }))]);
  wells(source).smallMultiples = [dim('region')];
  wells(source).values.push(measure('b'));
  const { chart: { panels }, svg: grid } = native(source);
  assert.deepEqual(panels.map(p => p.chart.categories.length), [3, 9]);
  assert.deepEqual(panels.map(p => p.chart.series.map(s => !!s.forecast)), [[false, false], [false, true]]);
  assert.doesNotMatch(grid, /#98a4ab/);
  assert.equal(grid.match(/<polygon/g).length, 1);
});

test('incomplete, inconsistent and unpaired compiled forecast parts reject the whole chart', () => {
  for (const change of [
    ({ series }) => series.pop(),
    ({ series }) => series.splice(2, 1),
    ({ series }) => series.push(series[1]),
    ({ series }) => { series[1].stack = 'different'; },
    ({ series }) => { series[1].data[0] = 10; },
    ({ series }) => { series[2].data[6] = Infinity; },
    ({ series }) => { series[2].data[6] += 1; },
    ({ series }) => { series[2].data.pop(); },
    ({ series }) => { series[3].id = 'forecast-seg-9-0'; },
    ({ series }) => { series[3].type = 'bar'; },
    ({ series }) => { series[3].data.pop(); },
    ({ series }) => { series[3].data[3].forecastKind = 'unknown'; },
    ({ series }) => { series[3].data[5] = null; },
    ({ series }) => { series[3].data[6] = null; },
    ({ series }) => { series[3].data[6].value = NaN; },
    ({ series }) => { delete series[3].data[6].lower; },
    ({ series }) => { series[3].markLine.data[0].xAxis = 2; },
    ({ series }) => { delete series[3].markLine; },
    ({ xAxis }) => { xAxis.data.pop(); },
    ({ xAxis }) => { delete xAxis.data[7]; },
  ]) {
    const compiled = compileVisual(forecast('line'));
    change(compiled.option);
    assert.throws(() => nativeChart(compiled), Error, String(change));
  }
});

test('native declines rules, detailed tooltips and governed value axes with either overlay', () => {
  for (const build of [() => reference('bar'), () => forecast('line'), () => forecast('area')]) {
    for (const [reason, customize] of [
      [/conditional formatting/, s => { body(s).opensightFormatting = { rules: [
        { fieldId: 'a', operator: 'gte', threshold: 15, color: '#123456', background: '#eeeeff' },
      ] }; }],
      [/detailed tooltips/, s => { config(s).tooltip = { selectedTooltipType: 'DETAILED' }; }],
      [/governed/, s => { body(s).opensightFormatting = { metricFormats: { a: { style: 'currency', currency: 'USD', decimalPlaces: 2 } } }; }],
    ]) {
      const source = build();
      customize(source);
      assert.throws(() => nativeChart(compileVisual(source)), reason);
      assert.equal(resolveRenderer('native').compile(source).rendererUsed, 'echarts');
    }
  }
});
