import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { compileVisual } from '../build/test/compiler.js';
import { AuthoringContext, RendererContext, resolveRenderer } from '../build/test/renderer.js';
import { EChartsVisual } from '../build/test/EChartsVisual.js';
import { NativeVisual } from '../build/test/native-renderer.js';
import { VisualCard } from '../build/test/VisualCard.js';
import { activeSheet, authorReducer, emptyDraft } from '../build/test/authoring.js';
import { buildAuthorVisual } from '../build/test/author-preview.js';

function authorVisual(kind) {
  const visual = buildAuthorVisual(activeSheet(authorReducer(emptyDraft(), { type: 'add', kind })).visuals[0]);
  visual.rows = [{ region: 'East', revenue: 12, month: '2026-01-01', category: 'Hardware' }];
  return visual;
}

test('renderer selection preserves the ECharts compiler and card output for absent, inert and invalid choices', () => {
  const visual = authorVisual('bar');
  const card = createElement(VisualCard, { visual });
  const original = renderToStaticMarkup(card);
  for (const choice of [undefined, null, 'echarts', 'external', 'unknown', {}, false]) {
    const renderer = resolveRenderer(choice);
    assert.equal(JSON.stringify(renderer.compile(visual).compiled), JSON.stringify(compileVisual(visual)));
    assert.equal(renderToStaticMarkup(createElement(RendererContext.Provider, { value: choice }, card)), original);
  }
});

test('an available external adapter requires an explicit external choice', () => {
  const external = { compile: () => ({ compiled: { option: 'external target' }, renderChart: () => 'external chart' }) };
  const result = resolveRenderer('external', external).compile({});
  assert.equal(result.compiled.option, 'external target');
  assert.equal(result.renderChart({}), 'external chart');
  for (const choice of [undefined, 'echarts', 'other']) assert.equal(resolveRenderer(choice, external), resolveRenderer());
});

test('native is built in and resolves coverage independently for each visual', () => {
  const renderer = resolveRenderer('native');
  assert.equal(resolveRenderer('native', { compile: assert.fail }), renderer);
  const donut = authorVisual('pie');
  donut.definition.pieChartVisual.chartConfiguration.donutOptions = { arcOptions: { arcThickness: 'MEDIUM' } };
  for (const visual of [...['bar', 'line', 'area', 'pie'].map(authorVisual), donut]) {
    const result = renderer.compile(visual);
    assert.equal(result.rendererUsed, 'native');
    const element = result.renderChart({});
    assert.equal(element.type, NativeVisual);
    assert.equal(element.props.compiled, result.compiled);
  }
  const kpi = renderer.compile(authorVisual('kpi'));
  assert.equal(kpi.rendererUsed, 'echarts');
  assert.equal(kpi.renderChart({}).type, EChartsVisual);
});

test('native preserves row selection and render-time callbacks (#498)', () => {
  const renderer = resolveRenderer('native');
  const visual = authorVisual('bar');
  const selectable = renderer.compile({ ...visual, selectRows: true });
  assert.equal(selectable.rendererUsed, 'native');
  assert.equal(selectable.renderChart({}).type, NativeVisual);
  assert.deepEqual(selectable.compiled.resultRow(0), visual.rows[0]);

  const covered = renderer.compile(visual);
  const interaction = { onSelect() {} };
  const interactive = covered.renderChart({ interaction });
  assert.equal(interactive.type, NativeVisual);
  assert.equal(interactive.props.interaction, interaction);
  assert.equal(interactive.props.compiled, covered.compiled);
  const onResultSelect = () => {};
  const late = covered.renderChart({ onResultSelect });
  assert.equal(late.type, NativeVisual);
  assert.equal(late.props.onResultSelect, onResultSelect);
  assert.deepEqual(late.props.compiled.resultRow(0), visual.rows[0]);
  assert.equal(late.props.fallback.type, EChartsVisual);
  assert.equal(late.props.fallback.props.compiled, late.props.compiled);
  assert.equal(late.props.fallback.props.onResultSelect, onResultSelect);
  assert.equal(interactive.props.fallback.props.interaction, interaction);
  assert.equal(covered.renderChart({ onResultSelect }).props.compiled, late.props.compiled);
  const unsupported = renderer.compile(authorVisual('kpi')).renderChart({ onResultSelect });
  assert.equal(unsupported.type, EChartsVisual);
  assert.equal(unsupported.props.onResultSelect, onResultSelect);
  assert.equal(typeof unsupported.props.compiled.resultRow, 'function');
  assert.equal(covered.renderChart({}).type, NativeVisual);
});

test('only authors see the native and fallback indicators on a mixed sheet', () => {
  const render = authoring => renderToStaticMarkup(createElement(RendererContext.Provider, { value: 'native' },
    createElement(AuthoringContext.Provider, { value: authoring },
      createElement(VisualCard, { visual: authorVisual('bar') }),
      createElement(VisualCard, { visual: authorVisual('kpi') }),
      createElement(VisualCard, { visual: authorVisual('bar'), interaction: { onSelect() {} } }))));
  assert.deepEqual(render(true).match(/Renderer: \w+/g), ['Renderer: Native', 'Renderer: ECharts', 'Renderer: Native']);
  assert.doesNotMatch(render(false), /Renderer:/);
});
