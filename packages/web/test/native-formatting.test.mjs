import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { compileVisual } from '../build/test/compiler.js';
import { nativeChart } from '../build/test/native-chart.js';
import { cartesianLayout, scatterLayout, textWidth } from '../build/test/native-layout.js';
import { NativePlot } from '../build/test/native-renderer.js';
import { resolveRenderer } from '../build/test/renderer.js';
import { dim, input, measure } from './extra-input.mjs';

const body = source => Object.values(source.definition)[0];
const config = source => body(source).chartConfiguration;
const currency = { style: 'currency', currency: 'USD', decimalPlaces: 2 };
function visual(kind, rows) {
  if (!['bar', 'line', 'pie'].includes(kind)) return input(kind, rows);
  return { source: 'bundle', path: '$.test', bindings: {}, rows: rows ?? input('area').rows,
    definition: { [kind + 'ChartVisual']: { visualId: kind, chartConfiguration: {
      fieldWells: { [kind + 'ChartAggregatedFieldWells']: { category: [dim('group')], values: [measure('a')] } },
    } } } };
}
function native(source) {
  const { compiled, rendererUsed } = resolveRenderer('native').compile(source);
  assert.equal(rendererUsed, 'native');
  return { compiled, chart: nativeChart(compiled) };
}
const svg = (compiled, width = 760, height = 300) =>
  renderToStaticMarkup(createElement(NativePlot, { compiled, width, height }));

for (const kind of ['bar', 'line', 'area', 'waterfall', 'box', 'histogram']) {
  test('native ' + kind + ' uses governed tick text without changing values or positions', () => {
    const source = visual(kind);
    if (kind === 'bar') config(source).orientation = 'HORIZONTAL';
    const layout = chart => cartesianLayout(chart, 760, 300).ticks;
    const plain = layout(native(source).chart);
    body(source).opensightFormatting = { metricFormats: { a: currency } };
    const { compiled, chart } = native(source);
    const axis = chart.model.horizontal ? compiled.option.xAxis : compiled.option.yAxis;
    const ticks = layout(chart);
    const geometry = list => list.map(({ value, pos }) => [value, pos]);
    assert.deepEqual(geometry(ticks), geometry(plain));
    const markup = svg(compiled);
    for (const tick of ticks) {
      assert.equal(tick.text, axis.axisLabel.formatter(tick.value));
      assert.ok(markup.includes('>' + tick.text + '</text>'));
    }
  });
}

test('native uses independent x and y callbacks on scatter and a date callback on combo', () => {
  // The current metric schema emits numeric formats only. Exercise the
  // value-axis function contract with a UTC date on a real compiled axis.
  const date = n => new Date(n * 86400000).toISOString().slice(0, 10);
  const combo = compileVisual(visual('combo'));
  combo.option.yAxis.axisLabel = { formatter: date };
  combo.option.xAxis.axisLabel = { formatter: assert.fail };
  const { ticks } = cartesianLayout(nativeChart(combo), 760, 300);
  assert.deepEqual(ticks.map(t => t.text), ticks.map(t => date(t.value)));
  assert.match(svg(combo), />1970-01-01<\/text>/);
  const scatter = compileVisual(visual('scatter'));
  scatter.option.xAxis.axisLabel = { formatter: n => n + 2000 };
  scatter.option.yAxis.axisLabel = { formatter: n => '$' + n };
  const { x, y, labels, yLabels } = scatterLayout(nativeChart(scatter), 760, 300);
  assert.deepEqual(labels.map(l => l.text), x.ticks.map(n => String(n + 2000)));
  assert.deepEqual(yLabels, y.ticks.map(n => '$' + n));
  assert.match(svg(scatter), />2000<\/text>/);
  assert.match(svg(scatter), />\$0<\/text>/);
});

test('native fits long governed labels and preserves the literal percentage scale', () => {
  const source = visual('bar100');
  body(source).opensightFormatting = { metricFormats: { a: currency } };
  const { compiled, chart } = native(source);
  assert.equal(compiled.option.yAxis.axisLabel.formatter, '{value}%');
  assert.equal(cartesianLayout(chart, 420, 260).ticks.at(-1).text, '100%');
  for (const horizontal of [false, true]) {
    const source = visual('bar');
    if (horizontal) config(source).orientation = 'HORIZONTAL';
    const compiled = compileVisual(source);
    const axis = horizontal ? compiled.option.xAxis : compiled.option.yAxis;
    axis.axisLabel = { formatter: n => 'Long label '.repeat(20) + n };
    const chart = nativeChart(compiled);
    const { left, ticks } = cartesianLayout(chart, 225, 180);
    assert.ok(ticks.some(t => t.text.endsWith('…')));
    for (const { text, labelPos } of ticks) {
      const w = textWidth(text, chart.theme.size);
      assert.ok(horizontal ? labelPos >= w / 2 && labelPos + w / 2 <= 225 : w <= left - 10);
    }
  }
});

test('native rejects broken governed formatters at preparation and on size-dependent ticks', () => {
  const compiled = compileVisual(visual('bar'));
  for (const formatter of [() => { throw new Error('bad format'); }, () => false, () => ({}), () => undefined]) {
    compiled.option.yAxis.axisLabel = { formatter };
    assert.throws(() => nativeChart(compiled), /governed axis/i);
  }
  compiled.option.yAxis.axisLabel = { formatter: n => n === 0 ? 0 : null };
  const chart = nativeChart(compiled);
  assert.throws(() => cartesianLayout(chart, 450, 250), /governed axis/);
});
