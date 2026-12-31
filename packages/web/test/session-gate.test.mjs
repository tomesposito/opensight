import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement, StrictMode } from 'react';
import { create } from 'react-test-renderer';
import { SessionGate, SESSION_TIMEOUT_MS } from '../build/test/SessionGate.js';
import { SignIn } from '../build/test/SignIn.js';
import { StartupError } from '../build/test/workspace-startup.js';
import { FirstRun } from '../build/test/FirstRun.js';
import { Application } from '../build/test/Application.js';
import { AppNavigation } from '../build/test/AppNavigation.js';
import { Author } from '../build/test/Author.js';
import { DataPrep } from '../build/test/DataPrep.js';
import { DataLanding } from '../build/test/DataLanding.js';
import { Dashboard } from '../build/test/Dashboard.js';
import { AccessProvider, demoAccess, useAccess } from '../build/test/access.js';
import { ApiError, createApiClient } from '../build/test/api-client.js';

const registered = { id: 'registered', namespaceId: 'workspace', name: 'Registered user', role: 'author' };
const missing = () => { throw new ApiError('private details', 503, 'SECURITY_NOT_CONFIGURED'); };
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
function Probe() { return createElement('output', { 'data-access': useAccess() }, 'Existing application'); }

async function mount(t, element, cookie = '') {
  const oldWindow = globalThis.window, oldAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const events = new EventTarget();
  const storage = new Map();
  globalThis.window = {
    setTimeout: (...args) => setTimeout(...args), clearTimeout: id => clearTimeout(id),
    setInterval: (...args) => setInterval(...args), clearInterval: id => clearInterval(id),
    addEventListener: (...args) => events.addEventListener(...args), removeEventListener: (...args) => events.removeEventListener(...args),
    document: Object.assign(new EventTarget(), { cookie, visibilityState: 'visible' }),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
  };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let renderer;
  await act(async () => { renderer = create(element); });
  t.after(async () => { await act(async () => renderer.unmount()); globalThis.window = oldWindow; globalThis.IS_REACT_ACT_ENVIRONMENT = oldAct; });
  return { renderer, focus: () => act(async () => events.dispatchEvent(new Event('focus'))) };
}
const gate = (client, offline = false) => createElement(SessionGate, { client, offline }, createElement(Probe));
const first = ui => ui.renderer.root.findByType(FirstRun);
const signin = ui => ui.renderer.root.findByType(SignIn);

test('missing security blocks application mount until the user explicitly chooses samples', async t => {
  let calls = 0;
  const ui = await mount(t, gate({ async getSession() { calls++; return missing(); } }));
  assert.equal(first(ui).props.issue, 'not-configured');
  assert.equal(ui.renderer.root.findAllByType(Probe).length, 0);
  assert.doesNotMatch(JSON.stringify(ui.renderer.toJSON()), /private details/);
  await act(async () => first(ui).props.onDemo());
  assert.equal(ui.renderer.root.findByType('output').props['data-access'].mode, 'demo');
  assert.equal(ui.renderer.root.findByType('output').props['data-access'].aiClient, undefined);
  assert.match(JSON.stringify(ui.renderer.toJSON()), /Public samples only.*No hosted session/);
  await ui.focus();
  assert.equal(calls, 1);
  await act(async () => ui.renderer.root.findByType('button').props.onClick());
  assert.equal(calls, 2);
  assert.equal(first(ui).props.issue, 'not-configured');
});

test('valid configured session preserves registered identity, capabilities and client', async t => {
  const client = { async getSession() { return registered; }, getAIStatus() {} };
  const ui = await mount(t, gate(client));
  assert.deepEqual(ui.renderer.root.findByType('output').props['data-access'], { mode: 'hosted', session: registered, aiClient: client });
  assert.equal(ui.renderer.root.findAllByType(FirstRun).length, 0);
  assert.equal(ui.renderer.root.findAllByType('aside').length, 0);
});

