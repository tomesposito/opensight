import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, webcrypto } from 'node:crypto';
import { createSessionEmbeddingClient } from '../dist/index.js';
const origin = 'https://embed.example', parent = 'https://product.example';
function issued() { const id = randomBytes(24).toString('base64url'); return { sessionId: id, EmbedUrl: `${origin}/embed/sessions/${id}#bootstrap=key.${id}.${randomBytes(32).toString('base64url')}.${randomBytes(32).toString('base64url')}`, bootstrapExpiresAt: new Date(Date.now() + 300000).toISOString(), SessionLifetimeInMinutes: 600, configRevision: 1 }; }
function dom() {
  const listeners = new Map(), frameListeners = new Map(), messages = [], frames = [];
  const view = { location: { origin: parent }, crypto: webcrypto, addEventListener: (k, fn) => listeners.set(k, fn), removeEventListener: k => listeners.delete(k) };
  const container = { ownerDocument: { defaultView: view, createElement: () => ({ style: {}, contentWindow: { postMessage: (data, target) => messages.push({ data, target }) }, attributes: {}, setAttribute(k, v) { this.attributes[k] = v; },
    addEventListener: (k, fn) => frameListeners.set(k, fn), removeEventListener: k => frameListeners.delete(k), remove() { frames.splice(frames.indexOf(this), 1); } }) }, appendChild(frame) { frames.push(frame); } };
  return { container, frames, messages, view, emit: e => listeners.get('message')?.(e), loaded: () => frameListeners.get('load')?.(), listeners };
}
test('H6 SDK checks origin, frame, version, session and refresh generation; sends only handshake metadata', async () => {
  const d = dom(); let ready = 0, expired = 0, revoked = 0;
  const client = createSessionEmbeddingClient({ allowedEmbedOrigins: [origin], getEmbedUrl: async () => issued() });
  const handle = await client.mount(d.container, { onReady: () => ready++, onSessionExpired: () => expired++, onAuthorizationRevoked: () => revoked++ });
  d.loaded(); const init = d.messages[0]; assert.equal(init.target, origin); assert.deepEqual(Object.keys(init.data).sort(), ['channelId', 'sessionId', 'type', 'version']);
  const data = { ...init.data, type: 'opensight:session', event: 'ready' }, event = { origin, source: handle.iframe.contentWindow, data };
  for (const forged of [{ ...event, origin: 'https://evil.example' }, { ...event, source: {} }, { ...event, data: { ...data, version: 1 } }, { ...event, data: { ...data, channelId: 'forged' } }, { ...event, data: { ...data, sessionId: 'forged' } }, { ...event, data: { ...data, credential: 'should never be forwarded' } }]) d.emit(forged);
  assert.equal(ready, 0); d.emit(event); assert.equal(ready, 1);
  d.emit({ ...event, data: { ...data, event: 'sessionExpired' } }); d.emit({ ...event, data: { ...data, event: 'authorizationRevoked' } }); assert.equal(expired, 1); assert.equal(revoked, 1);
  await handle.refresh(); d.loaded(); d.emit(event); assert.equal(ready, 1);
  d.emit({ ...event, data: { ...d.messages.at(-1).data, type: 'opensight:session', event: 'ready' } }); assert.equal(ready, 2);
  handle.destroy(); handle.destroy(); assert.equal(d.listeners.size, 0); assert.equal(d.frames.length, 0);
  await assert.rejects(handle.refresh(), { code: 'EMBED_DESTROYED' });
});
test('H6 SDK refuses untrusted URLs, same-origin frames, malformed/expired bootstraps and cleans failed mounts', async () => {
  for (const attack of [r => ({ ...r, EmbedUrl: r.EmbedUrl.replace(origin, 'https://evil.example') }), r => ({ ...r, EmbedUrl: r.EmbedUrl.replace('#', '?token=leak#') }), r => ({ ...r, sessionId: 'wrong' }), r => ({ ...r, bootstrapExpiresAt: '2000-01-01T00:00:00Z' }), r => ({ ...r, EmbedUrl: r.EmbedUrl.replace('#bootstrap=', '#token=') })]) {
    const d = dom(), client = createSessionEmbeddingClient({ allowedEmbedOrigins: [origin], getEmbedUrl: async () => attack(issued()) });
    await assert.rejects(client.mount(d.container), { code: 'INVALID_RESPONSE' }); assert.equal(d.listeners.size, 0);
  }
  const d = dom(); await assert.rejects(createSessionEmbeddingClient({ allowedEmbedOrigins: [parent], getEmbedUrl: async () => issued() }).mount(d.container), { code: 'PARENT_ORIGIN_MISMATCH' });
  assert.throws(() => createSessionEmbeddingClient({ allowedEmbedOrigins: ['https://*.example/path'], getEmbedUrl: async () => issued() }), { code: 'INVALID_ORIGIN' });
});
test('H6 SDK racing refresh completion cannot overwrite a newer frame or survive destroy', async () => {
  const d = dom(); const pending = []; let calls = 0;
  const client = createSessionEmbeddingClient({ allowedEmbedOrigins: [origin], getEmbedUrl: async () => ++calls === 1 ? issued() : new Promise(resolve => pending.push(resolve)) });
  const handle = await client.mount(d.container), first = handle.refresh(), second = handle.refresh(), newest = issued();
  pending[1](newest); await second; pending[0](issued()); await first; assert.equal(handle.iframe.src, newest.EmbedUrl);
  const last = handle.refresh(); handle.destroy(); pending[2](issued()); await last; assert.equal(d.frames.length, 0);
});

