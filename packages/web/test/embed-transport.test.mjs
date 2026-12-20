import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { startEmbedTransport } from '../build/test/embed-transport.js';
import { embedOriginFilter } from '@opensight/embedding-sdk/origins';
const id = randomBytes(24).toString('base64url'), credential = randomBytes(32).toString('base64url'), bootstrap = randomBytes(32).toString('base64url'), parentOrigin = 'https://product.example';
function browser() {
  const listeners = new Map(), docListeners = new Map(), timers = new Map(), intervals = new Map(), events = []; let next = 1;
  const parent = { postMessage: (data, target) => events.push({ data, target }) };
  const view = { parent, location: { origin: 'https://embed.example' }, document: { visibilityState: 'visible', addEventListener: (k, v) => docListeners.set(k, v), removeEventListener: k => docListeners.delete(k) },
    addEventListener: (k, v) => listeners.set(k, v), removeEventListener: k => listeners.delete(k),
    setTimeout: (fn, ms) => { const id = next++; timers.set(id, { fn, ms }); return id; }, clearTimeout: id => timers.delete(id),
    setInterval: (fn, ms) => { const id = next++; intervals.set(id, { fn, ms }); return id; }, clearInterval: id => intervals.delete(id) };
  return { view, timers, intervals, events, listeners, emit: event => listeners.get('message')?.(event), visibility: value => { view.document.visibilityState = value; docListeners.get('visibilitychange')?.(); } };
}
const settle = () => new Promise(r => setImmediate(r));
const event = b => ({ source: b.view.parent, origin: parentOrigin, data: { type: 'opensight:initialize', version: 2, sessionId: id, channelId: randomBytes(24).toString('base64url') } });
test('H6 iframe rejects forged initialization and omits cookies; parent never receives credentials or content', async () => {
  const b = browser(), states = [], calls = [], expiresAt = Date.now() + 900000;
  const transport = startEmbedTransport({ sessionId: id, allowedDomains: [parentOrigin] }, bootstrap, s => states.push(s), async t => { await t.request('content'); t.ready(); }, b.view,
    async (url, options) => { calls.push({ url, options }); return new Response(JSON.stringify(url.endsWith('/redeem') ? { credential, expiresAt } : { expiresAt }), { status: 200 }); });
  const valid = event(b);
  for (const forged of [{ ...valid, source: {} }, { ...valid, origin: 'https://evil.example' }, { ...valid, data: { ...valid.data, version: 1 } }, { ...valid, data: { ...valid.data, sessionId: 'other' } }, { ...valid, data: { ...valid.data, token: 'forged' } }]) b.emit(forged);
  await settle(); assert.equal(calls.length, 0); b.emit(valid); await settle();
  assert.deepEqual(states, ['ready']); assert.equal(calls.length, 3);
  assert.ok(calls.every(c => c.options.credentials === 'omit' && c.options.cache === 'no-store' && c.options.redirect === 'error'));
  assert.equal(calls[0].options.headers.Authorization, undefined); assert.equal(calls[1].options.headers.Authorization, `Embed ${credential}`);
  assert.ok(!JSON.stringify(b.events).includes(credential)); assert.ok(!JSON.stringify(b.events).includes(bootstrap));
  assert.equal(b.events[0].target, parentOrigin); assert.equal(b.events[0].data.event, 'ready');
  b.emit(valid); await settle(); assert.equal(calls.length, 3);
  transport.destroy(); assert.equal(b.listeners.size, 0); assert.equal(b.timers.size, 0); assert.equal(b.intervals.size, 0);
});

test('#450 filter-only shell binds the configured parent and rejects unlisted origins without a list', async () => {
  const b = browser(), states = [], calls = [], expiresAt = Date.now() + 900000;
  const shell = { sessionId: id, allowedDomainFilter: embedOriginFilter([parentOrigin, 'https://second.example']) };
  const transport = startEmbedTransport(shell, bootstrap, s => states.push(s), async t => t.ready(), b.view,
    async (url, options) => { calls.push({ url, options }); return new Response(JSON.stringify(url.endsWith('/redeem') ? { credential, expiresAt } : { expiresAt })); });
  const valid = event(b);
  b.emit({ ...valid, origin: 'https://evil.example' }); await settle(); assert.equal(calls.length, 0); assert.deepEqual(states, []);
  b.emit(valid); await settle(); assert.deepEqual(states, ['ready']); assert.ok(calls.length > 0);
  transport.destroy();
  const b2 = browser(), calls2 = [];
  const closed = startEmbedTransport({ sessionId: id }, bootstrap, () => {}, async t => t.ready(), b2.view,
    async (url, options) => { calls2.push({ url, options }); return new Response(JSON.stringify({ credential, expiresAt })); });
  b2.emit(event(b2)); await settle(); assert.equal(calls2.length, 0, 'a shell with neither list nor filter fails closed');
  closed.destroy();
});