test('rejected credentials and outages get distinct recovery screens; explicit retry succeeds', async t => {
  let failure = new ApiError('private session details', 401);
  const ui = await mount(t, gate({ async getSession() { if (failure) throw failure; return registered; } }));
  assert.equal(signin(ui).props.onSignIn instanceof Function, true);
  failure = new TypeError('connection refused');
  await act(async () => signin(ui).props.onRetry());
  assert.equal(first(ui).props.issue, 'unavailable');
  failure = undefined;
  await act(async () => first(ui).props.onRetry());
  assert.equal(ui.renderer.root.findByType('output').props['data-access'].mode, 'hosted');
});

test('focus revocation removes the app, explicit retry recovers, and demo stops polling', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let valid = true, calls = 0;
  const ui = await mount(t, gate({ async getSession() { calls++; if (valid) return registered; throw new ApiError('Expired', 403); } }));
  valid = false;
  await ui.focus();
  assert.equal(signin(ui).props.onSignIn instanceof Function, true);
  assert.equal(ui.renderer.root.findAllByType(Probe).length, 0);
  valid = true;
  await act(async () => signin(ui).props.onRetry());
  assert.equal(ui.renderer.root.findAllByType(Probe).length, 1);
  valid = false;
  await ui.focus();
  await act(async () => signin(ui).props.onDemo());
  const before = calls;
  await act(async () => t.mock.timers.tick(90_000));
  assert.equal(calls, before);
});

test('slow session requests time out into actionable recovery and abort on unmount', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let signal;
  const ui = await mount(t, gate({ getSession(value) { signal = value; return new Promise((_, reject) => value.addEventListener('abort', () => reject(new Error('aborted')), { once: true })); } }));
  // The landing page must not flash during the first check — a minimal loading state shows instead.
  assert.equal(ui.renderer.root.findAllByType(FirstRun).length, 0);
  assert.match(JSON.stringify(ui.renderer.toJSON()), /Checking your workspace/);
  await ui.focus(); // Does not start a duplicate request.
  await act(async () => t.mock.timers.tick(SESSION_TIMEOUT_MS));
  assert.equal(signal.aborted, true);
  assert.equal(first(ui).props.checking, false);
  assert.equal(first(ui).props.issue, 'unavailable');
  await act(async () => first(ui).props.onRetry());
  assert.equal(signal.aborted, false);
  await act(async () => ui.renderer.unmount());
  assert.equal(signal.aborted, true);
});

test('late hosted responses cannot replace an opted-in demo or a newer request', async t => {
  const requests = [];
  const ui = await mount(t, gate({ getSession(signal) { const value = deferred(); requests.push({ ...value, signal }); return value.promise; } }));
  // The demo escape hatch is available in the loading state during the first check.
  const demoButton = ui.renderer.root.findAllByType('button').find(b => b.children?.includes('Explore sample data'));
  assert.ok(demoButton, 'loading state offers the sample-data escape hatch');
  await act(async () => demoButton.props.onClick());
  assert.equal(requests[0].signal.aborted, true);
  await act(async () => ui.renderer.root.findByType('button').props.onClick());
  assert.equal(requests.length, 2);
  await act(async () => requests[0].resolve(registered));
  assert.equal(ui.renderer.root.findAllByType(Probe).length, 0);
  await act(async () => requests[1].reject(new ApiError('Missing', 503, 'SECURITY_NOT_CONFIGURED')));
  assert.equal(first(ui).props.issue, 'not-configured');
});

test('static offline build never resolves a session and has no startup screen', async t => {
  const ui = await mount(t, gate({ getSession() { assert.fail('offline auth request'); } }, true));
  assert.equal(ui.renderer.root.findByType('output').props['data-access'].mode, 'demo');
  assert.equal(ui.renderer.root.findAllByType(FirstRun).length, 0);
  await ui.focus();
});

