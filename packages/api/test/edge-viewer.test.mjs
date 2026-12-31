import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { edgeSource } from '../../../ops/serverless/build-edge.mjs';
import { validateViewerRequest } from '../dist/runtime-ingress.js';
import { serverlessV1Methods } from '../dist/v1-route-contract.js';
const origin = 'https://opensight.example', host = 'opensight.example';
const source = await readFile(new URL('../../../ops/serverless/edge-viewer.js', import.meta.url), 'utf8');
const context = vm.createContext({ Buffer: { byteLength: Buffer.byteLength } });
// Only CloudFront runtime 2.0's documented Buffer.byteLength is exposed.
// No other Node APIs, URL or modern Object.hasOwn/Set are available.
vm.runInContext('Object.hasOwn = undefined; Set = undefined;', context);
vm.runInContext(source.replaceAll('__OPENSIGHT_ORIGIN__', JSON.stringify(origin)).replaceAll('__OPENSIGHT_HOST__', JSON.stringify(host)), context);
const frame = () => ({ viewer: { ip: '2001:db8::7' }, request: { method: 'GET', uri: '/api/api/session', querystring: {}, headers: { host: { value: host } } } });
test('Issue #176: generated edge admits marketing capture and preflight without opening neighboring routes', () => {
  for (const method of ['POST', 'OPTIONS']) {
    const e = frame(); e.request.method = method; e.request.uri = '/api/access-requests';
    e.request.headers.origin = { value: 'https://getopensight.org' };
    assert.equal(context.handler(e).uri, '/api/access-requests');
  }
  for (const uri of ['/api/access-requests/', '/api/api/namespaces/one/access-requests', '/api/api/session', '/api/api/host/access-requests']) {
    const e = frame(); e.request.uri = uri; e.request.headers.origin = { value: 'https://getopensight.org' };
    assert.equal(context.handler(e).statusCode, 403);
  }
});
test('#581 notebook probes never admit changes, queries or unrelated routes', () => {
  for (const base of ['/api/api/notebooks', '/api/api/namespaces/one/notebooks']) {
    for (const [path, method, querystring = {}] of [
      ['', 'POST'], ['/example', 'PUT'], ['/example', 'DELETE'], ['/example/run', 'POST'],
      ['/example/runs', 'POST'], ['/example/runs/extra', 'GET'], ['/example/edit', 'GET'],
      ['-other', 'GET'], ['', 'GET', { limit: { value: '1' } }],
    ]) {
      const e = frame();
      Object.assign(e.request, { method, uri: base + path, querystring });
      assert.throws(() => validateViewerRequest({ ...e.request, protocol: 'https' }, origin));
      assert.equal(context.handler(e).statusCode, 403);
    }
  }
});

test('#573 reject off-contract query admin requests in the viewer and shared boundary', () => {
  for (const base of ['/api/api/', '/api/api/namespaces/one/']) {
    for (const [path, method, querystring] of [
      ['admin/query-watch', 'PUT', {}], ['query-timeout/config', 'POST', {}],
      ['admin/query-watch/extra', 'GET', {}], ['query-timeout', 'GET', {}],
      ['session', 'GET', { limit: { value: '1' } }], ['query-timeout/config', 'GET', { limit: { value: '1' } }],
      ['admin/query-watch', 'GET', { limit: { value: '1', multiValue: [{ value: '1' }, { value: '2' }] } }],
      ['admin/query-watch', 'GET', { windowHours: { value: '169' } }],
      ['admin/query-watch', 'GET', { limit: { value: '101' } }],
      ['admin/query-watch', 'GET', { other: { value: '1' } }],
      ['admin/query-watch', 'GET', { limit: { value: '01' } }],
    ]) {
      const e = frame();
      Object.assign(e.request, { method, uri: base + path, querystring });
      assert.throws(() => validateViewerRequest({ ...e.request, protocol: 'https' }, origin));
      assert.equal(context.handler(e).statusCode, 403);
    }
  }
});