test('#335 frame submits reader state as an authenticated content POST without parent messages', async () => {
  const b = browser(), calls = [], expiresAt = Date.now() + 900000;
  const transport = startEmbedTransport({ sessionId: id, allowedDomains: [parentOrigin] }, bootstrap, () => {}, async t => t.ready(), b.view,
    async (url, options) => { calls.push({ url, options }); return new Response(JSON.stringify(url.endsWith('/redeem') ? { credential, expiresAt } : { expiresAt })); });
  b.emit(event(b)); await settle();
  const state = { filters: { Region: ['east'] }, parameters: { Minimum: [25] } };
  await transport.request('content', state);
  const request = calls.at(-1); assert.ok(request.url.endsWith('/content')); assert.equal(request.options.method, 'POST');
  assert.equal(request.options.headers.Authorization, `Embed ${credential}`); assert.equal(request.options.credentials, 'omit');
  assert.deepEqual(JSON.parse(request.options.body), state); assert.ok(!JSON.stringify(b.events).includes('Minimum'));
  transport.destroy();
});
test('H6 iframe revocation, status outage and expiry clear memory and view within the declared bound', async () => {
  for (const mode of ['revoked', 'outage', 'watchdog', 'expired']) {
    const b = browser(), states = [], expiresAt = Date.now() + 900000; let statusCalls = 0;
    const transport = startEmbedTransport({ sessionId: id, allowedDomains: [parentOrigin] }, bootstrap, s => states.push(s), async t => t.ready(), b.view, async url => {
      if (url.endsWith('/redeem')) return new Response(JSON.stringify({ credential, expiresAt }));
      if (++statusCalls > 1) {
        if (mode === 'outage') throw new Error('no network');
        return new Response(JSON.stringify({ errorCode: mode === 'expired' ? 'EMBED_SESSION_EXPIRED' : 'EMBED_SESSION_REVOKED' }), { status: 401 });
      }
      return new Response(JSON.stringify({ expiresAt }));
    });
    b.emit(event(b)); await settle(); assert.equal(states.at(-1), 'ready');
    if (mode === 'watchdog') [...b.timers.values()].find(t => t.ms <= 45000).fn();
    else [...b.intervals.values()][0].fn();
    await settle(); assert.equal(states.at(-1), mode === 'expired' ? 'expired' : mode === 'outage' ? 'error' : 'revoked');
    assert.equal(b.intervals.size, 0); await assert.rejects(transport.request('content')); assert.ok(!JSON.stringify(b.events).includes(credential));
    transport.destroy();
  }
});
test('H6 iframe hides on backgrounding and requires fresh status on resume; save ends session', async () => {
  const b = browser(), states = [], expiresAt = Date.now() + 900000; let calls = 0;
  const transport = startEmbedTransport({ sessionId: id, allowedDomains: [parentOrigin] }, bootstrap, s => states.push(s), async t => t.ready(), b.view, async url => { calls++; return new Response(JSON.stringify(url.endsWith('/redeem') ? { credential, expiresAt } : { expiresAt })); });
  b.emit(event(b)); await settle(); b.visibility('hidden'); assert.equal(states.at(-1), 'loading'); b.visibility('visible'); await settle(); assert.equal(states.at(-1), 'ready'); assert.equal(calls, 3);
  transport.saved(); assert.equal(states.at(-1), 'saved'); assert.equal(b.events.at(-1).data.event, 'saved'); await assert.rejects(transport.request('content')); transport.destroy();
});

for (const fullApp of [undefined, { landingRoute: '/dashboards' }]) {
  test(`#489 ${fullApp ? 'full app' : 'dashboard'} sends only changed heights to the bound parent while live`, async t => {
    const b = browser(), expiresAt = Date.now() + 900000, init = event(b);
    const transport = startEmbedTransport({ sessionId: id, allowedDomains: [parentOrigin], fullApp }, bootstrap, () => {}, async t => t.ready(), b.view,
      async url => Response.json(url.endsWith('/redeem') ? { credential, expiresAt } : { expiresAt }));
    t.after(() => transport.destroy());
    const report = transport.events.height;
    report(420);
    b.emit(init); await settle();
    for (const height of [420, 420, NaN, Infinity, -1, '500', 580, 0]) report(height);
    b.visibility('hidden'); report(250);
    b.visibility('visible'); await settle();
    report(0); report(250);
    transport.saved(); report(300);
    assert.deepEqual(b.events.filter(e => e.data.type === 'opensight:height'), [420, 580, 0, 250].map(height => ({
      target: parentOrigin, data: { ...init.data, type: 'opensight:height', payload: { height } },
    })));
  });
}

