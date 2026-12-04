import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { compileVisual } from '../build/test/compiler.js';
import { RendererContext, resolveRenderer } from '../build/test/renderer.js';
import { VisualCard } from '../build/test/VisualCard.js';
import { activeSheet, authorReducer, emptyDraft } from '../build/test/authoring.js';
import { buildAuthorVisual } from '../build/test/author-preview.js';

test('renderer selection preserves the ECharts compiler and card output for absent, inert and invalid choices', () => {
  const visual = buildAuthorVisual(activeSheet(authorReducer(emptyDraft(), { type: 'add', kind: 'bar' })).visuals[0]);
  visual.rows = [{ region: 'East', revenue: 12 }];
  const card = createElement(VisualCard, { visual });
  const original = renderToStaticMarkup(card);
  for (const choice of [undefined, null, 'echarts', 'external', 'unknown', {}, false]) {
    const renderer = resolveRenderer(choice);
    assert.equal(renderer.compile, compileVisual);
    assert.equal(JSON.stringify(renderer.compile(visual)), JSON.stringify(compileVisual(visual)));
    assert.equal(renderToStaticMarkup(createElement(RendererContext.Provider, { value: choice }, card)), original);
  }
});

test('an available external adapter requires an explicit external choice', () => {
  const external = { compile() { throw Error('unused'); }, Chart: () => null };
  assert.equal(resolveRenderer('external', external), external);
  for (const choice of [undefined, 'echarts', 'other']) assert.equal(resolveRenderer(choice, external), resolveRenderer());
});
