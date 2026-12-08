import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { startEmbedTransport } from '../build/test/embed-transport.js';
import { embedAppClient } from '../build/test/embed-app-client.js';
import { parseRoute, routeHash } from '../build/test/app-navigation.js';
import { hostedAnalysisInput, saveHostedDraft } from '../build/test/hosted-publish.js';
import { emptyDraft, authorReducer, validateDraft } from '../build/test/authoring.js';
import { embeddedAnalysisDraft } from '../build/test/EmbeddedAnalysis.js';

const settle = () => new Promise(resolve => setImmediate(resolve));
async function connected(t, respond = () => Response.json({}), shellExtra = {}) {
  const listeners = new Map(), timers = new Map(), messages = [], states = [], calls = [];
  let timer = 0;
  const parent = { postMessage: (data, origin) => messages.push({ data, origin }) };
  const view = { parent, location: { origin: 'https://embed.example' }, document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    addEventListener: (key, fn) => listeners.set(key, fn), removeEventListener: key => listeners.delete(key),
    requestAnimationFrame: () => ++timer, cancelAnimationFrame() {},
    setTimeout: fn => { timers.set(++timer, fn); return timer; }, clearTimeout: key => timers.delete(key),
    setInterval: fn => { timers.set(++timer, fn); return timer; }, clearInterval: key => timers.delete(key) };
  const id = 's'.repeat(32), credential = 'c'.repeat(43), expiresAt = Date.now() + 900000;
  const transport = startEmbedTransport({ sessionId: id, allowedDomains: ['https://host.example'], fullApp: { landingRoute: '/data' }, idleReconnect: true, ...shellExtra }, 'bootstrap', state => states.push(state), async t => t.ready(), view, async (path, init) => {
    calls.push({ path, init });
    if (path.endsWith('/startup')) return Response.json({ state: 'ready' });
    if (path.endsWith('/redeem')) return Response.json({ credential, expiresAt });
    if (path.endsWith('/status')) return Response.json({ expiresAt });
    return respond(path, init);
  });
  const initialize = { source: parent, origin: 'https://host.example', data: { version: 2, type: 'opensight:initialize', sessionId: id, channelId: 'h'.repeat(32) } };
  listeners.get('message')(initialize); await settle();
  assert.equal(states.at(-1), 'idle');
  await transport.connect(); await settle();
  assert.equal(states.at(-1), 'ready');
  t.after(() => transport.destroy());
  return { transport, client: embedAppClient(transport), calls, messages, states, credential, initialize: () => listeners.get('message')?.(initialize) };
}

