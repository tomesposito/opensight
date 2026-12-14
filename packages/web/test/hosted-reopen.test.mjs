import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement as h } from 'react';
import { create } from 'react-test-renderer';
import { AccessProvider } from '../build/test/access.js';
import { Analyses, HostedAnalyses } from '../build/test/Analyses.js';
import { EmbeddedAnalysis, embeddedAnalysisDraft } from '../build/test/EmbeddedAnalysis.js';
import { createApiClient, ApiError } from '../build/test/api-client.js';
import { parseRoute, routeHash } from '../build/test/app-navigation.js';
import { createDraftStore, draftStorageKey } from '../build/test/local-drafts.js';
import { emptyDraft } from '../build/test/authoring.js';
import { hostedAnalysisInput } from '../build/test/hosted-publish.js';

const access = { mode: 'hosted', session: { id: 'u1', namespaceId: 'n1', name: 'User', role: 'author' } };

async function mount(t, content) {
  const before = globalThis.IS_REACT_ACT_ENVIRONMENT; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let ui; await act(() => { ui = create(h(AccessProvider, { access }, content)); });
  t.after(async () => { await act(() => ui.unmount()); globalThis.IS_REACT_ACT_ENVIRONMENT = before; });
  return ui;
}

test('hosted analyses list (#471): items render as editor routes, failure is not an empty state', async t => {
  const ui = await mount(t, h(HostedAnalyses, { navigate() {}, client: { async listHostedAnalyses() { return [{ kind: 'analysis', id: 'saved-1', name: 'Saved One' }]; } } }));
  const link = ui.root.findAllByType('a').find(n => n.props.children === 'Saved One');
  assert.ok(link, JSON.stringify(ui.toJSON()));
  assert.equal(link.props.href, '#/analyses/author/saved-1');
  assert.deepEqual(parseRoute(link.props.href), { page: 'author', analysisId: 'saved-1' });
  assert.equal(routeHash(parseRoute(link.props.href)), link.props.href);
  const failed = await mount(t, h(HostedAnalyses, { navigate() {}, client: { async listHostedAnalyses() { throw new Error('AUTH_EXPIRED'); } } }));
  assert.match(JSON.stringify(failed.toJSON()), /AUTH_EXPIRED/);
  assert.doesNotMatch(JSON.stringify(failed.toJSON()), /No hosted analyses/);
});

test('hosted analyses client (#471): paged list and validated reopen record', async () => {
  const calls = [];
  const record = { id: 'saved-1', name: 'Saved One', version: 4, definition: { dataSetIdentifierDeclarations: [], sheets: [] }, datasetBindings: {}, schemas: {} };
  const api = createApiClient('/', async (url, options) => {
    calls.push({ url, headers: options.headers });
    if (url.endsWith('/reopen')) return Response.json(record);
    return Response.json({ items: [{ kind: 'analysis', id: calls.length === 1 ? 'one' : 'two', name: 'A' }], nextCursor: calls.length === 1 ? 'next' : null });
  });
  const items = await api.listHostedAnalyses();
  assert.deepEqual(items.map(i => i.id), ['one', 'two']); assert.equal(calls[1].headers.Cursor, 'next');
  assert.deepEqual(await api.getHostedAnalysis('saved-1'), record);
  assert.equal(calls.at(-1).url, '/api/v1/analyses/saved-1/reopen');
  const bad = createApiClient('/', async () => Response.json({ ...record, version: 0 }));
  await assert.rejects(bad.getHostedAnalysis('saved-1'), error => error instanceof ApiError && /ANALYSIS_RESPONSE_INVALID/.test(error.message));
  const forged = createApiClient('/', async () => Response.json({ ...record, datasetBindings: { sales: { kind: 'prepared-dataset', id: 'x', ownerId: 'someone-else' } } }));
  await assert.rejects(forged.getHostedAnalysis('saved-1'), /ANALYSIS_RESPONSE_INVALID/);
});

test('non-embed reopen (#471): the saved revision opens as a draft linked for the next hosted save', async t => {
  const values = new Map();
  const oldWindow = globalThis.window;
  globalThis.window = { localStorage: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) } };
  t.after(() => { globalThis.window = oldWindow; });
  const draft = { ...emptyDraft(), title: 'Existing', dataset: { id: 'prepared', name: 'Prepared', columns: [{ name: 'amount', type: 'INTEGER' }] } };
  const input = hostedAnalysisInput(draft);
  const record = { id: 'saved-1', name: 'Existing', version: 4, ...input, schemas: { sales_data: { columns: draft.dataset.columns } } };
  let route;
  const client = { async getHostedAnalysis(id) { assert.equal(id, 'saved-1'); return record; } };
  const ui = await mount(t, h(EmbeddedAnalysis, { id: 'saved-1', navigate: r => { route = r; }, client }));
  assert.equal(route.page, 'author'); assert.ok(route.draftId, JSON.stringify(ui.toJSON()));
  // The draft the editor will open carries the record, and the hosted link
  // pins the exact revision that was saved, so the next save is an update
  // at revision 4, not a new analysis.
  const store = createDraftStore(() => window.localStorage, access);
  const opened = store.peek(route.draftId);
  assert.equal(opened.title, 'Existing'); assert.equal(opened.dataset.id, 'prepared');
  assert.deepEqual(JSON.parse(values.get(`${draftStorageKey(access)}:hosted:${route.draftId}`)), { analysisId: 'saved-1', revision: 4 });
  assert.deepEqual(embeddedAnalysisDraft(record).title, 'Existing');
});

test('hosted My analyses (#471): New analysis action survives an empty local draft store', async t => {
  const values = new Map();
  const oldWindow = globalThis.window;
  globalThis.window = { localStorage: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) } };
  t.after(() => { globalThis.window = oldWindow; });
  const ui = await mount(t, h(Analyses, { navigate() {}, client: { async listHostedAnalyses() { return []; } } }));
  const rendered = JSON.stringify(ui.toJSON());
  assert.match(rendered, /No hosted analyses are saved/);
  assert.ok(ui.root.findAllByType('a').some(n => n.props.children === 'New analysis'), rendered);
});

test('non-embed reopen (#471): without a hosted session client the opener still fails closed', async t => {
  let route;
  const ui = await mount(t, h(EmbeddedAnalysis, { id: 'saved-1', navigate: r => { route = r; } }));
  assert.equal(route, undefined);
  assert.match(JSON.stringify(ui.toJSON()), /HOSTED_API_REQUIRED/);
});
