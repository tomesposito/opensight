import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement } from 'react';
import { create } from 'react-test-renderer';
import { renderToStaticMarkup } from 'react-dom/server';
import { compileVisual } from '../build/test/compiler.js';
import { init } from '../build/test/echarts.js';
import { nativeChart } from '../build/test/native-chart.js';
import { cartesianLayout, scatterLayout, textWidth } from '../build/test/native-layout.js';
import { NativePlot, NativeVisual } from '../build/test/native-renderer.js';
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
  const before = scatterLayout(nativeChart(scatter), 760, 300);
  scatter.option.xAxis.axisLabel = { formatter: n => n + 2000 };
  scatter.option.yAxis.axisLabel = { formatter: n => '$' + n };
  const { x, y, labels, yLabels } = scatterLayout(nativeChart(scatter), 760, 300);
  for (const [axis, original] of [[x, before.x], [y, before.y]]) {
    assert.deepEqual(axis.ticks, original.ticks);
    assert.deepEqual(axis.ticks.map(axis.at), original.ticks.map(original.at));
  }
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

const rule = { fieldId: 'a', operator: 'lt', threshold: 15, color: '#ab1436', background: '#ffeedd' };
const other = { ...rule, fieldId: 'b', operator: 'eq', threshold: 20, color: '#13715b' };

function compareColors(source) {
  const { compiled, chart } = native(source);
  const ec = init(null, undefined, { renderer: 'svg', ssr: true, width: 760, height: 300 });
  try {
    ec.setOption(compiled.option);
    const markup = svg(compiled);
    assert.ok(!markup.includes(rule.background));
    const plots = chart.panels?.map(p => p.chart) ?? [chart];
    compiled.option.series.forEach(({ data, type }, seriesIndex) => {
      const count = type === 'scatter' ? 1 : chart.model.measures.length;
      const plot = plots[Math.floor(seriesIndex / count)];
      const series = plot.series[seriesIndex % count];
      assert.deepEqual(series.colors, data.map(item => item?.itemStyle?.color));
      data.forEach((_, dataIndex) => {
        const color = type === 'scatter' ? plot.pointColors[dataIndex]
          : type === 'pie' || type === 'funnel' ? plot.color(dataIndex)
          : series.colors[dataIndex] ?? series.color;
        assert.equal(color, ec.getVisual({ seriesIndex, dataIndex }, 'color'));
        assert.ok(markup.includes('fill="' + color + '"'), type + ' ' + color);
      });
    });
    return chart;
  } finally {
    ec.dispose();
  }
}

for (const kind of ['bar', 'line', 'area', 'combo', 'bar100', 'scatter', 'pie', 'funnel']) {
  test('native ' + kind + ' matches ECharts datum colors and unstyled palette entries', () => {
    const source = visual(kind);
    body(source).opensightFormatting = { rules: [rule, ...(kind === 'scatter' ? [] : [other])] };
    const chart = compareColors(source);
    assert.deepEqual(chart.series[0].colors, [rule.color, undefined]);
    if (kind === 'bar100') {
      // 10 out of 40 matches < 15 on the supplied value, never on its share.
      assert.deepEqual(chart.series[0].values, [25, 50]);
    }
    if (kind === 'combo' || kind === 'bar100') assert.deepEqual(chart.series[1].colors, [undefined, other.color]);
  });
}

test('native uses the right series and local row in every conditional panel', () => {
  for (const kind of ['bar', 'line', 'area', 'combo', 'bar100', 'pie']) {
    const source = visual(kind, [
      { group: 'A', region: 'West', a: 10, b: 30 }, { group: 'B', region: 'East', a: 20, b: 20 },
      { group: 'B', region: 'West', a: 32, b: 20 }, { group: 'A', region: 'East', a: 12, b: 14 },
    ]);
    Object.values(config(source).fieldWells)[0].smallMultiples = [dim('region')];
    body(source).opensightFormatting = { rules: [rule, other] };
    const { panels } = compareColors(source);
    assert.deepEqual(panels.map(p => p.chart.series[0].colors), [[rule.color, undefined], [undefined, rule.color]]);
  }
});

test('native retains conditional markers in dense lines and handles rules on the scatter y measure', () => {
  const source = visual('line', Array.from({ length: 40 }, (_, i) => ({ group: String(i), a: i })));
  body(source).opensightFormatting = { rules: [rule] };
  const { compiled } = native(source);
  assert.equal(svg(compiled).match(/<circle[^>]+fill="#ab1436"/g).length, 15);
  const scatter = visual('scatter');
  body(scatter).opensightFormatting = { rules: [other] };
  assert.equal(compareColors(scatter).pointColors[1], other.color);
});

test('native refuses missing or malformed conditional data and kinds without compiled rule colors', () => {
  const source = visual('bar');
  body(source).opensightFormatting = { rules: [rule] };
  for (const corrupt of [data => data.pop(), data => data.reverse(), data => { data[0].itemStyle.color = null; }]) {
    const compiled = compileVisual(source);
    corrupt(compiled.option.series[0].data);
    assert.throws(() => nativeChart(compiled), /conditional/);
  }
  for (const kind of ['gauge', 'waterfall', 'treemap', 'radar', 'box', 'histogram', 'sankey', 'heatmap', 'filledMap', 'pointMap']) {
    const source = visual(kind);
    body(source).opensightFormatting = { rules: [rule] };
    assert.throws(() => nativeChart(compileVisual(source)), /conditional formatting/);
    assert.equal(resolveRenderer('native').compile(source).rendererUsed, 'echarts');
  }
});

test('a measured tick failure delegates the visual and a new compilation recovers', async t => {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const Observer = globalThis.ResizeObserver;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  const element = compiled => createElement(NativeVisual, { compiled, chart: nativeChart(compiled), fallback: 'ECharts' });
  const compiled = compileVisual(visual('bar'));
  compiled.option.yAxis.axisLabel = { formatter: n => n === 0 ? '0' : {} };
  let view;
  t.after(async () => {
    await act(() => view?.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
    globalThis.ResizeObserver = Observer;
  });
  await act(() => {
    view = create(element(compiled), { createNodeMock: () => ({ clientWidth: 640, clientHeight: 310 }) });
  });
  assert.deepEqual(view.toJSON().children, ['ECharts']);
  await act(() => view.update(element(compileVisual(visual('bar')))));
  assert.equal(view.root.findByProps({ role: 'img' }).type, 'svg');
});

test('governed horizontal bars retain the largest label when the outside gutter is too narrow', () => {
  const source = visual('bar', [{ group: 'North', a: 4800 }, { group: 'West', a: 1200 }]);
  config(source).orientation = 'HORIZONTAL';
  config(source).dataLabels = { visibility: 'VISIBLE' };
  body(source).opensightFormatting = { metricFormats: { a: currency } };
  const { chart, compiled } = native(source);
  for (const width of [265, 620]) {
    const layout = cartesianLayout(chart, width, 260);
    const box = layout.bar(0, 0, 0, 4800);
    const label = layout.barLabel(box, '$4,800.00');
    assert.equal(label.inside, true);
    assert.ok(label.x < box.x + box.width && label.x - textWidth('$4,800.00', chart.theme.size) > box.x);
    assert.match(svg(compiled, width, 260), />\$4,800\.00<\/text>/);
  }
});