test('#340 frame emits projected data on its live channel only', async t => {
  const b = browser(), expiresAt = Date.now() + 900000, init = event(b);
  const transport = startEmbedTransport({ sessionId: id, allowedDomains: [parentOrigin] }, bootstrap, () => {}, async t => t.ready(), b.view,
    async url => Response.json(url.endsWith('/redeem') ? { credential, expiresAt } : { expiresAt }));
  t.after(() => transport.destroy());
  const payload = { type: 'selection', visualId: 'sales', values: { Region: 'East' } };
  transport.events.emit(payload); b.emit(init); await settle();
  transport.events.emit({ ...payload, credential }); transport.events.emit(payload);
  b.visibility('hidden'); transport.events.emit(payload);
  b.visibility('visible'); transport.events.emit(payload); await settle();
  transport.saved(); transport.events.emit(payload);
  assert.deepEqual(b.events.filter(e => e.data.type === 'opensight:data'), [
    { target: parentOrigin, data: { ...init.data, type: 'opensight:data', payload } },
  ]);
});

const surface = { menus: { navigation: 'visible', account: 'hidden' }, actions: { filtering: 'visible', authoring: 'hidden', question: 'disabled', parameterControls: 'visible' }, chrome: { header: 'visible' } };
test('#340 host actions require a live session, bound parent, exact shape and exposed target', async t => {
  const b = browser(), init = event(b), actions = [], expiresAt = Date.now() + 900000, otherAllowed = 'https://second.example';
  const profile = structuredClone(surface);
  const transport = startEmbedTransport({ sessionId: id, allowedDomains: [parentOrigin, otherAllowed], surface: profile }, bootstrap, () => {}, async t => t.ready(), b.view,
    async url => Response.json(url.endsWith('/redeem') ? { credential, expiresAt } : { expiresAt }));
  t.after(() => transport.destroy());
  const unsubscribe = transport.events.onAction(action => actions.push(action));
  const payload = { type: 'setFilter', filterId: 'regions', values: ['East'] };
  const data = { ...init.data, type: 'opensight:action', payload };
  const action = { ...init, data };
  b.emit(action); b.emit(init); b.emit(action); await settle();
  for (const invalid of [{ ...action, source: {} }, { ...action, origin: otherAllowed }, { ...action, origin: 'https://evil.example' },
    ...[{ version: 1 }, { sessionId: 'wrong' }, { channelId: 'wrong' }, { token: 'extra' },
      { payload: { ...payload, extra: true } }, { payload: { ...payload, values: [NaN] } },
      { payload: { type: 'navigate', path: '/ask-o' } }, { payload: { type: 'navigate', path: '/analyses/new' } },
      { payload: { type: 'navigate', path: '/admin/users' } }, { payload: { type: 'refresh', path: '/data' } },
      { payload: { type: 'customAction', actionId: 'open' } },
    ].map(override => ({ ...action, data: { ...data, ...override } }))]) b.emit(invalid);
  assert.deepEqual(actions, []);
  for (const state of ['disabled', 'hidden']) { profile.actions.filtering = state; b.emit(action); }
  profile.actions.filtering = 'visible';
  const navigate = { type: 'navigate', path: '/data' };
  for (const state of ['disabled', 'hidden']) {
    profile.menus.navigation = state;
    b.emit({ ...action, data: { ...data, payload: navigate } });
  }
  profile.menus.navigation = 'visible';
  b.emit(action); b.emit({ ...action, data: { ...data, payload: navigate } });
  b.visibility('hidden'); b.emit(action); b.visibility('visible'); b.emit(action); await settle();
  b.emit({ ...action, data: { ...data, payload: { type: 'refresh' } } });
  unsubscribe(); b.emit(action);
  assert.deepEqual(actions, [payload, navigate, { type: 'refresh' }]);
});

test('#340 malformed initialization cannot bind custom actions and later messages cannot replace them', async t => {
  const b = browser(), expiresAt = Date.now() + 900000, init = event(b), states = [];
  const transport = startEmbedTransport({ sessionId: id, allowedDomains: [parentOrigin], surface }, bootstrap, state => states.push(state), async t => t.ready(), b.view,
    async url => Response.json(url.endsWith('/redeem') ? { credential, expiresAt } : { expiresAt }));
  t.after(() => transport.destroy());
  const action = { id: 'open', label: 'Open', columns: ['region'] };
  const register = customActions => b.emit({ ...init, data: { ...init.data, customActions } });
  b.emit({ ...init, data: Object.assign([], init.data) });
  for (const invalid of [null, [action, action], [{ ...action, label: [] }], [{ ...action, token: 'extra' }]]) register(invalid);
  await settle(); assert.deepEqual(states, []);
  register([action]); await settle();
  register([{ ...action, columns: ['private'] }]);
  const payload = { type: 'customAction', actionId: 'open', visualId: 'sales', values: { region: 'west' } };
  for (const invalid of [{ ...payload, actionId: 'forged' }, { ...payload, values: { private: 1 } }, { ...payload, values: {} }]) transport.events.emit(invalid);
  transport.events.emit(payload);
  assert.deepEqual(b.events.filter(e => e.data.payload).map(e => e.data.payload), [payload]);
});