test('SR4a generated edge boundary is current, within CloudFront size limit and injects only the platform viewer peer', async () => {
  assert.equal(source, await edgeSource()); assert.ok(Buffer.byteLength(source) < 10000);
  const event = frame(), output = context.handler(event); assert.equal(output.uri, event.request.uri); assert.equal(output.headers['x-opensight-ingress-peer'].value, event.viewer.ip);
  assert.equal(output.headers['x-opensight-ingress-secret'], undefined);
  const live = frame();
  Object.defineProperty(live.request, 'unrelatedNativeField', { enumerable: true, get() { throw Error('Unrelated event fields must not be copied'); } });
  assert.equal(context.handler(live).headers['x-opensight-ingress-peer'].value, live.viewer.ip);
});
test('D-86 folded edge grammar matches shared routes without per-request regex construction', () => {
  assert.ok(!source.includes('new RegExp'));
  assert.doesNotMatch(source, /\.split\(\s*\//, 'CloudFront route splits must use literal separators');
  for (const id of ['a', 'a-b_c', 'x'.repeat(128), 'x'.repeat(129), 'x'.repeat(512), 'x'.repeat(513), '', '%2f', '.', 'a/b']) {
    for (const suffix of ['', '/lineage', '/refresh-status', '/query', '/refresh', '/publish', '/calculated-fields', '/filter-groups', '/filter-groups/f', '/sheets/s/layouts', '/sheets/s/visuals', '/sheets/s/visuals/v', '/shares/user/u', '/versions', '/versions/1', '/versions/0', '/versions/1/visuals/v/query', '/versions/1/input-grants/user/u', '/versions/7/input-grants/group/g', '/versions/0/input-grants/user/u', '/versions/1/input-grants/role/r', '/exports', '/export', '/metrics', '/verified-answers', '/verified-answers/id', '/verified-answers/id/runs', '/benchmarks', '/benchmark-runs', '/benchmarks/runs', '/benchmarks/s/runs', '/benchmarks/s/other', '/question', '/unknown']) {
      for (const kind of ['analyses', 'dashboards', 'datasets', 'metrics', 'prep-templates', 'metric-subscriptions', 'metric-unsubscribe', 'bundle-imports', 'workspace', 'ai']) {
        const path = `/api/v1/${kind}/${id}${suffix}`;
        assert.equal(JSON.stringify(context.serverlessV1Methods(path)), JSON.stringify(serverlessV1Methods(path)), path);
      }
    }
  }
  for (const path of ['/api/v1/workspace/action-history', '/api/v1/ai/ask', '/api/v1/analyses', '/api/v1/dashboards', '/api/v1/metrics', '/api/v1/metric-datasets', '/api/uploads/reservations/a/complete', '/api/session'])
    assert.equal(JSON.stringify(context.serverlessV1Methods(path)), JSON.stringify(serverlessV1Methods(path)), path);
});
test('#347 authenticated browser routes skip unrelated route families without weakening header validation', () => {
  const isolated = vm.createContext({ Buffer: { byteLength: Buffer.byteLength } });
  vm.runInContext(source.replaceAll('__OPENSIGHT_ORIGIN__', JSON.stringify(origin)).replaceAll('__OPENSIGHT_HOST__', JSON.stringify(host)), isolated);
  vm.runInContext('var regexCalls = 0; var originalTest = RegExp.prototype.test; RegExp.prototype.test = function(value) { regexCalls++; return originalTest.call(this, value); };', isolated);
  const path = '/api/v1/dashboards/' + 'd'.repeat(512) + '/versions/1/visuals/' + 'v'.repeat(512) + '/query';
  assert.equal(JSON.stringify(isolated.serverlessV1Methods(path)), JSON.stringify(serverlessV1Methods(path)));
  assert.ok(isolated.regexCalls <= 6, `Unrelated route regexes ran: ${isolated.regexCalls}`);
  const e = frame(); e.request.uri = '/api' + path; e.request.method = 'POST';
  for (const [name, value] of Object.entries({ authorization: 'Bearer ' + 'x'.repeat(3000), origin,
    'user-agent': 'Synthetic browser release verification', 'sec-ch-ua': '"Chromium";v="141", "Synthetic";v="1"',
    'sec-fetch-mode': 'cors', 'sec-fetch-site': 'same-origin', 'accept-language': 'en-US,en;q=0.9',
    'accept-encoding': 'gzip, deflate, br', 'content-type': 'application/json', 'content-length': '2',
    constructor: 'ordinary-header', toString: 'ordinary-header' })) e.request.headers[name] = { value };
  validateViewerRequest({ ...e.request, protocol: 'https' }, origin);
  assert.equal(isolated.handler(structuredClone(e)).uri, e.request.uri);
  for (const [name, value] of [['authorization', 'one,two'], ['x-tenant-id', 'forged'], ['x-extra', 'é'.repeat(9000)]]) {
    const rejected = structuredClone(e); rejected.request.headers[name] = { value };
    assert.throws(() => validateViewerRequest({ ...rejected.request, protocol: 'https' }, origin));
    assert.equal(isolated.handler(rejected).statusCode, 403);
  }
});
test('#471 analysis reopen handles large header sets with constant regex calls and rejects malformed late fields', () => {
  const sandbox = vm.createContext({ Buffer: { byteLength: Buffer.byteLength } });
  vm.runInContext(source.replaceAll('__OPENSIGHT_ORIGIN__', JSON.stringify(origin)).replaceAll('__OPENSIGHT_HOST__', JSON.stringify(host)), sandbox);
  vm.runInContext('var calls = 0, test = RegExp.prototype.test; RegExp.prototype.test = function(v) { calls++; return test.call(this, v); };', sandbox);
  const e = frame();
  e.request.uri = '/api/api/v1/analyses/demo/reopen';
  e.request.headers.authorization = { value: 'Bearer ' + 'x'.repeat(3000) };
  assert.equal(sandbox.handler(structuredClone(e)).uri, e.request.uri);
  const baseline = sandbox.calls;
  for (let i = 0; i < 30; i++) e.request.headers[`x-synthetic-${i}`] = { value: 'v'.repeat(36) };
  sandbox.calls = 0;
  assert.equal(sandbox.handler(structuredClone(e)).uri, e.request.uri);
  assert.equal(sandbox.calls, baseline);
  for (const [key, value] of [['', 'x'], ['bad key', 'x'], ['x-last', 'a\rb'], ['x-last', 'a\x7fb'], ['x-opensight-ingress-extra', 'x']]) {
    const bad = structuredClone(e);
    bad.request.headers[key] = { value };
    assert.throws(() => validateViewerRequest({ ...bad.request, protocol: 'https' }, origin));
    assert.equal(sandbox.handler(bad).statusCode, 403);
  }
});
test('edge rejects unsupported paths before reading a large header map', () => {
  const e = frame(); e.request.uri = '/api/api/v1/sources/a/unknown';
  Object.defineProperty(e.request.headers, 'authorization', { enumerable: true, get() { throw Error('Unsupported route scanned headers'); } });
  // Call the validator directly so a header read cannot be hidden by handler's
  // uniform denial response; the path error must win before accessing headers.
  assert.throws(() => context.validateViewerRequest({ ...e.request, protocol: 'https' }, origin), error => error.code === 'RESOURCE_NOT_FOUND');
});
test('SR4a edge executes shared path/header rejection without Node APIs and cannot accept forged provenance', () => {
  const bad = [];
  for (const name of ['x-user', 'x-role', 'x-tenant-id', 'x-opensight-ingress-peer', 'x-opensight-ingress-secret', 'x-forwarded-for', 'x-forwarded-host', 'forwarded']) {
    const e = frame(); e.request.headers[name] = { value: 'forged' }; bad.push(e);
  }
  for (const path of ['/api/api/host', '/api/api/../session', '/api/api/%73ession', '/api//api/session', '/api/api/namespaces/n/startup', '/api/api/session?token=anything', '/api/api/auth/unknown', '/index.html']) { const e = frame(); e.request.uri = path; bad.push(e); }
  for (const mutate of [e => { e.request.headers.host.value = 'distribution.example.test'; }, e => { e.request.headers.origin = { value: 'https://evil.example' }; }, e => { e.request.headers.authorization = { value: 'one,two' }; }, e => { e.request.querystring.token = { value: 'secret' }; }, e => { e.request.headers.host.multiValue = [{ value: host }, { value: host }]; }]) { const e = frame(); mutate(e); bad.push(e); }
  for (const event of bad) {
    assert.throws(() => validateViewerRequest({ ...event.request, protocol: 'https' }, origin));
    const result = context.handler(event); assert.equal(result.statusCode, 403); assert.equal(result.headers['cache-control'].value, 'no-store');
    assert.ok(!JSON.stringify(result).includes('forged'));
  }
  for (const path of ['/api/api/startup', '/api/api/uploads/reservations', '/api/api/operations/id/result/0', '/api/embed/sessions/id/status', '/embed/sessions/id']) {
    const e = frame(); e.request.uri = path; assert.equal(context.handler(e).uri, path);
  }
});
test('SR4a larger header sets preserve UTF-8 byte ceilings, duplicate rejection and late principal denial', () => {
  const base = frame();
  for (let i = 0; i < 30; i++) base.request.headers[`x-synthetic-${i}`] = { value: 'v'.repeat(36) };
  base.request.headers.constructor = { value: 'ordinary-header' };
  for (const [value, accept] of [['ascii', true], ['é'.repeat(3000), true], ['é'.repeat(9000), false], ['😀'.repeat(2000), true], ['😀'.repeat(5000), false]]) {
    const e = structuredClone(base); e.request.headers['x-text'] = { value };
    if (accept) {
      validateViewerRequest({ ...e.request, protocol: 'https' }, origin);
      assert.equal(context.handler(e).uri, e.request.uri);
    } else {
      assert.throws(() => validateViewerRequest({ ...e.request, protocol: 'https' }, origin));
      assert.equal(context.handler(e).statusCode, 403);
    }
  }
  for (const [name, value] of [['Host', host], ['x-tenant-id', 'forged']]) {
    const e = structuredClone(base); e.request.headers[name] = { value };
    assert.throws(() => validateViewerRequest({ ...e.request, protocol: 'https' }, origin));
    assert.equal(context.handler(e).statusCode, 403);
  }
});

test('SR4a edge discards nonauthoritative viewer-address metadata before deriving its own peer', () => {
  for (const field of [{ value: '198.51.100.199:54321' }, { value: 'malformed,forged' }, { value: 'ignored', multiValue: [{ value: 'forged' }, { value: 'also-forged' }] }]) {
    const e = frame(); e.request.headers['cloudfront-viewer-address'] = field;
    // The generic viewer boundary still denies this field. Only selected edge
    // packaging discards it, independent of its claimed address or provenance.
    assert.throws(() => validateViewerRequest({ ...e.request, protocol: 'https' }, origin));
    const result = context.handler(e);
    assert.equal(result.headers['x-opensight-ingress-peer'].value, e.viewer.ip);
    assert.equal(result.headers['cloudfront-viewer-address'], undefined);
  }
});


test('Issue #146: edge and packaged edge admit workspace selection with login boundary parity', async () => {
  assert.equal(await readFile(new URL('../../../ops/serverless/modules/edge/edge-viewer.js', import.meta.url), 'utf8'), source);
  for (const path of ['/api/api/auth/login', '/api/api/auth/login/select']) {
    const e = frame(); e.request.uri = path; e.request.method = 'POST'; delete e.request.headers.authorization;
    assert.equal(context.handler(e).uri, path);
  }
  for (const path of ['/api/api/auth/login/select/extra', '/api/api/namespaces/foreign/auth/login/select']) {
    const e = frame(); e.request.uri = path; e.request.method = 'POST';
    assert.equal(context.handler(e).statusCode, 403);
  }
});

test('issue 162 edge admits subscription and one-click unsubscribe routes without opening token neighbors', () => {
  for (const path of ['/api/v1/metrics/revenue/subscriptions', '/api/v1/metric-subscriptions/sub/preview', `/api/v1/metric-unsubscribe/tenant/namespace/sub/${'a'.repeat(64)}`]) {
    const event = frame(); event.request.uri = `/api${path}`;
    assert.equal(context.handler(event).uri, `/api${path}`);
  }
  for (const token of ['guess', 'a'.repeat(63), 'a'.repeat(65)]) {
    const event = frame(); event.request.uri = `/api/api/v1/metric-unsubscribe/tenant/namespace/sub/${token}`;
    assert.equal(context.handler(event).statusCode, 403);
  }
});

test('#196 generated and packaged edge admit plan/revise without opening neighboring paths', async () => {
  assert.equal(source, await readFile(new URL('../../../ops/serverless/modules/edge/edge-viewer.js', import.meta.url), 'utf8'));
  for (const scope of ['/api/api/o/', '/api/api/namespaces/one/o/']) for (const action of ['plan', 'revise']) {
    const e = frame(); e.request.method = 'POST'; e.request.uri = scope + action;
    assert.equal(context.handler(e).uri, e.request.uri);
    e.request.uri += '/unknown'; assert.equal(context.handler(e).statusCode, 403);
  }
});

test('generated and packaged edge admit only supported connector browse routes', async () => {
  for (const code of [source, await readFile(new URL('../../../ops/serverless/modules/edge/edge-viewer.js', import.meta.url), 'utf8')]) {
    const edge = vm.createContext({ Buffer: { byteLength: Buffer.byteLength } });
    vm.runInContext(code.replaceAll('__OPENSIGHT_ORIGIN__', JSON.stringify(origin)).replaceAll('__OPENSIGHT_HOST__', JSON.stringify(host)), edge);
    for (const id of ['s3', 'postgresql', 'mysql', 'mariadb', 'redshift-manual', 'athena', 'snowflake']) {
      for (const prefix of ['/api/api/connectors/', '/api/api/namespaces/one/connectors/']) {
        const e = frame(); e.request.uri = prefix + id + '/browse'; e.request.method = 'POST';
        assert.equal(edge.handler(e).uri, e.request.uri);
        const get = frame(); get.request.uri = e.request.uri; get.request.method = 'GET';
        assert.equal(edge.handler(get).statusCode, 403);
      }
    }
    for (const uri of ['/api/api/connectors/s3/read', '/api/api/connectors/s3-analytics/browse', '/api/api/connectors/s3/browse/extra']) {
      const e = frame(); e.request.uri = uri; assert.equal(edge.handler(e).statusCode, 403);
    }
  }
});

test('#286 generated and packaged edge admit bounded join diagnostics and reject neighboring paths', async () => {
  for (const code of [source, await readFile(new URL('../../../ops/serverless/modules/edge/edge-viewer.js', import.meta.url), 'utf8')]) {
    const edge = vm.createContext({ Buffer: { byteLength: Buffer.byteLength } });
    vm.runInContext(code.replaceAll('__OPENSIGHT_ORIGIN__', JSON.stringify(origin)).replaceAll('__OPENSIGHT_HOST__', JSON.stringify(host)), edge);
    for (const uri of ['/api/api/datasets/draft/prep/join-diagnostics', '/api/api/namespaces/one/datasets/draft/prep/join-diagnostics']) {
      const e = frame(); e.request.uri = uri; e.request.method = 'POST'; assert.equal(edge.handler(e).uri, uri);
      e.request.uri += '/extra'; assert.equal(edge.handler(e).statusCode, 403);
    }
  }
});


test('#329 generated and packaged edge admit AI ask and reject neighboring paths', async () => {
  const packaged = await readFile(new URL('../../../ops/serverless/modules/edge/edge-viewer.js', import.meta.url), 'utf8');
  assert.equal(packaged, source);
  assert.equal(JSON.stringify(context.serverlessV1Methods('/api/v1/ai/ask')), JSON.stringify(['POST']));
  for (const uri of ['/api/api/v1/ai/ask', '/api/api/namespaces/one/v1/ai/ask']) {
    const e = frame(); e.request.method = 'POST'; e.request.uri = uri;
    assert.equal(context.handler(e).uri, uri);
  }
  for (const uri of ['/api/api/v1/ai', '/api/api/v1/ai/ask/extra', '/api/api/v1/ai/unknown']) {
    const e = frame(); e.request.method = 'POST'; e.request.uri = uri;
    assert.equal(context.handler(e).statusCode, 403);
  }
});

test('#282 generated and packaged edge admit cookie restore without opening scoped or neighboring auth routes', async () => {
  for (const code of [source, await readFile(new URL('../../../ops/serverless/modules/edge/edge-viewer.js', import.meta.url), 'utf8')]) {
    const edge = vm.createContext({ Buffer: { byteLength: Buffer.byteLength } });
    vm.runInContext(code.replaceAll('__OPENSIGHT_ORIGIN__', JSON.stringify(origin)).replaceAll('__OPENSIGHT_HOST__', JSON.stringify(host)), edge);
    const event = frame(); event.request.uri = '/api/api/auth/restore'; event.request.method = 'POST';
    event.request.headers.cookie = { value: `opensight_refresh=${'a'.repeat(43)}` };
    validateViewerRequest({ ...event.request, protocol: 'https' }, origin);
    assert.equal(edge.handler(event).uri, '/api/api/auth/restore');
    for (const uri of ['/api/api/auth/restore/extra', '/api/api/namespaces/foreign/auth/restore']) {
      const other = frame(); other.request.uri = uri; other.request.method = 'POST'; assert.equal(edge.handler(other).statusCode, 403);
    }
  }
});

test('#334 generated and packaged edge admit only bundle import and bounded report identities', async () => {
  assert.equal(source, await readFile(new URL('../../../ops/serverless/modules/edge/edge-viewer.js', import.meta.url), 'utf8'));
  for (const path of ['/api/v1/bundle-imports', '/api/v1/bundle-imports/import-1/report', `/api/v1/bundle-imports/${'x'.repeat(128)}/report`]) {
    assert.equal(JSON.stringify(context.serverlessV1Methods(path)), JSON.stringify(serverlessV1Methods(path)));
    for (const scope of ['/api', '/api/api/namespaces/one']) {
      const e = frame(); e.request.uri = scope === '/api' ? scope + path : scope + path.slice(4);
      assert.equal(context.handler(e).uri, e.request.uri);
    }
  }
  for (const path of ['/api/v1/bundle-imports/', '/api/v1/bundle-imports/import-1', '/api/v1/bundle-imports/import-1/report/extra',
    `/api/v1/bundle-imports/${'x'.repeat(129)}/report`, '/api/v1/bundle-imports/../report', '/api/v1/bundle-imports/extract', '/api/v1/extract']) {
    assert.equal(context.serverlessV1Methods(path), undefined);
    const e = frame(); e.request.uri = '/api' + path; assert.equal(context.handler(e).statusCode, 403);
  }
});


test('#332 Free-plan OAuth discovery wildcard rejects every unapproved neighbor before origin access', async () => {
  for (const code of [source, await readFile(new URL('../../../ops/serverless/modules/edge/edge-viewer.js', import.meta.url), 'utf8')]) {
    const edge = vm.createContext({ Buffer: { byteLength: Buffer.byteLength } });
    vm.runInContext(code.replaceAll('__OPENSIGHT_ORIGIN__', JSON.stringify(origin)).replaceAll('__OPENSIGHT_HOST__', JSON.stringify(host)), edge);
    for (const uri of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/api/mcp', '/.well-known/oauth-authorization-server']) {
      const event = frame(); event.request.uri = uri;
      assert.equal(edge.handler(event).uri, uri);
    }
    for (const uri of ['/.well-known/oauth-', '/.well-known/oauth-unknown', '/.well-known/oauth-protected-resource-evil',
      '/.well-known/oauth-protected-resource/', '/.well-known/oauth-protected-resource/api', '/.well-known/oauth-protected-resource/api/mcp/extra',
      '/.well-known/oauth-authorization-server/extra', '/.well-known/oauth-authorization-server-evil']) {
      const event = frame(); event.request.uri = uri;
      const response = edge.handler(event);
      assert.equal(response.statusCode, 403, uri);
      assert.equal(response.headers['cache-control'].value, 'no-store');
      assert.equal(response.uri, undefined);
    }
  }
});