test('H6 SDK retries initialization when the iframe attaches its listener after load', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const d = dom(), handle = await createSessionEmbeddingClient({ allowedEmbedOrigins: [origin], getEmbedUrl: async () => issued() }).mount(d.container);
  d.loaded(); assert.equal(d.messages.length, 1); t.mock.timers.tick(250); assert.equal(d.messages.length, 2);
  assert.deepEqual(d.messages[0], d.messages[1]);
  d.emit({ origin, source: handle.iframe.contentWindow, data: { ...d.messages[0].data, type: 'opensight:session', event: 'ready' } });
  t.mock.timers.tick(1000); assert.equal(d.messages.length, 2); handle.destroy();
});

test('H6 SDK stops handshake retries after a frame readiness timeout', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const d = dom(); let errors = 0;
  const handle = await createSessionEmbeddingClient({ allowedEmbedOrigins: [origin], getEmbedUrl: async () => issued() }).mount(d.container, { onError: () => errors++ });
  d.loaded(); t.mock.timers.tick(30000); assert.equal(errors, 1);
  const sent = d.messages.length; t.mock.timers.tick(1000); assert.equal(d.messages.length, sent); handle.destroy();
});

test('on-demand connectionRequired ends readiness timers without requesting a new URL; ready can recur', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] });
  const d = dom(); let issuedCount = 0, idle = 0, ready = 0, errors = 0;
  const handle = await createSessionEmbeddingClient({ allowedEmbedOrigins: [origin], getEmbedUrl: async () => { issuedCount++; return issued(); } }).mount(d.container, { onConnectionRequired: () => idle++, onReady: () => ready++, onError: () => errors++ });
  d.loaded(); const event = { origin, source: handle.iframe.contentWindow, data: { ...d.messages[0].data, type: 'opensight:session', event: 'connectionRequired' } };
  d.emit({ ...event, source: {} }); assert.equal(idle, 0); d.emit(event); assert.equal(idle, 1);
  t.mock.timers.tick(120000); assert.equal(errors, 0); assert.equal(issuedCount, 1); assert.equal(d.messages.length, 1);
  d.emit({ ...event, data: { ...event.data, event: 'ready' } }); d.emit(event); d.emit({ ...event, data: { ...event.data, event: 'ready' } }); assert.equal(ready, 2); assert.equal(issuedCount, 1); handle.destroy();
});