test('fixture application never supplies API clients, even when API/admin modes are forced', async t => {
  const api = createApiClient('/api', () => { assert.fail('demo issued an API request'); });
  const fixtures = ['other', 'renderable-sales'].map(id => ({ id, name: id, description: '', provenance: '', notice: '', sheets: [] }));
  const ui = await mount(t, createElement(AccessProvider, { access: demoAccess }, createElement(Application, { api, fixtures })));
  assert.equal(ui.renderer.root.findByType(Dashboard).props.fixture.id, 'renderable-sales');
  const choose = mode => act(async () => ui.renderer.root.findByType(AppNavigation).props.navigate({ page: mode }));
  await choose('security');
  assert.equal(ui.renderer.root.findByProps({ 'aria-disabled': 'true' }).props.children, 'API definition preview · Needs hosted API');
  // data-sources renders the Data landing page's Data sources tab (issue #70); it must not get an API client either.
  for (const [mode, Component] of [['author', Author], ['data-prep', DataPrep], ['data-sources', DataLanding]]) {
    await choose(mode);
    assert.equal(ui.renderer.root.findByType(Component).props.client, undefined);
  }
  for (const mode of ['api', 'ai-settings', 'users']) {
    await choose(mode);
    assert.match(JSON.stringify(ui.renderer.toJSON()), mode === 'api' ? /Needs hosted API/ : /SECURITY_ADMIN_REQUIRED/);
  }
});

test('configured author retains its API client and only opens samples by explicit navigation', async t => {
  const api = createApiClient('/api', async url => Response.json(String(url).endsWith('/api/v1/dashboards') ? { items: [], nextCursor: null } : { lastGood: null, state: 'never', error: null, datasetId: 'sales' }));
  const fixtures = ['other', 'renderable-sales'].map(id => ({ id, name: id, description: '', provenance: '', notice: '', sheets: [] }));
  const ui = await mount(t, createElement(AccessProvider, { access: { mode: 'hosted', session: registered } }, createElement(Application, { api, fixtures })));
  assert.equal(ui.renderer.root.findAllByType(Dashboard).length, 0);
  assert.match(JSON.stringify(ui.renderer.toJSON()), /No published dashboards are available to you yet/);
  await act(() => ui.renderer.root.findByType(AppNavigation).props.navigate({ page: 'security' }));
  assert.equal(ui.renderer.root.findAllByType('a').some(a => a.props.href === '#/admin/developer/api'), true);
  await act(async () => ui.renderer.root.findByType(AppNavigation).props.navigate({ page: 'fixtures' }));
  assert.equal(ui.renderer.root.findByType(Dashboard).props.fixture.id, 'other');
  await act(async () => ui.renderer.root.findByType(AppNavigation).props.navigate({ page: 'author' }));
  assert.equal(ui.renderer.root.findByType(Author).props.client, api);
});

test('explicit local capability opens file workspace without inventing a session or AI identity', async t => {
  let available = true;
  const ui = await mount(t, gate({ getSession: missing, async getLocalData() { return available; } }));
  assert.deepEqual(ui.renderer.root.findByType('output').props['data-access'], { mode: 'local' });
  available = false;
  await ui.focus();
  assert.equal(first(ui).props.issue, 'not-configured');
  assert.equal(ui.renderer.root.findAllByType(Probe).length, 0);
});
test('rejected hosted sessions never probe or fall back to local data', async t => {
  const ui = await mount(t, gate({ getSession() { throw new ApiError('Rejected', 401, 'AUTHENTICATION_FAILED'); }, getLocalData() { assert.fail('No local fallback for rejected auth'); } }));
  assert.equal(signin(ui).props.onSignIn instanceof Function, true);
});
test('local capability transport validates explicit mode and respects abort', async () => {
  const signal = new AbortController().signal;
  for (const [body, status, expected] of [[{ mode: 'local', maxUploadBytes: 8388608, uploadTtlSeconds: 86400 }, 200, true], [{ mode: 'hosted' }, 200, false], [{ mode: 'local' }, 200, false], [{}, 503, false]]) {
    const client = createApiClient('/', async (url, options) => {
      assert.equal(url, '/api/local-data'); assert.equal(options.signal, signal);
      return Response.json(body, { status });
    });
    assert.equal(await client.getLocalData(signal), expected);
  }
});

