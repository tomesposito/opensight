import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuthoringContext, ExternalRendererContext, RendererContext } from '../build/test/renderer.js';
import { VisualCard } from '../build/test/VisualCard.js';
import { activeSheet, authorReducer, emptyDraft } from '../build/test/authoring.js';
import { buildAuthorVisual } from '../build/test/author-preview.js';
import { createExternalRenderer, loadExternalRenderer, validateExternalRendererSource, verifyExternalRendererIntegrity, ExternalRendererError } from '../build/test/external-renderer.js';

const library = { chart: () => ({ destroy() {} }) };
const authorVisual = kind => {
  const visual = buildAuthorVisual(activeSheet(authorReducer(emptyDraft(), { type: 'add', kind })).visuals[0]);
  visual.rows = [{ region: 'East', revenue: 12 }];
  return visual;
};
const integrityFor = async (bytes, algorithm = 'SHA-384') => {
  const digest = await globalThis.crypto.subtle.digest(algorithm, bytes);
  return `${algorithm.toLowerCase().replace('-', '')}-${Buffer.from(digest).toString('base64')}`;
};
const scriptBytes = new TextEncoder().encode('window.Highcharts = { chart() {} };');
const cdnSource = async () => ({ kind: 'cdn', url: 'https://code.highcharts.com/12.3.0/highcharts.js', version: '12.3.0', integrity: await integrityFor(scriptBytes) });

test('source validation accepts only deployment files and the pinned vendor CDN', async () => {
  assert.deepEqual(validateExternalRendererSource({ kind: 'deployment', path: 'vendor/highcharts.js' }), { kind: 'deployment', path: 'vendor/highcharts.js' });
  const cdn = await cdnSource();
  assert.equal(validateExternalRendererSource(cdn).kind, 'cdn');
  const refused = (source, reason) => assert.throws(() => validateExternalRendererSource(source), error => error instanceof ExternalRendererError && error.reason === reason);
  refused({ kind: 'deployment', path: '../outside.js' }, 'deployment-path');
  refused({ kind: 'deployment', path: 'https://evil.example/x.js' }, 'deployment-path');
  refused({ kind: 'deployment', path: '/abs/x.js' }, 'deployment-path');
  refused({ kind: 'cdn', url: 'http://code.highcharts.com/12.3.0/highcharts.js', version: '12.3.0', integrity: cdn.integrity }, 'cdn-url');
  refused({ kind: 'cdn', url: 'https://evil.example/12.3.0/highcharts.js', version: '12.3.0', integrity: cdn.integrity }, 'cdn-host');
  refused({ kind: 'cdn', url: 'https://code.highcharts.com/highcharts.js', version: 'latest', integrity: cdn.integrity }, 'cdn-unpinned');
  refused({ kind: 'cdn', url: 'https://code.highcharts.com/highcharts.js', version: '12.3.0', integrity: cdn.integrity }, 'cdn-unpinned');
  refused({ kind: 'cdn', url: cdn.url, version: '12.3.0' }, 'integrity-shape');
  refused({ kind: 'other', url: cdn.url }, 'source-shape');
});

test('integrity verification matches good bytes and rejects tampered bytes', async () => {
  const integrity = await integrityFor(scriptBytes);
  assert.equal(await verifyExternalRendererIntegrity(scriptBytes, integrity), true);
  assert.equal(await verifyExternalRendererIntegrity(new TextEncoder().encode('tampered'), integrity), false);
  assert.equal(await verifyExternalRendererIntegrity(scriptBytes, 'not-a-hash'), false);
});

test('a tampered or unpinned CDN script is refused before execution and falls back', async () => {
  let executions = 0;
  const deps = { fetchBytes: async () => new TextEncoder().encode('tampered bytes'), execute: () => { executions += 1; }, globalLibrary: () => library };
  const tampered = await loadExternalRenderer(await cdnSource(), deps);
  assert.equal(tampered.status, 'fallback');
  assert.equal(tampered.reason, 'integrity-mismatch');
  assert.equal(executions, 0);
  const unpinned = await loadExternalRenderer({ kind: 'cdn', url: 'https://code.highcharts.com/highcharts.js', version: 'latest', integrity: 'sha384-AAAA' }, deps);
  assert.equal(unpinned.status, 'fallback');
  assert.equal(unpinned.reason, 'cdn-unpinned');
  assert.equal(executions, 0);
});

test('loading succeeds only with verified bytes and a present vendor global; other failures fall back', async () => {
  const source = await cdnSource();
  const loaded = await loadExternalRenderer(source, { fetchBytes: async () => scriptBytes, execute: () => {}, globalLibrary: () => library });
  assert.equal(loaded.status, 'loaded');
  assert.equal(typeof loaded.renderer.compile, 'function');
  const deployment = await loadExternalRenderer({ kind: 'deployment', path: 'vendor/highcharts.js' }, { fetchBytes: async () => scriptBytes, execute: () => {}, globalLibrary: () => library });
  assert.equal(deployment.status, 'loaded');
  const fetchFailed = await loadExternalRenderer(source, { fetchBytes: async () => { throw new Error('offline'); } });
  assert.deepEqual([fetchFailed.status, fetchFailed.reason], ['fallback', 'fetch-failed']);
  const noGlobal = await loadExternalRenderer(source, { fetchBytes: async () => scriptBytes, execute: () => {}, globalLibrary: () => undefined });
  assert.deepEqual([noGlobal.status, noGlobal.reason], ['fallback', 'global-missing']);
});

test('the external adapter falls back per visual for kinds the target does not cover', () => {
  const renderer = createExternalRenderer(library);
  const covered = renderer.compile(authorVisual('bar'));
  assert.equal(covered.rendererUsed, 'external');
  assert.equal(covered.compiled.option.chart.type, 'column');
  const uncovered = renderer.compile(authorVisual('kpi'));
  assert.equal(uncovered.rendererUsed, 'echarts');
});

test('a mixed dashboard renders fully; the authoring indicator is per visual and viewers see none', () => {
  const adapter = createExternalRenderer(library);
  const cards = createElement('div', null,
    createElement(VisualCard, { key: 'bar', visual: authorVisual('bar') }),
    createElement(VisualCard, { key: 'kpi', visual: authorVisual('kpi') }));
  const wrap = (authoring, node) => createElement(RendererContext.Provider, { value: 'external' },
    createElement(ExternalRendererContext.Provider, { value: adapter },
      createElement(AuthoringContext.Provider, { value: authoring }, node)));
  const authorMarkup = renderToStaticMarkup(wrap(true, cards));
  assert.match(authorMarkup, /Renderer: External/);
  assert.match(authorMarkup, /Renderer: ECharts/);
  assert.equal((authorMarkup.match(/visual-card/g) ?? []).length, 2);
  const viewerMarkup = renderToStaticMarkup(wrap(false, cards));
  assert.doesNotMatch(viewerMarkup, /Renderer: (External|ECharts)/);
  assert.equal((viewerMarkup.match(/visual-card/g) ?? []).length, 2);
  // Without a loaded adapter the same external preference renders via ECharts.
  const unloaded = renderToStaticMarkup(createElement(RendererContext.Provider, { value: 'external' },
    createElement(AuthoringContext.Provider, { value: true }, createElement(VisualCard, { visual: authorVisual('bar') }))));
  assert.match(unloaded, /Renderer: ECharts/);
});
