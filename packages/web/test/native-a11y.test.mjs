import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { create } from 'react-test-renderer';
import { compileVisual } from '../build/test/compiler.js';
import { chartSummary, contrastRatio, pointDescription, seriesCue } from '../build/test/native-a11y.js';
import { nativeChart, visibleChart } from '../build/test/native-chart.js';
import { NativePlot } from '../build/test/native-renderer.js';
import { DARK_THEME, LIGHT_THEME, PALETTES } from '../build/test/themes.js';
import { dim, input, measure } from './extra-input.mjs';

test('native contrast uses WCAG relative luminance in either foreground order', () => {
  assert.equal(contrastRatio('#000000', '#FFFFFF'), 21);
  assert.equal(contrastRatio('#19384a', '#19384A'), 1);
  assert.equal(contrastRatio('#ff0000', '#ffffff').toFixed(2), '4.00');
  assert.equal(contrastRatio('#ffffff', '#777777').toFixed(2), '4.48');
  assert.equal(contrastRatio('#777777', '#ffffff'), contrastRatio('#ffffff', '#777777'));
});

test('native contrast rejects malformed colors on either side', () => {
  for (const color of ['white', '#fff', '#12345678', '123456', '#ff00gg', ' #000000', null]) {
    assert.throws(() => contrastRatio(color, '#ffffff'), /#rrggbb/);
    assert.throws(() => contrastRatio('#000000', color), /#rrggbb/);
  }
});

for (const [name, theme] of [['light', LIGHT_THEME], ['dark', DARK_THEME]]) {
  test(`native ${name} text meets 4.5:1 against both surface and background`, () => {
    assert.ok(contrastRatio(theme.textColor, theme.surface) >= 4.5);
    assert.ok(contrastRatio(theme.textColor, theme.background) >= 4.5);
  });
}

for (const [name, palette] of Object.entries(PALETTES)) {
  test(`native ${name} series have 3:1 contrast or a unique non-color cue`, () => {
    const { surface } = name === 'dusk' ? DARK_THEME : LIGHT_THEME;
    const cues = palette.map((_, i) => seriesCue(i));
    for (const [i, color] of palette.entries()) {
      const unique = cues.every((cue, j) => j === i || cue.dash !== cues[i].dash || cue.marker !== cues[i].marker);
      const ratio = contrastRatio(color, surface);
      assert.ok(ratio >= 3 || unique, `${color} has only ${ratio.toFixed(2)}:1 contrast on ${surface} and repeats a cue`);
    }
  });
}

test('color is never the only cue for any built-in line or area palette index', () => {
  const count = Math.max(...Object.values(PALETTES).map(palette => palette.length));
  const cues = Array.from({ length: count }, (_, i) => seriesCue(i));
  assert.equal(new Set(cues.map(cue => cue.marker)).size, count);
  assert.equal(new Set(cues.map(cue => cue.dash)).size, count);
});

test('native cues cycle deterministically from a solid circle through five distinct shapes and strokes', () => {
  assert.deepEqual(seriesCue(0), { marker: 'circle' });
  const cues = Array.from({ length: 5 }, (_, i) => seriesCue(i));
  assert.deepEqual(cues.map(c => c.marker), ['circle', 'square', 'triangle', 'diamond', 'cross']);
  assert.ok(cues.slice(1).every(c => c.dash));
  assert.equal(new Set(cues.map(c => c.dash)).size, 5);
  assert.deepEqual(seriesCue(5), seriesCue(0));
});

const fixtures = JSON.parse(await readFile(new URL('../src/fixtures.generated.json', import.meta.url), 'utf8'));
const sales = fixtures.find(f => f.id === 'renderable-sales').sheets[0].visuals;
const sample = kind => structuredClone(sales.find(v => kind + 'ChartVisual' in v.definition));
const chart = source => nativeChart(compileVisual(source));
const element = (source, props) => createElement(NativePlot, {
  compiled: compileVisual({ ...source, selectRows: true }), width: 620, height: 280, ...props,
});
const render = (source, props) => renderToStaticMarkup(element(source, props));

function lines(kind = 'line', count = 5) {
  const source = input('area', [
    { group: 'A', region: 'West', a: 10, b: 20, c: 30, d: 40, e: 50 },
    { group: 'B', region: 'East', a: 11, b: 21, c: 31, d: 41, e: 51 },
  ]);
  const config = source.definition.lineChartVisual.chartConfiguration;
  if (kind === 'line') delete config.type;
  config.fieldWells.lineChartAggregatedFieldWells.values = [...'abcde'].slice(0, count).map(measure);
  return source;
}

test('sales bars have one accessible mark per category, including when selectable, with no duplicate hit bands', () => {
  const source = sample('Bar');
  source.rows.push({ region: 'West', revenue: 1200 });
  const plot = chart(source);
  assert.equal(chartSummary(plot), 'Revenue by Region, bar chart with 2 points for revenue.');
  assert.equal(pointDescription(plot, 1), 'West, revenue 1,200.');
  for (const props of [{}, { interaction: { onSelect: assert.fail } }]) {
    const html = render(source, props);
    const names = Array.from(html.matchAll(/<g [^>]*role="img" aria-label="([^"]+)"/g), m => m[1]);
    assert.equal(names.length, plot.categories.length);
    assert.deepEqual(names, ['East, revenue 500.', 'West, revenue 1,200.']);
    assert.doesNotMatch(html, /stroke-dasharray/);
  }
});

test('sales line descriptions distinguish zero and missing observations and omit forecast lines', () => {
  const source = sample('Line');
  source.rows[2].revenue = null;
  const plot = chart(source);
  assert.equal(chartSummary(plot), 'Monthly Revenue, line chart with 3 points for revenue.');
  assert.equal(pointDescription(plot, 0), '2025-01, revenue 400.');
  assert.equal(pointDescription(plot, 1), '2025-03, revenue 0.');
  assert.equal(pointDescription(plot, 2), '2025-04, revenue No value.');
  plot.series[0].forecast = { points: [{ forecastKind: 'fit', value: 300 }] };
  assert.equal(pointDescription(plot, 0), '2025-01, revenue 400.');
});

test('sales pie labels and the legend share use the visible total', () => {
  const source = sample('Pie');
  const plot = chart(source);
  assert.equal(chartSummary(plot), 'Revenue by Category, pie chart with 2 points for revenue.');
  assert.equal(pointDescription(plot, 0), 'Hardware, revenue 200, 40% of total.');
  assert.equal(pointDescription(visibleChart(plot, new Set(['Software'])), 0), 'Hardware, revenue 200, 100% of total.');
  const html = render(source);
  assert.match(html, /<path [^>]*aria-label="Software, revenue 300, 60% of total\."/);
  assert.match(html, /aria-describedby="([^"]+)" role="button"[^>]*aria-label="Hardware".*<text id="\1"[^>]*>40%<\/text>/);
});

test('native point text uses governed formats, stays plain until render and respects original series indexes', () => {
  const source = lines('line', 2);
  source.definition.lineChartVisual.opensightFormatting = {
    metricFormats: { b: { style: 'currency', currency: 'USD', decimalPlaces: 2 } },
  };
  source.rows[0].group = 'A & <B>';
  const plot = chart(source);
  assert.equal(pointDescription(plot, 0), 'A & <B>, a 10, b $20.00.');
  assert.equal(pointDescription(plot, 0, 1), 'A & <B>, b $20.00.');
  assert.equal(pointDescription(visibleChart(plot, new Set(['a'])), 0, 1), 'A & <B>, b $20.00.');
  assert.match(render(source), /aria-label="A &amp; &lt;B&gt;, b \$20\.00\."/);
});

test('native marks name transformed categories and values across plot kinds', () => {
  for (const [kind, name] of Object.entries({
    funnel: 'A, a 10, 33.3% of total.', gauge: 'a 42.', heatmap: 'A · X, a 10.', treemap: 'A, a 10.',
    pointMap: '48°, 2°, a 10.', filledMap: 'France, a 10.', sankey: 'A → X, a 10.', radar: 'A, a 10.',
    waterfall: 'Total, a 30.', scatter: 'A, a 10, b 30.', bar100: 'A, a 25%.', combo: 'A, b 30.',
    box: 'A, Min 10, Q1 10, Median 10, Q3 10, Max 10.', histogram: '10–11, Frequency 1.',
  })) assert.ok(render(input(kind)).includes(`role="img" aria-label="${name}"`), kind);
});

test('native SVG has stable summary and instructions, custom alt text and an initially empty polite status', () => {
  const source = sample('Bar');
  const compiled = compileVisual(source);
  compiled.model.formatting = { altText: 'Quarterly sales' };
  const html = render(source, { compiled });
  assert.equal(html, render(source, { compiled }));
  assert.match(html, /<svg [^>]*aria-label="Quarterly sales" aria-describedby="native-revenue-by-region-description"[^>]*><desc id="native-revenue-by-region-description">/);
  const description = html.match(/<desc [^>]+>([^<]+)<\/desc>/)[1];
  assert.ok(description.startsWith(chartSummary(nativeChart(compiled))));
  assert.match(description, /Arrow keys inspect points.*Home.*End.*Escape clears/);
  assert.doesNotMatch(description, /Enter|Space/);
  assert.equal(html.match(/Arrow keys inspect points/g).length, 1);
  assert.match(html, /<div role="status" aria-live="polite"[^>]*><\/div>/);
});

test('disabled tooltips and unavailable or small charts do not advertise keyboard inspection', () => {
  const source = lines();
  for (const html of [render(source, { width: 120 }), render({ ...source, rows: null }), render({ ...source, rows: [] })]) {
    assert.doesNotMatch(html, /Arrow keys|<svg [^>]*tabindex/);
  }
  source.definition.lineChartVisual.chartConfiguration.tooltip = { tooltipVisibility: 'HIDDEN' };
  assert.doesNotMatch(render(source, { onResultSelect: assert.fail }), /Arrow keys|<svg [^>]*tabindex/);
});

test('compact legend buttons include both the visible abbreviation and the full series name', () => {
  const source = lines();
  source.definition.lineChartVisual.opensightFormatting = { names: { a: 'Revenue' } };
  const html = render(source, { width: 360 });
  assert.match(html, /role="button"[^>]*aria-label="(Rev[^"]*…) \(Revenue\)"[^>]*>.*?<text x="15">\1<\/text>/);
});

