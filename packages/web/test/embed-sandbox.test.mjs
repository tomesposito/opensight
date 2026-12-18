import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isHostAction } from '@opensight/embedding-sdk/events';
import {
  appendLog, buildIssuanceRequest, buildNavigate, buildRefresh, buildSetFilter,
  defaultEmbedOrigin, formatLogEntry, sanitize, validateSandboxConfig,
} from '../build/test/embed-sandbox.js';

const registered = {
  mode: 'registered', apiBase: 'http://127.0.0.1:5173', embedOrigin: 'http://127.0.0.1:3000',
  dashboardId: 'orders', userArn: 'urn:opensight:demo:user/reader',
};
const anonymous = {
  mode: 'anonymous', apiBase: 'https://api.example/dev/', dashboardId: 'orders', namespace: 'guests',
  authorizedResourceArns: ['urn:opensight:demo:dashboard/orders', 'urn:opensight:demo:dashboard/returns'],
};

test('#491 API bases and trusted frame origins are validated before issuance', () => {
  assert.equal(defaultEmbedOrigin(anonymous.apiBase), 'https://api.example');
  assert.equal(validateSandboxConfig(anonymous).embedOrigin, 'https://api.example');
  assert.deepEqual(validateSandboxConfig(registered), registered);
  for (const apiBase of ['', '/relative', 'file:///tmp', 'https://user@api.example', 'https://user:pass@api.example',
    'https://api.example?debug', 'https://api.example#fragment']) {
    assert.equal(defaultEmbedOrigin(apiBase), '');
    assert.match(buildIssuanceRequest({ ...registered, apiBase }, 'sample'), /^INVALID_API_BASE/);
  }
  for (const embedOrigin of ['invalid', 'http://external.example', 'https://*.example', 'https://embed.example/',
    'https://embed.example/path', 'https://user@embed.example', 'https://embed.example?test', 'https://embed.example#x']) {
    assert.match(validateSandboxConfig({ ...registered, embedOrigin }), /^INVALID_EMBED_ORIGIN/);
  }
});

test('#491 named configuration errors cover both modes and the H6 lifetime bounds', () => {
  for (const [change, error] of [
    [{ mode: 'other' }, /^INVALID_MODE/], [{ dashboardId: '' }, /^INVALID_DASHBOARD_ID/],
    [{ userArn: '' }, /^INVALID_USER_ARN/], [{ userArn: anonymous.authorizedResourceArns[0] }, /^INVALID_USER_ARN/],
    [{ appearancePreset: 'p'.repeat(41) }, /^INVALID_APPEARANCE_PRESET/],
  ]) assert.match(validateSandboxConfig({ ...registered, ...change }), error);
  assert.match(validateSandboxConfig({ ...anonymous, namespace: '' }), /^INVALID_NAMESPACE/);
  for (const authorizedResourceArns of [undefined, [], [registered.userArn], anonymous.authorizedResourceArns.slice(1)]) {
    assert.match(validateSandboxConfig({ ...anonymous, authorizedResourceArns }), /^INVALID_RESOURCE_ARNS/);
  }
  for (const sessionLifetimeInMinutes of [14, 15.5, 601, NaN]) {
    assert.match(validateSandboxConfig({ ...registered, sessionLifetimeInMinutes }), /^INVALID_LIFETIME/);
  }
  for (const bad of ['', 'Bearer sample', 'sample\r\nother']) assert.match(buildIssuanceRequest(registered, bad), /^INVALID_TOKEN/);
});

test('#491 registered and anonymous requests send only the selected SDK fields and use header authentication', () => {
  const token = 'synthetic-only', ExperienceConfiguration = { Dashboard: { InitialDashboardId: 'orders' } };
  for (const [config, expectedUrl, body] of [
    [{ ...registered, sessionLifetimeInMinutes: 15, appearancePreset: 'Partner' },
      'http://127.0.0.1:5173/api/embedding/GenerateEmbedUrlForRegisteredUser',
      { UserArn: registered.userArn, ExperienceConfiguration, SessionLifetimeInMinutes: 15, AppearancePreset: 'Partner' }],
    [anonymous, 'https://api.example/dev/api/embedding/GenerateEmbedUrlForAnonymousUser',
      { Namespace: anonymous.namespace, AuthorizedResourceArns: anonymous.authorizedResourceArns, ExperienceConfiguration }],
  ]) {
    const { url, init } = buildIssuanceRequest(config, token);
    assert.equal(url, expectedUrl);
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    assert.equal(init.headers['Content-Type'], 'application/json');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.ok(!init.body.includes(token));
    assert.deepEqual(JSON.parse(init.body), body);
  }
});