test('full-app lands on every route class, navigates and saves through one redeem without a terminal saved event', async t => {
  let version = 0;
  const f = await connected(t, path => path.includes('/api/v1/analyses') ? Response.json({ AnalysisId: 'working' }, { headers: { etag: `"${++version}"` } }) : Response.json({}));
  for (const path of ['/dashboards/d', '/data', '/analyses/author', '/analyses/author/a', '/data/preparation', '/ask-o']) {
    assert.equal(routeHash(parseRoute(`#${path}`)), `#${path}`);
    await f.client.authorizeRoute(path);
  }
  const draft = { ...emptyDraft(), title: 'Embedded', dataset: { id: 'prepared', name: 'Prepared', columns: [{ name: 'amount', type: 'INTEGER' }] } };
  let link = { analysisId: 'working' }; const persist = next => { link = next; };
  await saveHostedDraft(f.client.api, hostedAnalysisInput(draft), link, persist);
  await saveHostedDraft(f.client.api, hostedAnalysisInput({ ...draft, title: 'Edited again' }), link, persist);
  await f.client.authorizeRoute('/data'); f.initialize(); await settle();
  assert.deepEqual(f.messages.filter(m => m.data.payload).map(m => m.data.payload), [1, 2].map(version => ({ type: 'save', analysisId: 'working', version })));
  assert.equal(link.revision, 2); assert.equal(f.calls.filter(c => c.path.endsWith('/redeem')).length, 1);
  assert.deepEqual(f.states, ['idle', 'connecting', 'ready']); assert.equal(f.messages.some(m => m.data.event === 'saved'), false);
  for (const call of f.calls.filter(c => c.path.includes('/app/'))) {
    assert.equal(call.init.credentials, 'omit'); assert.equal(call.init.redirect, 'error'); assert.equal(call.init.cache, 'no-store');
    assert.equal(call.init.headers.get('Authorization'), `Embed ${f.credential}`);
  }
  assert.ok(!JSON.stringify(f.messages).includes(f.credential));
});

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
function resultDownload(payload) {
  const bytes = Buffer.from(JSON.stringify(payload)), expiresAt = new Date(Date.now() + 600000).toISOString(), chunks = [];
  for (let offset = 0, index = 0; offset < bytes.length; offset += 1048576, index++) {
    const part = bytes.subarray(offset, offset + 1048576);
    chunks.push({ index, byteLength: part.length, sha256: sha256(part) });
  }
  const envelope = { operation: { id: 'op-1', revision: 1, kind: 'result', state: 'completed', resultAvailable: true, expiresAt,
    result: { version: 1, byteLength: bytes.length, sha256: sha256(bytes), chunks } } };
  const chunk = index => { const part = bytes.subarray(index * 1048576, (index + 1) * 1048576), meta = chunks[index];
    return { operationId: 'op-1', revision: 1, index, byteLength: meta.byteLength, sha256: meta.sha256, expiresAt, data: part.toString('base64') }; };
  const accepted = () => new Response(JSON.stringify(envelope), { status: 202, headers: { 'Content-Type': 'application/json' } });
  return { accepted, chunk };
}

test('full-app 202 result downloads assemble chunked results through the app transport (#435)', async t => {
  const payload = { rows: [1, 2, 3] }, download = resultDownload(payload);
  const f = await connected(t, path => path.includes('/result/') ? Response.json(download.chunk(Number(path.split('/').at(-1)))) : path.includes('/app/') ? download.accepted() : Response.json({}), { resultMaxBytes: 8388608 });
  const response = await f.transport.app('/api/v1/query');
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), payload); assert.equal(f.states.at(-1), 'ready');
});

test('full-app caller cancellation stops a 202 chunk download and never hides the frame (#435)', async t => {
  const download = resultDownload({ data: 'x'.repeat(1048600) });
  let chunkCalls = 0; const chunkSignals = [];
  const f = await connected(t, (path, init) => {
    if (path.includes('/result/')) { chunkCalls++; chunkSignals.push(init.signal); return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('chunk fetch aborted')))); }
    return path.includes('/app/') ? download.accepted() : Response.json({});
  }, { resultMaxBytes: 8388608 });
  const caller = new AbortController(), pending = f.transport.app('/api/v1/query', { signal: caller.signal });
  for (let i = 0; i < 50 && chunkCalls === 0; i++) await settle();
  assert.equal(chunkCalls, 1);
  caller.abort();
  await assert.rejects(pending);
  assert.equal(chunkSignals[0].aborted, true); assert.equal(chunkCalls, 1); assert.equal(f.states.at(-1), 'ready');
});

test('full-app chunk errors keep their named code and do not hide the frame (#435)', async t => {
  const download = resultDownload({ rows: [1] });
  const f = await connected(t, path => path.includes('/result/') ? Response.json({ errorCode: 'RESULT_EXPIRED' }, { status: 410 }) : path.includes('/app/') ? download.accepted() : Response.json({}), { resultMaxBytes: 8388608 });
  await assert.rejects(f.transport.app('/api/v1/query'), error => error.errorCode === 'RESULT_EXPIRED' && /RESULT_EXPIRED/.test(error.message));
  assert.equal(f.states.at(-1), 'ready');
});

