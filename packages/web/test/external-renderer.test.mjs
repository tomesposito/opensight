import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuthoringContext, ExternalRendererContext, RendererContext } from '../build/test/renderer.js';
import { VisualCard } from '../build/test/VisualCard.js';
import { activeSheet, authorReducer, emptyDraft } from '../build/test/authoring.js';
import { buildAuthorVisual } from '../build/test/author-preview.js';
import { createExternalRenderer, loadExternalRenderer, resolveDeploymentRendererUrl, validateExternalRendererSource, verifyExternalRendererIntegrity, ExternalRendererError } from '../build/test/external-renderer.js';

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

test('deployment validation refuses encoded traversal and non-canonical segments (#428)', () => {
  const refused = source => assert.throws(() => validateExternalRendererSource(source), error => error instanceof ExternalRendererError && error.reason === 'deployment-path');
  refused({ kind: 'deployment', path: '%2e%2e/outside.js' });
  refused({ kind: 'deployment', path: 'vendor/%2e%2e/outside.js' });
  refused({ kind: 'deployment', path: 'vendor/%2e./outside.js' });
  refused({ kind: 'deployment', path: 'vendor/./highcharts.js' });
  refused({ kind: 'deployment', path: 'vendor//highcharts.js' });
  refused({ kind: 'deployment', path: 'vendor/%2foutside.js' });
  refused({ kind: 'deployment', path: 'vendor/x%5cy.js' });
  refused({ kind: 'deployment', path: 'vendor/%zz.js' });
});

test('deployment resolution enforces the base origin and path on the final URL (#428)', () => {
  const base = 'https://app.example.com/opensight/';
  assert.equal(resolveDeploymentRendererUrl('vendor/highcharts.js', base).href, 'https://app.example.com/opensight/vendor/highcharts.js');
  assert.equal(resolveDeploymentRendererUrl('vendor/highcharts.js', 'https://app.example.com/opensight/index.html').href, 'https://app.example.com/opensight/vendor/highcharts.js');
  // A base naming a directory without its trailing slash is that directory,
  // never the parent directory raw URL resolution would widen it to.
  assert.equal(resolveDeploymentRendererUrl('vendor/highcharts.js', 'https://app.example.com/opensight').href, 'https://app.example.com/opensight/vendor/highcharts.js');
  const refused = path => assert.throws(() => resolveDeploymentRendererUrl(path, base), error => error instanceof ExternalRendererError && error.reason === 'deployment-path');
  refused('../outside.js');
  refused('%2e%2e/outside.js');
  refused('https://evil.example/opensight/x.js');
  refused('//evil.example/opensight/x.js');
  refused('/opensight/../../etc/x.js');
  refused('vendor/not-js.txt');
  assert.throws(() => resolveDeploymentRendererUrl('vendor/highcharts.js', 'not a url'), error => error instanceof ExternalRendererError && error.reason === 'deployment-path');
});

test('loading with an explicit deployment base enforces it before any fetch (#428)', async () => {
  let fetches = 0;
  const deps = { fetchBytes: async () => { fetches += 1; return scriptBytes; }, execute: () => {}, globalLibrary: () => library, deploymentBase: 'https://app.example.com/opensight/' };
  const loaded = await loadExternalRenderer({ kind: 'deployment', path: 'vendor/highcharts.js' }, deps);
  assert.equal(loaded.status, 'loaded');
  assert.equal(fetches, 1);
  const badBase = await loadExternalRenderer({ kind: 'deployment', path: 'vendor/highcharts.js' }, { ...deps, deploymentBase: 'not a url' });
  assert.deepEqual([badBase.status, badBase.reason], ['fallback', 'deployment-path']);
  assert.equal(fetches, 1);
});

test('a deployment load with no base to resolve against refuses as deployment-path, not fetch-failed (#428)', async () => {
  // This test environment has no page location, and no base or fetch seam is
  // supplied, so the default fetch cannot resolve the file anywhere.
  const refused = await loadExternalRenderer({ kind: 'deployment', path: 'vendor/highcharts.js' }, { execute: () => {}, globalLibrary: () => library });
  assert.deepEqual([refused.status, refused.reason], ['fallback', 'deployment-path']);
});