test('#505 bookmark validation is recoverable but revocation still clears the frame', async t => {
  const b = browser(), calls = [], states = [], expiresAt = Date.now() + 900000;
  const transport = startEmbedTransport({ sessionId: id, allowedDomains: [parentOrigin] }, bootstrap, s => states.push(s), async t => t.ready(), b.view,
    async (url, options) => {
      if (url.includes('/bookmarks')) {
        calls.push({ url, options });
        if (options.method === 'POST') return Response.json({ errorCode: 'EMBED_BOOKMARK_NAME_CONFLICT' }, { status: 409 });
        if (options.method === 'DELETE') return Response.json({ deleted: true });
        return Response.json({ errorCode: 'EMBED_SESSION_REVOKED' }, { status: 401 });
      }
      return Response.json(url.endsWith('/redeem') ? { credential, expiresAt } : { expiresAt });
    });
  t.after(() => transport.destroy());
  b.emit(event(b)); await settle();
  await assert.rejects(transport.request('bookmarks', { name: 'East', state: {} }), { code: 'EMBED_BOOKMARK_NAME_CONFLICT' });
  assert.deepEqual(states, ['ready']);
  await transport.request('bookmarks/id', undefined, 'DELETE');
  assert.equal(calls[1].options.method, 'DELETE');
  assert.ok(calls.every(c => c.options.headers.Authorization === 'Embed ' + credential && c.options.credentials === 'omit'));
  await assert.rejects(transport.request('bookmarks'));
  assert.equal(states.at(-1), 'revoked');
});

test('#505 the bookmark channel rejects forged, replayed and hidden-frame requests and sends metadata only', async t => {
  const b = browser(), expiresAt = Date.now() + 900000, init = event(b), calls = [];
  const surface = { menus: { navigation: 'hidden', account: 'hidden' }, actions: { filtering: 'visible', authoring: 'hidden', question: 'hidden', parameterControls: 'hidden' }, chrome: { header: 'visible' } };
  const transport = startEmbedTransport({ sessionId: id, allowedDomains: [parentOrigin], surface }, bootstrap, () => {}, async t => t.ready(), b.view,
    async url => Response.json(url.endsWith('/redeem') ? { credential, expiresAt } : { expiresAt }));
  t.after(() => transport.destroy());
  b.emit(init); await settle();
  const remove = transport.events.onBookmark(async command => {
    calls.push(command);
    return command.action === 'list' ? { action: 'list', bookmarks: [] } : { action: 'apply', state: { private: true } };
  });
  const data = { ...init.data, type: 'opensight:bookmark', requestId: 1, payload: { action: 'list' } };
  const valid = { ...init, data };
  for (const change of [{ origin: 'https://other.example' }, { source: {} }]) b.emit({ ...valid, ...change });
  for (const change of [{ sessionId: 'other' }, { channelId: 'other' }, { version: 1 }, { extra: true },
    { payload: { action: 'save', name: 'Other', state: {} } }, { payload: { action: 'delete', id: '../content' } }]) {
    b.emit({ ...init, data: { ...data, ...change } });
  }
  b.visibility('hidden'); b.emit(valid); assert.equal(calls.length, 0);
  b.visibility('visible'); await settle();
  b.emit(valid); b.emit(valid); await settle();
  assert.deepEqual(calls, [{ action: 'list' }]);
  assert.deepEqual(b.events.at(-1), { target: parentOrigin, data: { ...data, type: 'opensight:bookmarkResult', payload: { action: 'list', bookmarks: [] } } });
  const count = b.events.length;
  b.emit({ ...init, data: { ...data, requestId: 2, payload: { action: 'apply', id: 'item' } } }); await settle();
  assert.equal(b.events.length, count, 'extra fields never reach the host');
  surface.actions.filtering = 'disabled';
  b.emit({ ...init, data: { ...data, requestId: 3, payload: { action: 'apply', id: 'item' } } });
  assert.deepEqual(b.events.at(-1).data.payload, { action: 'error', code: 'EMBED_FEATURE_DISABLED' });
  assert.equal(calls.length, 2);
  remove();
  b.emit({ ...init, data: { ...data, requestId: 4 } });
  assert.deepEqual(b.events.at(-1).data.payload, { action: 'error', code: 'EMBED_SCOPE_DENIED' });
});