const hint = 'other=1; opensight-session-hint=1; theme=light';
const button = (ui, text) => ui.renderer.root.findAllByType('button').find(node => node.children.includes(text));
const screen = ui => JSON.stringify(ui.renderer.toJSON());
const signedIn = () => ({ session: registered, expiresAt: Date.now() + 900000 });

for (const cookie of ['', 'other=opensight-session-hint=1; opensight-session-hint=10', 'old-opensight-session-hint=1']) {
  test(`anonymous on-demand mount, focus, idle and sample navigation make zero API requests (${cookie || 'no cookie'})`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const calls = [];
    const client = createApiClient('/', async url => { calls.push(url); return new Response(null, { status: 401 }); }, { onDemand: true });
    const ui = await mount(t, createElement(StrictMode, null, gate(client)), cookie);
    assert.ok(signin(ui)); assert.equal(button(ui, 'Connect'), undefined);
    await ui.focus(); await act(async () => t.mock.timers.tick(180000));
    await act(async () => button(ui, 'Explore sample data').props.onClick());
    assert.equal(ui.renderer.root.findByType('output').props['data-access'].mode, 'demo');
    await act(async () => button(ui, 'Return to setup').props.onClick());
    assert.ok(signin(ui)); assert.deepEqual(calls, []);
  });
}

test('sign-in and workspace selection each wake before their single-use exchange', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const calls = [], wake = deferred(), selectionWake = deferred(), session = deferred();
  const challenge = { selectionRequired: true, email: 'member@example.test', selectionToken: 'x'.repeat(43),
    selectionExpiresAt: Date.now() + 300000, workspaces: ['one', 'two'].map(tenantId => ({ tenantId, name: tenantId, slug: null })) };
  const client = createApiClient('/', async url => {
    calls.push(url);
    if (url.endsWith('/startup')) { await (calls.length === 1 ? wake : selectionWake).promise; return Response.json({ state: 'ready' }); }
    if (url.endsWith('/login')) return Response.json(challenge);
    if (url.endsWith('/select')) return Response.json({ tenantId: 'one', token: 'synthetic', expiresAt: Date.now() + 900000 });
    await session.promise; return Response.json({ ...registered, tenantId: 'one' });
  }, { onDemand: true });
  const ui = await mount(t, gate(client));
  const submit = () => ui.renderer.root.findByType('form').props.onSubmit({ preventDefault() {} });
  await act(async () => submit());
  assert.deepEqual(calls, []);
  await act(async () => ui.renderer.root.findByProps({ id: 'signin-code' }).props.onChange({ target: { value: '123456' } }));
  let pending;
  await act(async () => { pending = submit(); });
  assert.match(screen(ui), /Waking your workspace/);
  assert.deepEqual(calls, ['/api/api/startup']);
  // A cold wake can take longer than the separate 10s credential deadline.
  await act(async () => t.mock.timers.tick(SESSION_TIMEOUT_MS + 1));
  await act(async () => { wake.resolve(); await pending; });
  assert.match(screen(ui), /Choose your workspace/);
  await act(async () => ui.renderer.root.findByProps({ 'aria-label': 'Workspaces' }).findAllByType('button')[0].props.onClick());
  assert.deepEqual(calls, ['/api/api/startup', '/api/auth/login', '/api/api/startup']);
  await act(async () => selectionWake.resolve());
  assert.match(screen(ui), /Connecting to your workspace/);
  assert.equal(ui.renderer.root.findAllByProps({ className: 'app-shell workspace-loading' }).length, 1);
  assert.equal(ui.renderer.root.findAllByType(Probe).length, 0);
  await act(async () => session.resolve());
  assert.equal(ui.renderer.root.findByType('output').props['data-access'].session.tenantId, 'one');
  assert.match(screen(ui), /Workspace session ready/);
  await ui.focus(); await act(async () => t.mock.timers.tick(180000));
  assert.deepEqual(calls, ['/api/api/startup', '/api/auth/login', '/api/api/startup', '/api/auth/login/select', '/api/session']);
});