test('full-app chunk terminal authority errors still end the session (#435)', async t => {
  const download = resultDownload({ rows: [1] });
  const f = await connected(t, path => path.includes('/result/') ? Response.json({ errorCode: 'INVALID_EMBED_TOKEN' }, { status: 401 }) : path.includes('/app/') ? download.accepted() : Response.json({}), { resultMaxBytes: 8388608 });
  await assert.rejects(f.transport.app('/api/v1/query'), error => error.errorCode === 'INVALID_EMBED_TOKEN');
  assert.equal(f.states.at(-1), 'error');
});

test('full-app stale save errors retain their named errors and do not tear down editing', async t => {
  const f = await connected(t, () => Response.json({ errorCode: 'METADATA_CONFLICT' }, { status: 409 }));
  await assert.rejects(f.client.api.saveHostedAnalysis('a', { name: 'x', definition: {}, datasetBindings: {} }, 1), /METADATA_CONFLICT/);
  assert.deepEqual(f.states, ['idle', 'connecting', 'ready']);
});

test('full-app credential stays scoped; revocation clears transport and further requests fail', async t => {
  const f = await connected(t, () => Response.json({ errorCode: 'EMBED_SESSION_REVOKED' }, { status: 401 }));
  await assert.rejects(f.transport.app('https://evil.example/api/users'), /EMBED_SCOPE_DENIED/);
  await assert.rejects(f.transport.app('/api/../users'), /EMBED_SCOPE_DENIED/);
  await assert.rejects(f.client.authorizeRoute('/data'), /EMBED_SESSION_REVOKED/);
  assert.equal(f.states.at(-1), 'revoked');
  await assert.rejects(f.client.authorizeRoute('/data'), /EMBED_UNAVAILABLE/);
});

test('full-app recovery storage is isolated in frame memory and can be cleared', async t => {
  const f = await connected(t), second = embedAppClient(f.transport);
  f.client.storage().setItem('draft', 'protected definition');
  assert.equal(second.storage().getItem('draft'), null);
  f.client.clear(); assert.equal(f.client.storage().getItem('draft'), null);
});

test('full-app idle reconnect: zero requests while idle, app blocked offline, Connect resumes on a single redeem (#395)', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const document = new EventTarget(), view = new EventTarget(), frames = new Map(), states = [], calls = [];
  let next = 0;
  document.visibilityState = 'visible';
  Object.assign(view, { document, parent: { postMessage() {} }, location: { origin: 'https://embed.example' },
    setTimeout: (...args) => setTimeout(...args), clearTimeout: id => clearTimeout(id),
    requestAnimationFrame: callback => { frames.set(++next, callback); return next; }, cancelAnimationFrame: id => frames.delete(id) });
  const id = 's'.repeat(32), credential = 'c'.repeat(43), origin = 'https://host.example', expiresAt = Date.now() + 900000;
  const transport = startEmbedTransport({ sessionId: id, allowedDomains: [origin], fullApp: { landingRoute: '/data' }, idleReconnect: true, resultMaxBytes: 1024 }, 'bootstrap', state => states.push(state), async current => { await current.app('/session'); current.ready(); }, view, async (url, options) => {
    calls.push({ url, options });
    return Response.json(url.endsWith('/startup') ? { state: 'ready' } : url.endsWith('/redeem') ? { credential, expiresAt } : { expiresAt });
  });
  t.after(() => transport.destroy());
  const event = new Event('message');
  Object.assign(event, { source: view.parent, origin, data: { version: 2, type: 'opensight:initialize', sessionId: id, channelId: 'h'.repeat(32) } });
  view.dispatchEvent(event);
  assert.equal(states.at(-1), 'idle'); assert.equal(calls.length, 0);
  await transport.connect();
  assert.equal(states.at(-1), 'ready'); assert.equal(calls.length, 4);
  assert.ok(calls.filter(c => c.url.includes('/app/')).every(c => c.options.headers.get('Authorization') === `Embed ${credential}`));
  t.mock.timers.tick(44999); await settle(); assert.equal(states.at(-1), 'ready');
  t.mock.timers.tick(1); await settle(); assert.equal(states.at(-1), 'idle'); assert.equal(calls.length, 4);
  t.mock.timers.tick(120000); await settle(); assert.equal(states.at(-1), 'idle'); assert.equal(calls.length, 4);
  await assert.rejects(transport.app('/session'), /EMBED_UNAVAILABLE/); assert.equal(calls.length, 4);
  await assert.rejects(transport.app('https://evil.example/api/users'), /EMBED_SCOPE_DENIED/); assert.equal(calls.length, 4);
  await transport.connect();
  assert.equal(states.at(-1), 'ready'); assert.equal(calls.filter(c => c.url.endsWith('/redeem')).length, 1);
});