test('v2 mounts snapshot independent declarations for issuance and refresh, outside frame messages', async () => {
  const a = dom(), b = dom(), received = [];
  const client = createSessionEmbeddingClient({ allowedEmbedOrigins: [origin], getEmbedUrl: async (_signal, surface) => {
    received.push(surface.actions.authoring);
    const result = { ...issued(), Surface: structuredClone(surface) };
    surface.actions.authoring = 'disabled';
    return result;
  } });
  const options = { surface: { actions: { authoring: 'hidden' } } };
  const first = await client.mount(a.container, options);
  options.surface.actions.authoring = 'visible';
  const second = await client.mount(b.container, options);
  await first.refresh(); a.loaded();
  assert.deepEqual(received, ['hidden', 'visible', 'hidden']);
  assert.deepEqual(Object.keys(a.messages[0].data).sort(), ['channelId', 'sessionId', 'type', 'version']);
  first.destroy(); second.destroy();
});

test('v2 refuses malformed declarations and URLs issued without the requested presentation', async () => {
  const d = dom();
  let count = 0;
  const client = createSessionEmbeddingClient({ allowedEmbedOrigins: [origin], getEmbedUrl: async () => { count++; return issued(); } });
  await assert.rejects(client.mount(d.container, { surface: { chrome: { notices: 'hidden' } } }), { code: 'EMBED_SURFACE_INVALID' });
  assert.equal(count, 0);
  const options = { surface: { actions: { authoring: 'disabled' } } };
  await assert.rejects(client.mount(d.container, options), { code: 'EMBED_SURFACE_MISMATCH' });
  const wrong = createSessionEmbeddingClient({ allowedEmbedOrigins: [origin], getEmbedUrl: async () => ({ ...issued(), Surface: { actions: { authoring: 'visible' } } }) });
  await assert.rejects(wrong.mount(d.container, options), { code: 'EMBED_SURFACE_MISMATCH' });
  assert.deepEqual(d.frames, []); assert.equal(d.listeners.size, 0);
});

test('#490 mounts pass a stable preset name as the third issuance argument, outside frame messages', async t => {
  const a = dom(), b = dom(), received = [];
  const client = createSessionEmbeddingClient({ allowedEmbedOrigins: [origin], getEmbedUrl: async (signal, surface, appearancePreset) => {
    assert.ok(signal instanceof AbortSignal);
    received.push([surface, appearancePreset]);
    return { ...issued(), Surface: surface, AppearancePreset: appearancePreset };
  } });
  const options = { appearancePreset: 'Partner' }, surface = { chrome: { header: 'hidden' } };
  const first = await client.mount(a.container, options);
  t.after(() => first.destroy());
  options.appearancePreset = 'A'.repeat(40);
  const second = await client.mount(b.container, { ...options, surface });
  t.after(() => second.destroy());
  await first.refresh(); a.loaded();
  assert.deepEqual(received, [[undefined, 'Partner'], [surface, options.appearancePreset], [undefined, 'Partner']]);
  assert.deepEqual(Object.keys(a.messages[0].data).sort(), ['channelId', 'sessionId', 'type', 'version']);
});

test('#490 invalid preset names fail before issuance and unacknowledged presets never set the iframe URL', async () => {
  const d = dom();
  let calls = 0;
  const client = createSessionEmbeddingClient({ allowedEmbedOrigins: [origin], getEmbedUrl: async () => { calls++; return issued(); } });
  for (const appearancePreset of ['', '   ', 'a'.repeat(41), null, 1, ['Partner'], { name: 'Partner' }]) {
    await assert.rejects(client.mount(d.container, { appearancePreset }), { code: 'EMBED_APPEARANCE_PRESET_INVALID' });
  }
  assert.equal(calls, 0);
  const wrong = createSessionEmbeddingClient({ allowedEmbedOrigins: [origin], getEmbedUrl: async () => ({ ...issued(), AppearancePreset: 'partner' }) });
  const { createElement } = d.container.ownerDocument;
  for (const issuer of [client, wrong]) {
    const iframe = createElement();
    d.container.ownerDocument.createElement = () => iframe;
    await assert.rejects(issuer.mount(d.container, { appearancePreset: 'Partner' }), { code: 'EMBED_APPEARANCE_PRESET_MISMATCH' });
    assert.equal(iframe.src, undefined);
    assert.deepEqual(d.frames, []); assert.equal(d.listeners.size, 0);
  }
});