test('sign-in wake failure shows the named error and retries only on submit', async t => {
  let attempts = 0, logins = 0;
  const ui = await mount(t, gate({ onDemand: true, async connect() { if (++attempts === 1) throw new StartupError('WORKSPACE_START_RATE_LIMITED'); },
    async login() { logins++; return signedIn(); }, getSession() { assert.fail('redundant session check'); } }));
  const submit = () => act(async () => ui.renderer.root.findByType('form').props.onSubmit({ preventDefault() {} }));
  await submit();
  await act(async () => ui.renderer.root.findByProps({ id: 'signin-code' }).props.onChange({ target: { value: '123456' } }));
  await submit();
  assert.match(screen(ui), /WORKSPACE_START_RATE_LIMITED/);
  assert.equal(button(ui, 'Retry sign-in').props.disabled, false);
  assert.equal(logins, 0);
  await submit();
  assert.equal(logins, 1); assert.equal(attempts, 2); assert.equal(ui.renderer.root.findAllByType(Probe).length, 1);
});

for (const action of ['Cancel', 'Explore sample data', 'unmount']) {
  test(`${action} during sign-in wake prevents any late credential exchange`, async t => {
    let signal, logins = 0; const wake = deferred();
    const ui = await mount(t, gate({ onDemand: true, connect(s) { signal = s; return wake.promise; },
      login() { logins++; return signedIn(); }, getSession() { assert.fail('anonymous session check'); } }));
    let failed;
    await act(async () => { failed = assert.rejects(signin(ui).props.onSignIn({}, false), { errorCode: 'WORKSPACE_CONNECT_CANCELLED' }); });
    await act(async () => action === 'unmount' ? ui.renderer.unmount() : button(ui, action).props.onClick());
    assert.equal(signal.aborted, true);
    await act(async () => { wake.resolve(); await failed; }); assert.equal(logins, 0);
    if (action === 'Explore sample data') assert.equal(ui.renderer.root.findByType('output').props['data-access'].mode, 'demo');
  });
}

test('foreground outage hides the app until explicit reconnect and revocation returns to sign-in', async t => {
  const calls = []; let notify;
  const ui = await mount(t, gate({ onDemand: true, connect: async () => { calls.push('wake'); }, restoreSession: async () => signedIn(),
    getSession: async () => { calls.push('session'); return registered; }, subscribeAvailability(fn) { notify = fn; return () => {}; } }), hint);
  await act(async () => notify({ kind: 'connection-required', errorCode: 'WORKSPACE_STARTING' }));
  assert.equal(ui.renderer.root.findAllByType(Probe).length, 0);
  await ui.focus(); assert.deepEqual(calls, ['wake']);
  await act(async () => button(ui, 'Retry connection').props.onClick());
  assert.deepEqual(calls, ['wake', 'wake', 'session']); assert.equal(ui.renderer.root.findAllByType(Probe).length, 1);
  await act(async () => notify({ kind: 'authentication-required', errorCode: 'AUTHORIZATION_REVISED' }));
  assert.ok(signin(ui)); assert.match(screen(ui), /AUTHORIZATION_REVISED/);
});