test('#491 log drops oldest entries and formats UTC timestamps and both directions', () => {
  let log = [];
  for (let at = 0; at < 201; at++) log = appendLog(log, { at, direction: 'in', name: 'ready', detail: '' });
  assert.equal(log.length, 200);
  assert.equal(log[0].at, 1);
  assert.equal(formatLogEntry(log.at(-1)), '00:00:00.200  ← in  ready');
  const next = appendLog(log, { at: 201, direction: 'out', name: 'issuance', detail: 'registered' });
  assert.equal(next.at(-1).direction, 'out');
  assert.equal(formatLogEntry(next.at(-1)), '00:00:00.201  → out  issuance  registered');
  assert.match(formatLogEntry({ ...log[0], direction: 'local', name: 'mount' }), /· local  mount/);
});

test('#491 remove URLs, standalone bootstraps and bearer credentials before storage and formatting', () => {
  const detail = 'HTTP 200 https://embed.example/embed/sessions/id#bootstrap=one.two #bootstrap=three Authorization: bEaReR four.five';
  const entry = { at: 0, direction: 'in', name: 'Bearer six', detail };
  for (const result of [sanitize(detail), JSON.stringify(appendLog([], entry)), formatLogEntry(entry)]) {
    assert.match(result, /HTTP 200/);
    assert.doesNotMatch(result, /embed\.example|bootstrap|one\.two|three|Bearer|four\.five|six/i);
  }
});

test('#491 host actions use the SDK grammar and parse only complete numeric filter values', () => {
  const filter = buildSetFilter('region-filter', ' east, , 42, -2.5, .75, +1e2, 12abc, ');
  assert.deepEqual(filter, { type: 'setFilter', filterId: 'region-filter', values: ['east', 42, -2.5, .75, 100, '12abc'] });
  const navigate = buildNavigate('/dashboards/orders');
  assert.deepEqual(navigate, { type: 'navigate', path: '/dashboards/orders' });
  assert.deepEqual(buildRefresh(), { type: 'refresh' });
  for (const action of [filter, navigate, buildRefresh()]) assert.ok(isHostAction(action));
  for (const id of ['', '  ', 'a\nb', 'x'.repeat(513)]) assert.match(buildSetFilter(id, 'east'), /^INVALID_FILTER/);
  assert.match(buildSetFilter('id', ' , , '), /^EMPTY_FILTER_VALUES/);
  for (const values of ['1,1.0', '1e999', 'a\0b']) assert.match(buildSetFilter('id', values), /^INVALID_FILTER/);
  for (const path of ['', 'https://external.example', '//external.example', '/dashboards/../data', '/other']) {
    assert.match(buildNavigate(path), /^INVALID_PATH/);
  }
});

test('#491 the sandbox stays out of both the shipped embed entries and the demo', async () => {
  for (const script of ['build-embed.mjs', 'build-demo.mjs']) {
    const source = await readFile(new URL('../scripts/' + script, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /embed-sandbox/i, script);
  }
});

test('#491 dev issuance rejects foreign and missing origins and leaves other API routes alone', async () => {
  const { default: config } = await import('../vite.config.ts');
  const plugin = config.plugins.find(p => p.name === 'embed-sandbox-issuance');
  let handle;
  plugin.configureServer({ middlewares: { use: handler => { handle = handler; } } });
  const headers = {
    host: '127.0.0.1:5173', origin: registered.apiBase, 'content-type': 'application/json', authorization: 'Bearer synthetic',
  };
  const req = {
    url: '/api/embedding/GenerateEmbedUrlForRegisteredUser', method: 'POST', headers,
    socket: { remoteAddress: '127.0.0.1', localPort: 5173 },
  };
  function result(request) {
    let status;
    handle(request, { writeHead(code) { status = code; return this; }, end() {} }, () => { status = 'next'; });
    return status;
  }
  for (const change of [{ origin: undefined }, { origin: 'http://127.0.0.1:3000' }, { authorization: undefined },
    { host: 'other.example', origin: 'http://other.example' }, { 'content-type': 'text/plain' }]) {
    assert.equal(result({ ...req, headers: { ...headers, ...change } }), 403);
  }
  assert.equal(result({ ...req, socket: { ...req.socket, remoteAddress: '192.0.2.1' } }), 403);
  assert.equal(result({ ...req, method: 'GET' }), 403);
  assert.equal(result({ ...req, url: '/api/embedding/config' }), 'next');
  assert.equal(result({ ...req, url: '/api/embedding/sessions' }), 'next');
});