for (const kind of ['line', 'area']) {
  test(`native ${kind} strokes and legend samples match all five cues without dashing area fills`, () => {
    const source = lines(kind);
    const html = render(source, { onResultSelect: assert.fail });
    const strokes = html.match(/<path [^>]*stroke-width="2.25"[^>]*>/g);
    const buttons = html.match(/<g [^>]*role="button".*?<\/g>/g);
    assert.equal(strokes.length, 5);
    assert.equal(buttons.length, 5);
    const dash = tag => tag.match(/stroke-dasharray="([^"]+)"/)?.[1];
    const shapes = new Set();
    for (const [i, path] of strokes.entries()) {
      assert.equal(dash(path), seriesCue(i).dash);
      assert.match(buttons[i], /<line /);
      assert.equal(dash(buttons[i]), seriesCue(i).dash);
      const shape = buttons[i].match(/<line [^>]*><\/line><(circle|rect|polygon points="[^"]+")/)[1];
      shapes.add(shape);
      const name = 'abcde'[i];
      const mark = html.split(`aria-label="A, ${name} ${source.rows[0][name]}."`)[1].split('</g>')[0];
      assert.ok(mark.includes(`<${shape} `), name);
    }
    assert.equal(shapes.size, 5);
    assert.equal(html.match(/r="7" fill="transparent"/g).length, 10);
    const fills = html.match(/<path [^>]*fill-opacity="0.14"[^>]*>/g) ?? [];
    assert.equal(fills.length, kind === 'area' ? 5 : 0);
    assert.ok(fills.every(path => !path.includes('stroke-dasharray')));
  });
}