for (const onDemand of [false, true]) test(`Issue #282: ${onDemand ? 'on-demand wake then' : 'direct'} restore completes before any access gate`, async t => {
  const wake = deferred(), restore = deferred(), calls = [];
  const session = { ...registered, tenantId: 'workspace' };
  const client = { onDemand, connect: async () => { calls.push('wake'); await wake.promise; },
    restoreSession: async () => { calls.push('restore'); return restore.promise; },
    getSession: async () => { calls.push('session'); return session; } };
  const ui = await mount(t, createElement(StrictMode, null, gate(client)), onDemand ? hint : undefined);
  const noGate = () => {
    assert.equal(ui.renderer.root.findAllByType(SignIn).length, 0);
    assert.equal(ui.renderer.root.findAllByType(FirstRun).length, 0);
    assert.doesNotMatch(JSON.stringify(ui.renderer.toJSON()), /Connect to OpenSight/);
    assert.equal(ui.renderer.root.findAllByType(Probe).length, 0);
  };
  noGate(); assert.deepEqual(calls, onDemand ? ['wake'] : ['restore']);
  if (onDemand) assert.match(screen(ui), /Waking your workspace/);
  await act(async () => wake.resolve()); noGate();
  if (onDemand) assert.match(screen(ui), /Restoring your sign-in/);
  await act(async () => restore.resolve({ session, expiresAt: Date.now() + 900000 }));
  assert.equal(ui.renderer.root.findByType('output').props['data-access'].session.tenantId, 'workspace');
  assert.deepEqual(calls, onDemand ? ['wake', 'restore'] : ['restore']);
});

test('returning user can retry a failed wake, and an invalid restore falls back to sign-in once', async t => {
  const calls = [];
  const ui = await mount(t, gate({ onDemand: true, async connect() {
    calls.push('wake'); if (calls.length === 1) throw new TypeError('private transport details');
  }, async restoreSession() { calls.push('restore'); throw new ApiError('Invalid', 401, 'AUTHENTICATION_FAILED'); },
    getSession() { assert.fail('no speculative session check'); } }), hint);
  assert.match(screen(ui), /could not be reached/); assert.doesNotMatch(screen(ui), /private transport details/);
  assert.deepEqual(calls, ['wake']);
  await act(async () => button(ui, 'Retry connection').props.onClick());
  assert.ok(signin(ui)); await ui.focus(); assert.deepEqual(calls, ['wake', 'wake', 'restore']);
});

test('Issue #282: direct restore failure retains existing sign-in and local-setup probes', async t => {
  const calls=[];
  const ui = await mount(t, gate({ restoreSession:async()=>{calls.push('restore');throw new ApiError('Missing',401);},
    getSession:async()=>{calls.push('session');throw new ApiError('Missing',401);} }));
  assert.deepEqual(calls,['restore','session']); assert.equal(ui.renderer.root.findAllByType(SignIn).length,1);
});

test('Issue #282: unmount or sample-data navigation cancels restore and ignores late success', async t => {
  const pending=deferred(); let signal, clears=0;
  const ui=await mount(t,gate({restoreSession:async s=>{signal=s;return pending.promise;},clearSession(){clears++;},getSession(){assert.fail('no fallback after unmount');}}));
  await act(async()=>ui.renderer.root.findByType('button').props.onClick());
  assert.equal(signal.aborted,true); assert.equal(ui.renderer.root.findByType('output').props['data-access'].mode,'demo');
  await act(async()=>pending.resolve({session:registered,expiresAt:Date.now()+900000}));
  assert.equal(ui.renderer.root.findByType('output').props['data-access'].mode,'demo'); assert.ok(clears>0);
});

test('Issue #282: restore timeout returns to sign-in without allowing late success', async t => {
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  let signal;
  const ui=await mount(t,gate({onDemand:true,connect:async()=>{},restoreSession:s=>{signal=s;return new Promise((_,reject)=>s.addEventListener('abort',()=>reject(new Error('aborted'))));},getSession(){assert.fail('no automatic replay');}}),hint);
  await act(async()=>t.mock.timers.tick(SESSION_TIMEOUT_MS));
  assert.equal(signal.aborted,true); assert.ok(signin(ui)); assert.ok(ui.renderer.root.findByProps({ role: 'alert' }));
});


test('Issue #282: React StrictMode starts only one rotating restore request', async t => {
  let restores=0;
  const ui=await mount(t,createElement(StrictMode,null,gate({restoreSession:async()=>{restores++;return {session:registered,expiresAt:Date.now()+900000};},clearSession(){},getSession(){assert.fail('restore supplies session');}})));
  assert.equal(restores,1); assert.equal(ui.renderer.root.findAllByType(Probe).length,1);
});