test('#340 callbacks receive strict data events only on the ready, bound channel', async t => {
  const d = dom(), received = [];
  const handle = await createSessionEmbeddingClient({ allowedEmbedOrigins: [origin], getEmbedUrl: async () => issued() })
    .mount(d.container, { onDataEvent: event => received.push(event) });
  t.after(() => handle.destroy());
  d.loaded();
  const init = d.messages[0].data;
  const selection = { type: 'selection', visualId: 'sales', values: { Region: 'East' } };
  const data = { ...init, type: 'opensight:data', payload: selection };
  const event = { origin, source: handle.iframe.contentWindow, data };
  d.emit(event);
  const status = name => d.emit({ ...event, data: { ...init, type: 'opensight:session', event: name } });
  status('ready');
  for (const invalid of [{ ...event, source: {} }, { ...event, origin: parent }, ...[
    { version: 1 }, { channelId: 'other' }, { sessionId: 'other' }, { authorization: 'extra' },
    { payload: { ...selection, token: 'extra' } }, { payload: { ...selection, values: { Region: {} } } },
    { payload: { type: 'save', analysisId: 'x', version: 0 } },
    { payload: { type: 'navigation', path: '//external.test' } },
    { payload: { type: 'filterState', filters: { Region: [null] } } },
  ].map(override => ({ ...event, data: { ...data, ...override } }))]) d.emit(invalid);
  const frameWindow = handle.iframe.contentWindow;
  handle.iframe.contentWindow = null;
  d.emit({ ...event, source: null });
  handle.iframe.contentWindow = frameWindow;
  assert.deepEqual(received, []);
  const valid = [selection, { type: 'filterState', filters: { Region: ['East'] } },
    { type: 'navigation', path: '/dashboards/sales' }, { type: 'save', analysisId: 'sales', version: 2 }];
  for (const payload of valid) d.emit({ ...event, data: { ...data, payload } });
  assert.deepEqual(received, valid);
  status('connectionRequired'); d.emit(event); status('ready'); status('sessionExpired'); d.emit(event);
  assert.deepEqual(received, valid);
});

test('#340 SDK addresses actions to the ready generation and rejects malformed commands', async t => {
  const d = dom(), handle = await createSessionEmbeddingClient({ allowedEmbedOrigins: [origin], getEmbedUrl: async () => issued() }).mount(d.container);
  t.after(() => handle.destroy());
  const payload = { type: 'refresh' };
  handle.sendAction(payload); d.loaded(); assert.equal(d.messages.length, 1);
  const init = d.messages[0].data;
  d.emit({ origin, source: handle.iframe.contentWindow, data: { ...init, type: 'opensight:session', event: 'ready' } });
  handle.sendAction(payload);
  assert.deepEqual(d.messages[1], { target: origin, data: { ...init, type: 'opensight:action', payload } });
  assert.throws(() => handle.sendAction({ ...payload, sessionId: 'other' }), { code: 'EMBED_ACTION_INVALID' });
  await handle.refresh(); handle.sendAction(payload); assert.equal(d.messages.length, 2);
});

test('#489 session onHeight and autoResize are independent per mount', async t => {
  const client = createSessionEmbeddingClient({ allowedEmbedOrigins: [origin], getEmbedUrl: async () => issued() });
  for (const options of [{}, { autoResize: false }, { autoResize: true }]) {
    const d = dom(), heights = [];
    const handle = await client.mount(d.container, { ...options, onHeight: h => heights.push(h), onDataEvent: () => assert.fail('unexpected data event') });
    t.after(handle.destroy);
    d.loaded();
    const init = d.messages[0].data, frame = { origin, source: handle.iframe.contentWindow };
    d.emit({ ...frame, data: { ...init, type: 'opensight:session', event: 'ready' } });
    assert.equal(handle.iframe.style.height, '100%');
    for (const height of [640, 900, 0]) {
      d.emit({ ...frame, data: { ...init, type: 'opensight:height', payload: { height } } });
      assert.equal(handle.iframe.style.height, options.autoResize ? `${height}px` : '100%');
    }
    assert.deepEqual(heights, [640, 900, 0]);
    assert.equal(handle.iframe.style.width, '100%');
  }
});