// Exercise the same component handlers as native-interactions without a DOM.
async function mount(t, source, props) {
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let view;
  t.after(async () => {
    await act(() => view?.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  });
  await act(() => { view = create(element(source, props)); });
  const root = view.root;
  const svg = root.findAllByType('svg')[0];
  const key = async key => {
    let prevented = false;
    await act(() => svg.props.onKeyDown({ key, preventDefault() { prevented = true; } }));
    return prevented;
  };
  const legend = name => root.findByProps({ role: 'button', 'aria-label': name });
  const toggle = name => act(() => legend(name).props.onClick());
  const status = () => root.findByProps({ role: 'status' }).children.join('');
  const hint = () => root.findAll(node => node.type === 'div' && node.props['aria-hidden'] === 'true');
  return { root, svg, key, legend, toggle, status, hint };
}

test('focus shows the instructions from the description, then Escape and blur clear announcements', async t => {
  const { root, svg, key, status, hint } = await mount(t, sample('Line'));
  assert.equal(hint().length, 0);
  await act(() => svg.props.onFocus({ target: svg, currentTarget: svg }));
  assert.equal(hint().length, 1);
  assert.ok(root.findByType('desc').children[0].endsWith(hint()[0].children[0]));
  assert.equal(hint()[0].props.style.pointerEvents, 'none');
  await key('ArrowRight');
  assert.equal(status(), '2025-01, revenue 400.');
  await key('Enter');
  await key(' ');
  assert.equal(status(), '2025-01, revenue 400.');
  await key('Escape');
  assert.equal(status(), '');
  assert.equal(hint().length, 1);
  await key('ArrowLeft');
  assert.equal(status(), '2025-04, revenue 100.');
  await act(() => svg.props.onBlur());
  assert.equal(status(), '');
  assert.equal(hint().length, 0);
  assert.equal(root.findAllByProps({ role: 'tooltip' }).length, 0);
});

test('Home and End skip hidden pie slices at both ends and never activate a hidden result', async t => {
  const source = sample('Pie');
  source.rows = [...'ABCD'].map(category => ({ category, revenue: 10 }));
  const selected = [];
  const { key, status, toggle } = await mount(t, source, { onResultSelect: row => selected.push(row.category) });
  await toggle('A');
  await toggle('D');
  await key('End');
  assert.equal(status(), 'C, revenue 10, 50% of total.');
  assert.ok(await key(' '));
  await key('Home');
  assert.equal(status(), 'B, revenue 10, 50% of total.');
  await key('Enter');
  await toggle('B');
  await toggle('C');
  await key('Home');
  await key('End');
  await key('Enter');
  assert.equal(status(), '');
  assert.deepEqual(selected, ['C', 'B']);
});

test('panel summaries, announcements and activation use local rows and the surviving original series', async t => {
  const source = lines('line', 2);
  source.definition.lineChartVisual.chartConfiguration.fieldWells.lineChartAggregatedFieldWells.smallMultiples = [dim('region')];
  const entries = [];
  const compiled = compileVisual({ ...source, selectRows: true });
  const { resultRow } = compiled;
  compiled.resultRow = (i, j) => { entries.push([i, j]); return resultRow(i, j); };
  const selected = [];
  const { root, key, toggle, status } = await mount(t, source, { compiled, onResultSelect: row => selected.push(row) });
  const [summary, west, east] = root.findAllByType('desc');
  assert.match(summary.children[0], /2 points for a, b.*Enter or Space selects/);
  assert.notEqual(west.props.id, east.props.id);
  for (const [panel, desc] of [west, east].entries()) {
    const cell = root.findByProps({ 'data-panel': panel });
    assert.equal(cell.props['aria-describedby'], desc.props.id);
    assert.match(desc.children[0], /1 point for a, b/);
    assert.equal(cell.findByProps({ 'data-point': 0, 'data-series': 1 }).props['aria-label'], panel ? 'B, b 21.' : 'A, b 20.');
  }
  await toggle('a');
  for (const path of root.findAllByType('path')) assert.equal(path.props.strokeDasharray, seriesCue(1).dash);
  await key('End');
  assert.equal(status(), 'East · B, b 21.');
  await key('Enter');
  await key('Home');
  assert.equal(status(), 'West · A, b 20.');
  await key(' ');
  await key('ArrowRight');
  assert.equal(status(), 'East · B, b 21.');
  assert.deepEqual(entries, [[0, 3], [0, 1]]);
  assert.deepEqual(selected, [source.rows[1], source.rows[0]]);
});

test('legend focus and key presses never activate the hovered chart mark', async t => {
  const selected = [];
  const { root, key, svg, legend, hint, status } = await mount(t, lines(), {
    interaction: { onSelect: selection => selected.push(selection.values) },
  });
  const button = legend('a');
  await act(() => svg.props.onFocus({ target: button, currentTarget: svg }));
  assert.equal(hint().length, 0);
  const point = root.findByProps({ 'data-point': 1, 'data-series': 1 });
  await act(() => point.props.onPointerEnter());
  assert.equal(status(), 'B, b 21.');
  await act(() => svg.props.onKeyDown({ key: 'Enter', target: button, currentTarget: svg }));
  assert.deepEqual(selected, []);
  await key('Enter');
  await act(() => point.props.onClick());
  assert.deepEqual(selected, [{ group: 'B' }, { group: 'B' }]);
});

test('keyboard activation selects the original waterfall delta row and ignores both totals', async t => {
  const source = input('waterfall', [
    { group: 'Start', column: 'A', a: 10 }, { group: 'Start', column: 'B', a: 40 },
    { group: 'Change', column: 'A', a: 20 },
  ]);
  source.definition.waterfallChartVisual.chartConfiguration.fieldWells.waterfallChartAggregatedFieldWells.breakdowns = [dim('column')];
  const selected = [];
  const { key } = await mount(t, source, { interaction: { onSelect: selection => selected.push(selection.values) } });
  for (const nav of ['Home', 'ArrowRight', 'End']) {
    await key(nav);
    await key('Enter');
  }
  assert.deepEqual(selected, [{ group: 'Change' }]);
});

for (const source of [input('gauge', [{ a: null }]), input('box')]) {
  const compiled = compileVisual(source);
  test(`inspection of ${compiled.model.kind} without a selectable mark never requests a result`, async t => {
    const { key, status } = await mount(t, source, { compiled: { ...compiled, resultRow: assert.fail }, onResultSelect: assert.fail });
    await key('Home');
    assert.ok(status());
    await key('Enter');
    await key(' ');
  });
}