test('#514 Account links only with the live bearer, keeps the session on a bad proof and refreshes private history', async t => {
  const calls = [], history = [{ mergeId: 'prior', createdAt: 1600000000000, actor: 'private-actor', reason: 'private-reason' }];
  const client = createApiClient('/', async (url, options) => {
    if (url.endsWith('/startup')) return Response.json({ state: 'ready' });
    if (url.endsWith('/restore')) return Response.json({ tenantId: 'one', token: 'synthetic', expiresAt: Date.now() + 900000 });
    if (url.endsWith('/session')) return Response.json({ ...registered, tenantId: 'one' });
    calls.push({ url, options });
    if (url === '/api/auth/merges') return Response.json({ merges: history });
    if (url !== '/api/auth/link') throw Error('Unexpected request');
    if (history.length === 1 && calls.length === 2) {
      return Response.json({ Message: 'private credential detail', errorCode: 'AUTHENTICATION_FAILED' }, { status: 401 });
    }
    history.unshift({ mergeId: 'new', createdAt: Date.now(), actor: 'private-actor', reason: null });
    return Response.json({ merged: true, mergeId: 'new' });
  }, { onDemand: true });
  const ui = await mount(t, createElement(SessionGate, { client, offline: false },
    createElement(AppNavigation, { route: { page: 'home' }, navigate() {} })), hint);
  assert.deepEqual(calls, []);
  const open = () => act(async () => button(ui, 'Link another sign-in').props.onClick({ currentTarget: { closest: () => null } }));
  await open();
  assert.equal(calls[0].url, '/api/auth/merges');
  assert.equal(calls[0].options.method, 'GET');
  assert.match(screen(ui), /You linked another sign-in/);
  assert.doesNotMatch(screen(ui), /private-actor|private-reason/);
  const form = () => ui.renderer.root.findByType('form');
  const fields = () => form().findAllByType('input');
  const input = { email: 'other@example.test', password: 'synthetic test input', code: '123456' };
  const fill = () => act(async () => fields().forEach((field, i) => field.props.onChange({ target: { value: Object.values(input)[i] } })));
  const submit = () => act(async () => { form().props.onSubmit({ preventDefault() {} }); });
  await fill(); await submit();
  assert.match(screen(ui), /couldn’t link/);
  assert.doesNotMatch(screen(ui), /private credential|AUTHENTICATION_FAILED|synthetic test input|123456/);
  assert.equal(fields()[0].props.value, input.email);
  await fill(); await submit();
  assert.match(screen(ui), /Sign-ins linked/);
  assert.equal(ui.renderer.root.findByProps({ 'aria-label': 'Past links' }).findAllByType('li').length, 2);
  assert.deepEqual(calls.map(c => c.url), ['/api/auth/merges', '/api/auth/link', '/api/auth/link', '/api/auth/merges']);
  for (const { url, options } of calls) {
    assert.equal(options.headers.Authorization, 'Bearer synthetic');
    assert.equal(options.credentials, 'omit'); assert.equal(options.redirect, 'error');
    if (url.endsWith('/link')) {
      assert.equal(options.method, 'POST'); assert.deepEqual(JSON.parse(options.body), input);
    }
  }
  await act(async () => button(ui, 'Close').props.onClick());
  assert.doesNotMatch(screen(ui), /You linked|Sign-ins linked/);
  await open();
  assert.equal(fields().every(field => field.props.value === ''), true);
});

test('#514 no account-link control or history request in the offline sample', async t => {
  const client = createApiClient('/', () => assert.fail('unexpected request'));
  const ui = await mount(t, createElement(SessionGate, { client, offline: true },
    createElement(AppNavigation, { route: { page: 'home' }, navigate() {} })));
  assert.equal(button(ui, 'Link another sign-in'), undefined);
  await assert.rejects(client.listOwnMerges(), { status: 401 });
});