test('the default deployment fetch resolves against the base and refuses redirects (#428)', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  try {
    globalThis.fetch = async (url, init) => { calls.push([String(url), init]); return { ok: true, arrayBuffer: async () => new Uint8Array(scriptBytes).buffer }; };
    const loaded = await loadExternalRenderer({ kind: 'deployment', path: 'vendor/highcharts.js' }, { execute: () => {}, globalLibrary: () => library, deploymentBase: 'https://app.example.com/opensight/' });
    assert.equal(loaded.status, 'loaded');
    assert.deepEqual(calls, [['https://app.example.com/opensight/vendor/highcharts.js', { redirect: 'error' }]]);
    // A redirect surfaces as a fetch rejection under redirect:'error' — the
    // bytes never arrive, nothing executes, and the load falls back.
    let executions = 0;
    globalThis.fetch = async () => { throw new TypeError('redirect mode is set to error'); };
    const redirected = await loadExternalRenderer({ kind: 'deployment', path: 'vendor/highcharts.js' }, { execute: () => { executions += 1; }, globalLibrary: () => library, deploymentBase: 'https://app.example.com/opensight/' });
    assert.deepEqual([redirected.status, redirected.reason], ['fallback', 'fetch-failed']);
    assert.equal(executions, 0);
  } finally { globalThis.fetch = originalFetch; }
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

const fixtures = JSON.parse(await readFile(new URL('../src/fixtures.generated.json', import.meta.url), 'utf8'));
const forecastVisual = () => {
  const visual = structuredClone(fixtures[1].sheets[0].visuals[1]); // LineChartVisual, MONTH date dimension
  visual.rows = Array.from({ length: 12 }, (_, i) => ({ month: `2025-${String(i + 1).padStart(2, '0')}`, revenue: 100 + 10 * i + ((i % 3) - 1) * 2 }));
  visual.definition.LineChartVisual.ChartConfiguration.ForecastConfigurations = [{ PeriodsForward: 3, PeriodsBackward: 2, PredictionInterval: 95, Seasonality: 'NONE' }];
  return visual;
};

test('a forecast visual delegates to ECharts with its real forecast values, not ordinary lines (#437)', () => {
  const renderer = createExternalRenderer(library);
  const result = renderer.compile(forecastVisual());
  assert.equal(result.rendererUsed, 'echarts');
  assert.equal(result.compiled.option.chart, undefined, 'the compiled option is the ECharts option, not a Highcharts one');
  const seg = result.compiled.option.series.find(s => typeof s.id === 'string' && s.id.startsWith('forecast-seg'));
  assert.ok(seg, 'forecast segment series present');
  assert.equal(seg.data[12].forecastKind, 'future');
  assert.ok(Math.abs(seg.data[12].value - 221.731) < 0.01, 'future point carries the pinned ETS forecast value');
  assert.ok(typeof seg.data[12].lower === 'number' && typeof seg.data[12].upper === 'number', 'future point keeps its interval bounds');
  const band = result.compiled.option.series.filter(s => typeof s.id === 'string' && s.id.startsWith('forecast-band'));
  assert.equal(band.length, 2, 'band stays the hidden lower bound plus stacked width pair');
});

test('row selection delegates to ECharts so clicks can resolve rows (#437)', () => {
  const renderer = createExternalRenderer(library);
  const visual = authorVisual('bar');
  const selectable = renderer.compile({ ...visual, selectRows: true });
  assert.equal(selectable.rendererUsed, 'echarts');
  assert.deepEqual(selectable.compiled.resultRow(0), { region: 'East', revenue: 12 });
  const plain = renderer.compile(visual);
  assert.equal(plain.rendererUsed, 'external');
});

test('render-time interaction props are never discarded by the external chart (#437)', () => {
  const renderer = createExternalRenderer(library);
  const covered = renderer.compile(authorVisual('bar'));
  assert.equal(covered.rendererUsed, 'external');
  const plain = covered.renderChart({});
  assert.equal(plain.props.compiled, covered.compiled, 'no interaction props: the external chart renders');
  const onResultSelect = () => {};
  const selectable = covered.renderChart({ onResultSelect });
  assert.notEqual(selectable.props.compiled, covered.compiled, 'a selection callback switches the render to the ECharts compile');
  assert.equal(selectable.props.compiled.option.chart, undefined);
  assert.equal(selectable.props.onResultSelect, onResultSelect, 'the callback reaches the chart that can fire it');
  assert.deepEqual(selectable.props.compiled.resultRow(0), { region: 'East', revenue: 12 }, 'the fallback visual was compiled with selectRows, so a click can actually resolve its row');
  const interacting = covered.renderChart({ interaction: { onSelect: () => {} } });
  assert.notEqual(interacting.props.compiled, covered.compiled, 'a cross-filter interaction switches the render to the ECharts compile');
});

test('a card with an interaction reports and uses ECharts, never the external chart (#437)', () => {
  const adapter = createExternalRenderer(library);
  const markup = renderToStaticMarkup(createElement(RendererContext.Provider, { value: 'external' },
    createElement(ExternalRendererContext.Provider, { value: adapter },
      createElement(AuthoringContext.Provider, { value: true },
        createElement(VisualCard, { visual: authorVisual('bar'), interaction: { onSelect: () => {} } })))));
  assert.match(markup, /Renderer: ECharts/);
  assert.doesNotMatch(markup, /Renderer: External/);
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