test('full-app opens the server-bound definition as a real editable draft without remapping columns', () => {
  const draft = { ...emptyDraft(), title: 'Existing', dataset: { id: 'prepared', name: 'Prepared', columns: [{ name: 'amount', type: 'INTEGER' }] } };
  const input = hostedAnalysisInput(draft);
  const opened = embeddedAnalysisDraft({ id: 'saved', name: 'Existing', version: 4, ...input, schemas: { sales_data: { columns: draft.dataset.columns } } });
  assert.equal(opened.dataset.id, 'prepared'); assert.equal(opened.title, 'Existing');
  assert.deepEqual(hostedAnalysisInput(opened).datasetBindings, input.datasetBindings);
});

test('full-app reopens a migrated analysis through its verified binding and saves it, preserving the source ARN (#396)', () => {
  const sourceArn = 'arn:aws:quicksight:us-east-1:123456789012:dataset/source-sales';
  const columns = [{ name: 'amount', type: 'INTEGER' }];
  const record = { id: 'migrated', name: 'Migrated', version: 3,
    definition: { dataSetIdentifierDeclarations: [{ identifier: 'sales_data', dataSetArn: sourceArn }],
      sheets: [{ sheetId: 's1', name: 'Sheet 1', visuals: [{ barChartVisual: { visualId: 'v1', fieldWells: { barChartAggregatedFieldWells: { category: [{ numericalDimensionField: { fieldId: 'f1', column: { dataSetIdentifier: 'sales_data', columnName: 'amount' } } }] } } } }] }] },
    datasetBindings: { sales_data: { kind: 'prepared-dataset', id: 'prepared-9' } },
    schemas: { sales_data: { columns } } };
  const opened = embeddedAnalysisDraft(record);
  assert.equal(opened.dataset.id, 'prepared-9');
  assert.doesNotThrow(() => validateDraft(structuredClone(opened)));
  const saved = hostedAnalysisInput(opened);
  assert.deepEqual(saved.datasetBindings, { sales_data: { kind: 'prepared-dataset', id: 'prepared-9' } });
  // The source ARN survives the save for round-trip export; no second local declaration appears.
  assert.deepEqual(saved.definition.dataSetIdentifierDeclarations, [{ identifier: 'sales_data', dataSetArn: sourceArn }]);
  // An unchanged migrated visual keeps its original wells on save: the verified
  // binding is not a remap, so aggregation and field IDs are not regenerated.
  const measure = { numericalMeasureField: { fieldId: 'metric-1', column: { dataSetIdentifier: 'sales_data', columnName: 'amount' }, aggregationFunction: { simpleNumericalAggregation: 'AVG' } } };
  const chart = { id: 'charted', name: 'Charted', version: 1,
    definition: { dataSetIdentifierDeclarations: [{ identifier: 'sales_data', dataSetArn: sourceArn }],
      sheets: [{ sheetId: 's1', name: 'Sheet 1', visuals: [{ barChartVisual: { visualId: 'v1', fieldWells: { barChartAggregatedFieldWells: { category: [{ numericalDimensionField: { fieldId: 'f1', column: { dataSetIdentifier: 'sales_data', columnName: 'amount' } } }], values: [measure] } } } }] }] },
    datasetBindings: { sales_data: { kind: 'prepared-dataset', id: 'prepared-9' } },
    schemas: { sales_data: { columns } } };
  const savedChart = hostedAnalysisInput(embeddedAnalysisDraft(chart));
  const wells = savedChart.definition.sheets[0].visuals[0].barChartVisual.fieldWells.barChartAggregatedFieldWells;
  assert.equal(wells.values[0].numericalMeasureField.fieldId, 'metric-1');
  assert.equal(wells.values[0].numericalMeasureField.aggregationFunction.simpleNumericalAggregation, 'AVG');
  // A native declaration and the server binding must agree at reopen.
  assert.throws(() => embeddedAnalysisDraft({ ...chart, definition: { ...chart.definition, dataSetIdentifierDeclarations: [{ identifier: 'sales_data', dataSetArn: 'opensight:dataset:dataset-a' }] } }), /UNRESOLVED_BINDING/);
  // Contradictory binding metadata fails even beside a matching native ARN.
  const nativeDraft = { ...emptyDraft(), title: 'Native', dataset: { id: 'prepared', name: 'Prepared', columns } };
  const nativeOpened = embeddedAnalysisDraft({ id: 'saved', name: 'Native', version: 1, ...hostedAnalysisInput(nativeDraft), schemas: { sales_data: { columns } } });
  const contradictory = structuredClone(nativeOpened); contradictory.bundle.hostedBinding.datasetId = 'other';
  assert.throws(() => validateDraft(contradictory));
  assert.throws(() => hostedAnalysisInput(contradictory));
  // Fail closed: a dataset id that does not match the verified binding, a forged
  // binding ARN, and a binding whose identifier disagrees with the declaration.
  assert.throws(() => validateDraft({ ...structuredClone(opened), dataset: { ...opened.dataset, id: 'foreign' } }));
  const forged = structuredClone(opened); forged.bundle.hostedBinding.dataSetArn = 'arn:aws:quicksight:us-east-1:123456789012:dataset/other';
  assert.throws(() => validateDraft(forged));
  assert.throws(() => embeddedAnalysisDraft({ ...record, datasetBindings: { other_data: { kind: 'prepared-dataset', id: 'prepared-9' } }, schemas: { other_data: { columns } } }), /UNRESOLVED_BINDING/);
});