test('#489 session height requires the ready frame, exact origin, current binding and numeric payload only', async t => {
  const d = dom(), heights = [], other = 'https://other.example';
  const handle = await createSessionEmbeddingClient({ allowedEmbedOrigins: [origin, other], getEmbedUrl: async () => issued() })
    .mount(d.container, { autoResize: true, onHeight: h => heights.push(h) });
  t.after(handle.destroy);
  d.loaded();
  const data = { ...d.messages[0].data, type: 'opensight:height', payload: { height: 480 } };
  const event = { origin, source: handle.iframe.contentWindow, data };
  const status = name => d.emit({ ...event, data: { ...d.messages.at(-1).data, type: 'opensight:session', event: name } });
  d.emit(event);
  status('ready');
  d.emit({ ...event, origin: other });
  d.emit({ ...event, source: {} });
  for (const change of [{ version: 1 }, { channelId: 'wrong' }, { sessionId: 'wrong' }, { extra: true },
    ...[null, 480, {}, { height: '480' }, { height: -1 }, { height: NaN }, { height: Infinity },
      { height: 480, values: {} }].map(payload => ({ payload }))]) {
    d.emit({ ...event, data: { ...data, ...change } });
  }
  status('connectionRequired');
  d.emit(event);
  assert.deepEqual(heights, []);
  assert.equal(handle.iframe.style.height, '100%');
  status('ready');
  d.emit(event);
  const late = { ...event, data: { ...data, payload: { height: 800 } } };
  status('authorizationRevoked');
  d.emit(late);
  await handle.refresh();
  d.loaded();
  status('ready');
  d.emit(late);
  assert.deepEqual(heights, [480]);
  assert.equal(handle.iframe.style.height, '480px');
});

test('#340 registration is snapshotted per mount and unknown, partial or enlarged custom payloads are dropped', async t => {
  const d = dom(), received = [], action = { id: 'open', label: 'Open record', columns: ['region', 'account'] };
  const client = createSessionEmbeddingClient({ allowedEmbedOrigins: [origin], getEmbedUrl: async () => issued() });
  for (const customActions of [null, {}, [action, action], [{ ...action, columns: [] }], [{ ...action, columns: ['a', 'a'] }], [{ ...action, token: 'extra' }]]) {
    await assert.rejects(client.mount(d.container, { customActions }), { code: 'EMBED_CUSTOM_ACTION_INVALID' });
  }
  const handle = await client.mount(d.container, { customActions: [action], onDataEvent: e => received.push(e) });
  t.after(() => handle.destroy());
  action.columns.push('extra');
  d.loaded(); const { customActions, ...init } = d.messages[0].data;
  assert.deepEqual(customActions[0].columns, ['region', 'account']);
  const frame = { origin, source: handle.iframe.contentWindow };
  d.emit({ ...frame, data: { ...init, type: 'opensight:session', event: 'ready' } });
  const payload = { type: 'customAction', actionId: 'open', visualId: 'sales', values: { account: 42, region: 'east' } };
  for (const override of [{ actionId: 'unknown' }, { values: { region: 'east' } }, { values: { ...payload.values, extra: true } }]) {
    d.emit({ ...frame, data: { ...init, type: 'opensight:data', payload: { ...payload, ...override } } });
  }
  assert.deepEqual(received, []);
  d.emit({ ...frame, data: { ...init, type: 'opensight:data', payload } });
  assert.deepEqual(received, [payload]);
});