test('full-app reopening preserves visual IDs and opaque definition fields while adding and editing real visuals', () => {
  let draft = { ...emptyDraft(), title: 'Visuals', dataset: { id: 'prepared', name: 'Prepared', columns: [{ name: 'amount', type: 'INTEGER' }] } };
  draft = authorReducer(draft, { type: 'add', kind: 'kpi' });
  draft.sheets[0].visuals[0].measures = ['amount'];
  const input = hostedAnalysisInput(draft); input.definition.extension = { preserved: true };
  let opened = embeddedAnalysisDraft({ id: 'saved', version: 4, ...input, schemas: { sales_data: { columns: draft.dataset.columns } } });
  const originalId = opened.sheets[0].visuals[0].imported.visualId;
  opened.sheets[0].visuals[0].title = 'Changed visual';
  opened = authorReducer(opened, { type: 'add', kind: 'kpi' });
  opened.sheets[0].visuals[1].measures = ['amount'];
  const saved = hostedAnalysisInput(opened);
  assert.deepEqual(saved.definition.extension, { preserved: true });
  assert.equal(saved.definition.sheets[0].visuals[0].kpiVisual.visualId, originalId);
  assert.equal(saved.definition.sheets[0].visuals[0].kpiVisual.title.formatText.plainText, 'Changed visual');
  assert.equal(saved.definition.sheets[0].visuals.length, 2);
  assert.equal(saved.definition.dataSetIdentifierDeclarations.length, 1);
  assert.equal(saved.definition.dataSetIdentifierDeclarations[0].dataSetArn, 'opensight:dataset:prepared');
  assert.ok(!JSON.stringify(saved).includes('renderable-sales'));
  assert.throws(() => validateDraft({ ...opened, dataset: { ...opened.dataset, id: 'foreign' } }));
  const multiple = structuredClone(opened); multiple.bundle.original.members.push(structuredClone(multiple.bundle.original.members[0]));
  assert.throws(() => validateDraft(multiple));
});