test('#505 mounted SDK validates bookmark requests and binds replies to the exact ready frame and request', async t => {
  const d = dom(), client = createSessionEmbeddingClient({ allowedEmbedOrigins: [origin], getEmbedUrl: async () => issued() });
  const handle = await client.mount(d.container); t.after(handle.destroy);
  d.loaded();
  const init = d.messages[0].data, source = handle.iframe.contentWindow;
  const status = event => d.emit({ origin, source, data: { ...init, type: 'opensight:session', event } });
  const reply = payload => ({ ...d.messages.at(-1).data, type: 'opensight:bookmarkResult', payload });
  const now = new Date().toISOString(), bookmark = { id: 'item', name: 'East', createdAt: now, updatedAt: now };
  await assert.rejects(handle.listBookmarks(), { code: 'EMBED_UNAVAILABLE' });
  status('ready');
  for (const name of ['', '<x>', 'a'.repeat(41)]) await assert.rejects(handle.saveBookmark(name), { code: 'EMBED_BOOKMARK_INVALID' });
  await assert.rejects(handle.applyBookmark('../content'), { code: 'EMBED_BOOKMARK_INVALID' });
  assert.equal(d.messages.length, 1);
  const save = handle.saveBookmark('East');
  assert.deepEqual(d.messages[1], { target: origin, data: { ...init, type: 'opensight:bookmark', requestId: 1, payload: { action: 'save', name: 'East' } } });
  await assert.rejects(handle.listBookmarks(), { code: 'EMBED_BUSY' });
  const data = reply({ action: 'save', bookmark }), wrong = { ...data, payload: { action: 'save', bookmark: { ...bookmark, name: 'Wrong' } } };
  d.emit({ origin: 'https://other.example', source, data: wrong });
  d.emit({ origin, source: {}, data: wrong });
  for (const change of [{ version: 1 }, { channelId: 'old' }, { sessionId: 'other' }, { requestId: 2 }, { extra: true },
    { payload: { action: 'apply' } }, { payload: { action: 'save', bookmark: { ...bookmark, state: {} } } }]) {
    d.emit({ origin, source, data: { ...wrong, ...change } });
  }
  d.emit({ origin, source, data });
  assert.deepEqual(await save, bookmark);
  const list = handle.listBookmarks();
  d.emit({ origin, source, data: reply({ action: 'list', bookmarks: Array(26).fill(bookmark) }) });
  d.emit({ origin, source, data: reply({ action: 'list', bookmarks: [bookmark] }) });
  assert.deepEqual(await list, [bookmark]);
  const apply = handle.applyBookmark(bookmark.id);
  assert.deepEqual(d.messages.at(-1).data.payload, { action: 'apply', id: bookmark.id });
  d.emit({ origin, source, data: reply({ action: 'apply' }) });
  assert.equal(await apply, undefined);
  const remove = handle.deleteBookmark(bookmark.id);
  assert.deepEqual(d.messages.at(-1).data.payload, { action: 'delete', id: bookmark.id });
  d.emit({ origin, source, data: reply({ action: 'error', code: 'RESOURCE_NOT_FOUND' }) });
  await assert.rejects(remove, { code: 'RESOURCE_NOT_FOUND' });
  const stale = handle.listBookmarks(); status('connectionRequired');
  await assert.rejects(stale, { code: 'EMBED_UNAVAILABLE' });
  status('ready');
  const revoked = handle.listBookmarks(); status('authorizationRevoked');
  await assert.rejects(revoked, { code: 'EMBED_SESSION_REVOKED' });
  await assert.rejects(handle.listBookmarks(), { code: 'EMBED_UNAVAILABLE' });
});

test('#505 pending requests cannot outlive a refresh, timeout or destroyed mount', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const d = dom(), handle = await createSessionEmbeddingClient({ allowedEmbedOrigins: [origin], getEmbedUrl: async () => issued() }).mount(d.container);
  t.after(handle.destroy);
  const ready = () => {
    d.loaded();
    d.emit({ origin, source: handle.iframe.contentWindow, data: { ...d.messages.at(-1).data, type: 'opensight:session', event: 'ready' } });
  };
  ready();
  const pending = handle.listBookmarks();
  await Promise.all([assert.rejects(pending, { code: 'EMBED_UNAVAILABLE' }), handle.refresh()]);
  ready();
  const timed = handle.applyBookmark('a'); t.mock.timers.tick(30000);
  await assert.rejects(timed, { code: 'EMBED_BOOKMARK_TIMEOUT' });
  const remove = handle.deleteBookmark('a'); handle.destroy();
  await assert.rejects(remove, { code: 'EMBED_DESTROYED' });
  await assert.rejects(handle.saveBookmark('East'), { code: 'EMBED_DESTROYED' });
});
