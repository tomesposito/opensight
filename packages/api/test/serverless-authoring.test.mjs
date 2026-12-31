import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { coordinationFixture } from './coordination-helpers.mjs';
import { migrateServerless } from '../dist/serverless-migration.js';
import { createRuntime } from '../dist/runtime.js';
import { createHostedApiServer } from '../dist/hosted-server.js';
import { serverlessAdapters, serverlessDataPath, serverlessUsage } from '../dist/serverless-application.js';
import { InvocationAws } from '../dist/runtime-aws.js';
import { event, context, payload } from './runtime-helpers.mjs';
import { adaptGatewayRequest, authorizeIngress } from '../dist/runtime-ingress.js';
import { serverlessV1Methods } from '../dist/v1-route-contract.js';
import { hostedConfig } from '../dist/hosted-config.js';
import { HostedAuth } from '../dist/hosted-auth.js';
import { digest } from '../dist/auth-crypto.js';
import { handleMcpHttp, mcpScopes } from '@opensight/mcp-server/http';
import { runtimeEnv } from './runtime-helpers.mjs';
import { SQSClient } from '@aws-sdk/client-sqs';
import { createHash, randomBytes } from 'node:crypto';

const awsEnv = {
  AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'synthetic', AWS_SECRET_ACCESS_KEY: 'synthetic', AWS_SESSION_TOKEN: 'synthetic',
  OPENSIGHT_ARTIFACT_BUCKET: 'synthetic-test', OPENSIGHT_WORK_QUEUE_URL: 'https://sqs.us-east-1.api.aws/000000000000/work',
  OPENSIGHT_WORK_QUEUE_ARN: 'arn:aws:sqs:us-east-1:000000000000:work', OPENSIGHT_RECOVERY_QUEUE_URL: 'https://sqs.us-east-1.api.aws/000000000000/recover',
  OPENSIGHT_RECOVERY_QUEUE_ARN: 'arn:aws:sqs:us-east-1:000000000000:recover', OPENSIGHT_SCHEDULER_GROUP: 'synthetic',
  OPENSIGHT_SCHEDULER_ROLE_ARN: 'arn:aws:iam::000000000000:role/synthetic', OPENSIGHT_SCHEDULER_DLQ_ARN: 'arn:aws:sqs:us-east-1:000000000000:dlq',
};
const draft = id => ({ analysisId: id, name: 'Draft', definition: { dataSetIdentifierDeclarations: [], sheets: [{ sheetId: 'sheet', visuals: [] }], calculatedFields: [], filterGroups: [] }, datasetBindings: {} });
async function fixture(t, overrides = {}) {
  const f = await coordinationFixture(t, { migrate: false });
  const env = { ...f.env, ...awsEnv, OPENSIGHT_ENTITLEMENTS: JSON.stringify(f.entitlements), ...overrides };
  await migrateServerless(f.db, env, 'sqlite'); await f.open();
  const queued = [];
  t.mock.method(SQSClient.prototype, 'send', async command => {
    assert.equal(command.constructor.name, 'SendMessageCommand'); queued.push(JSON.parse(command.input.MessageBody));
    return { MessageId: 'synthetic', MD5OfMessageBody: createHash('md5').update(command.input.MessageBody).digest('hex') };
  });
  t.mock.method(InvocationAws.prototype, 'secret', async () => assert.fail('request attempted to load SMTP credentials'));
  const queries = [];
  const db = { dialect: 'sqlite', durable: true, transaction: (work, scope) => f.db.transaction(c => work({ query: (sql, values) => { queries.push(sql); return c.query(sql, values); } }), scope), close: async () => {} };
  const runtime = createRuntime(() => env, { databases: () => ({ membership: db, tenant: db }), readiness: async () => {},
    application: env.OPENSIGHT_SERVERLESS_DATA === 'durable' ? undefined : async (db, scope, env) => createHostedApiServer({ env, membershipDatabase: db.membership, tenantDatabase: db.tenant,
      security: { authenticate: async req => ['one', 'two'].includes(req.headers.authorization) ? { namespaceId: req.headers.authorization, userId: 'admin' } : undefined },
      invocation: { signal: scope.signal, ...(env.OPENSIGHT_AI_MANAGED ? { usage: await serverlessUsage(db.membership, 'test') } : {}), compose: (metadata, budgets, auth, meter, analytics) => serverlessAdapters(db.membership, metadata, budgets, new InvocationAws(scope, env), env, auth, analytics, meter) } }) });
  const code = (await readFile(new URL('../../../ops/serverless/edge-viewer.js', import.meta.url), 'utf8'))
    .replaceAll('__OPENSIGHT_HOST__', JSON.stringify('opensight.example')).replaceAll('__OPENSIGHT_ORIGIN__', JSON.stringify('https://opensight.example'));
  const sandbox = vm.createContext({ Buffer }); vm.runInContext(code, sandbox);
  async function call(path, method = 'GET', body, headers = {}, query = {}) {
    const e = event(path === '/api/mcp' ? path : '/api' + path, method, body); Object.assign(e.headers, headers);
    const querystring = Object.fromEntries(Object.entries(query).map(([key, value]) => [key, { value }]));
    const edge = sandbox.handler({ viewer: { ip: '192.0.2.1' }, request: { method, uri: e.rawPath, querystring, headers: { host: { value: 'opensight.example' } } } });
    assert.equal(edge.statusCode, undefined, `edge rejected ${method} ${path}`);
    if (Object.keys(query).length) {
      e.queryStringParameters = Object.fromEntries(Object.entries(edge.querystring).map(([key, field]) => [key, field.value]));
      e.rawQueryString = new URLSearchParams(e.queryStringParameters).toString();
      assert.deepEqual(e.queryStringParameters, query);
      assert.equal(authorizeIngress(e, env).isAuthorized, true);
    }
    const result = await runtime.lambda(e, context); return { status: result.statusCode, headers: result.headers, body: payload(result) };
  }
  return { ...f, env, call, queries, queued };
}

test('#581 notebook probes reach the authenticated JSON unavailable response', async t => {
  const f = await fixture(t);
  for (const base of ['/api/notebooks', '/api/namespaces/one/notebooks']) {
    for (const path of ['', '/datasets', '/example-1', '/example-1/runs']) {
      const result = await f.call(base + path);
      assert.equal(result.status, 404, JSON.stringify(result.body));
      assert.equal(result.body.errorCode, 'RESOURCE_NOT_FOUND');
    }
  }
  assert.equal((await f.call('/api/notebooks', 'GET', undefined, { authorization: 'invalid' })).status, 401);
  assert.equal(f.queued.length, 0);
});

test('#573 generated viewer and gateway reach the authenticated hosted admin responses', async t => {
  const f = await fixture(t);
  for (const base of ['/api', '/api/namespaces/one']) {
    for (const method of ['GET', 'PUT']) {
      const result = await f.call(base + '/query-timeout/config', method,
        method === 'PUT' ? { queryTimeoutMs: 2000 } : undefined, { 'if-match': '"0"' });
      assert.equal(result.status, 409, JSON.stringify(result.body));
      assert.equal(result.body.errorCode, 'QUERY_TIMEOUT_UNAVAILABLE');
    }
    for (const query of [{}, { windowHours: '168', limit: '100' }, { limit: '1', windowHours: '1' }]) {
      const result = await f.call(base + '/admin/query-watch', 'GET', undefined, {}, query);
      assert.equal(result.status, 409, JSON.stringify(result.body));
      assert.equal(result.body.errorCode, 'QUERY_WATCH_UNAVAILABLE');
    }
  }
  assert.equal((await f.call('/api/admin/query-watch', 'GET', undefined, { authorization: 'invalid' })).status, 401);
  const foreign = await f.call('/api/namespaces/two/query-timeout/config');
  assert.equal(foreign.status, 404);
  assert.equal(foreign.body.errorCode, 'RESOURCE_NOT_FOUND');
  assert.equal(f.queued.length, 0);
});

test('#376 invocation MCP discovers supported tools and queries the same prepared dataset as v1', async t => {
  const f = await fixture(t, { OPENSIGHT_SERVERLESS_DATA: 'durable' });
  // Seed an active delegation for the fixture's existing member. Every gateway
  // invocation verifies it with the production builtin auth and v1 scope fence.
  const config = hostedConfig(f.env), { tenantId, namespaceId, userId } = f.contexts[0];
  await HostedAuth.create(f.db, config);
  const token = 'mcp_a_' + randomBytes(32).toString('base64url'), scopes = mcpScopes.join(' ');
  const binding = { tenantId, namespaceId, userId, subject: namespaceId, membershipVersion: 1,
    origin: config.origin, issuer: config.issuer, audience: config.audience, keyId: config.keyId };
  const now = Date.now(), expires = now + 3600000;
  await f.db.transaction(async c => {
    await c.query("INSERT INTO h2_mcp_clients VALUES ('client','Connector','[]',?,?)", [scopes, now]);
    await c.query("INSERT INTO h2_mcp_grants VALUES ('grant',?,?,'client',?,?,?,?,0)", [tenantId, namespaceId, JSON.stringify(binding), scopes, now, expires]);
    await c.query("INSERT INTO h2_mcp_tokens VALUES (?,?,'grant','access','{}',?,0)", [digest(token), tenantId, expires]);
  });
  const auth = { authorization: `Bearer ${token}` };
  const path = '/api/v1/datasets/sales';
  const dataset = { name: 'Sales', expectedVersion: 0, pipeline: { version: 1, input: f.uploaded[0].id, steps: [] } };
  const save = () => f.call(path, 'PUT', dataset, { ...auth, 'idempotency-key': 'save' });
  const saved = await save(); assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const retried = await save(); assert.equal(retried.headers['idempotent-replayed'], 'true'); assert.deepEqual(retried.body, saved.body);
  const list = await f.call('/api/v1/datasets', 'GET', undefined, auth);
  assert.equal(list.status, 200, JSON.stringify(list.body)); assert.deepEqual(list.body.items.map(d => d.id), ['sales']);
  const query = { dimensions: [{ fieldId: 'region', columnName: 'region' }], measures: [{ fieldId: 'total', columnName: 'amount', aggregation: 'SUM' }], filters: [] };
  const run = () => f.call(path + '/query', 'POST', query, { ...auth, 'idempotency-key': 'query' });
  const direct = await run(); assert.equal(direct.status, 200, JSON.stringify(direct.body));
  assert.deepEqual(direct.body.rows, [{ region: 'east', total: 40 }, { region: 'west', total: 20 }]);
  const replay = await run(); assert.equal(replay.headers['idempotent-replayed'], 'true'); assert.deepEqual(replay.body, direct.body);

  const rpc = async (method, params = {}) => {
    const result = await f.call('/api/mcp', 'POST', { jsonrpc: '2.0', id: 1, method, params }, { ...auth, accept: 'application/json, text/event-stream' });
    assert.equal(result.status, 200, JSON.stringify(result.body)); assert.ok(result.body.result, JSON.stringify(result.body)); return result.body.result;
  };
  const names = (await rpc('tools/list')).tools.map(tool => tool.name);
  for (const name of ['list_datasets', 'run_dataset_query', 'describe_dashboard_version', 'get_dashboard_share']) assert.ok(names.includes(name), name);
  // #462: folder, source and asset-catalog tools are hosted too — the durable
  // route serves the full generated set, not the old 43-tool authoring slice.
  for (const name of ['list_sources', 'list_folders', 'describe_source', 'search_assets', 'copy_asset']) assert.ok(names.includes(name), name);
  // Drift guard (#462): the hosted listing must equal the generated tool set —
  // the same handler run with full scopes and no route-eligibility filter.
  const generatedResponse = await handleMcpHttp(new Request('https://opensight.example/api/mcp', { method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) }), {
    baseUrl: 'https://opensight.example/api/v1', scopes: [...mcpScopes],
    credentials: { accessToken: async () => 'unused', invalidate() {}, containsSecret: () => false },
    fetch: async () => { throw new Error('tools/list must not dispatch'); } });
  const generatedNames = (await generatedResponse.json()).result.tools.map(tool => tool.name);
  assert.equal(generatedNames.length, 60);
  assert.deepEqual([...names].sort(), [...generatedNames].sort());
  const result = await rpc('tools/call', { name: 'run_dataset_query', arguments: { id: 'sales', query } });
  assert.deepEqual(result.structuredContent.rows, direct.body.rows);
  // The newly hosted tools execute through the durable route, not just list:
  // list_sources sees the fixture upload, list_folders and list_assets answer.
  const sources = await rpc('tools/call', { name: 'list_sources', arguments: {} });
  assert.notEqual(sources.isError, true, JSON.stringify(sources));
  assert.ok(sources.structuredContent.items.some(s => s.id === f.uploaded[0].id), JSON.stringify(sources.structuredContent));
  for (const name of ['list_folders', 'list_assets']) {
    const listed = await rpc('tools/call', { name, arguments: {} });
    assert.notEqual(listed.isError, true, JSON.stringify(listed)); assert.ok(Array.isArray(listed.structuredContent.items), name);
  }
});
test('#430 invocation dataset PUT rolls back when its receipt cannot persist, then retries under the same key', async t => {
  const f = await fixture(t, { OPENSIGHT_SERVERLESS_DATA: 'durable' });
  // Durable data mode verifies the production builtin auth (same seeding as #376).
  const config = hostedConfig(f.env), { tenantId, namespaceId, userId } = f.contexts[0];
  await HostedAuth.create(f.db, config);
  const token = 'mcp_a_' + randomBytes(32).toString('base64url'), scopes = mcpScopes.join(' ');
  const binding = { tenantId, namespaceId, userId, subject: namespaceId, membershipVersion: 1,
    origin: config.origin, issuer: config.issuer, audience: config.audience, keyId: config.keyId };
  const now = Date.now(), expires = now + 3600000;
  await f.db.transaction(async c => {
    await c.query("INSERT INTO h2_mcp_clients VALUES ('client','Connector','[]',?,?)", [scopes, now]);
    await c.query("INSERT INTO h2_mcp_grants VALUES ('grant',?,?,'client',?,?,?,?,0)", [tenantId, namespaceId, JSON.stringify(binding), scopes, now, expires]);
    await c.query("INSERT INTO h2_mcp_tokens VALUES (?,?,'grant','access','{}',?,0)", [digest(token), tenantId, expires]);
  });
  const auth = { authorization: `Bearer ${token}` };
  const path = '/api/v1/datasets/sales';
  const create = { name: 'Sales', expectedVersion: 0, pipeline: { version: 1, input: f.uploaded[0].id, steps: [] } };
  const saved = await f.call(path, 'PUT', create, { ...auth, 'idempotency-key': 'create' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body)); assert.equal(saved.body.version, 1);
  // Leave exactly one byte of receipt headroom: the update's reservation is
  // admitted, but its receipt cannot persist inside the mutation transaction.
  const used = await f.db.transaction(async c =>
    (await c.query("SELECT bytes FROM sr_v1_capacity WHERE tenant_id = 'tenant-one'"))[0]?.bytes);
  f.env.OPENSIGHT_RETRY_CACHE_MAX_BYTES = String(Number(used) + 1);
  const update = { ...create, name: 'Renamed', expectedVersion: 1 };
  const failed = await f.call(path, 'PUT', update, { ...auth, 'idempotency-key': 'update' });
  assert.equal(failed.status, 429, JSON.stringify(failed.body));
  assert.equal(failed.body.errorCode, 'IDEMPOTENCY_CAPACITY_EXCEEDED');
  // Pre-#430 the update committed first and only the receipt failed, leaving
  // version 2 durable under a name the client was told had failed.
  const after = await f.call(path, 'GET', undefined, auth);
  assert.equal(after.status, 200, JSON.stringify(after.body));
  assert.equal(after.body.name, 'Sales'); assert.equal(after.body.version, 1);
  // With capacity restored, the same key and body execute (not replay) and
  // only then does an identical retry replay the recorded response.
  delete f.env.OPENSIGHT_RETRY_CACHE_MAX_BYTES;
  const retried = await f.call(path, 'PUT', update, { ...auth, 'idempotency-key': 'update' });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(retried.headers['idempotent-replayed'], undefined);
  assert.equal(retried.body.name, 'Renamed'); assert.equal(retried.body.version, 2);
  const replay = await f.call(path, 'PUT', update, { ...auth, 'idempotency-key': 'update' });
  assert.equal(replay.headers['idempotent-replayed'], 'true'); assert.deepEqual(replay.body, retried.body);
});
test('D-86 generated edge, gateway and real invocation composition support save, publish, list, share and replay', async t => {
  const f = await fixture(t);
  const saved = await f.call('/api/v1/analyses', 'POST', draft('draft'), { 'idempotency-key': 'save' });
  assert.equal(saved.status, 201, JSON.stringify(saved.body)); assert.equal(saved.headers.etag, '"1"');
  const retry = await f.call('/api/v1/analyses', 'POST', draft('draft'), { 'idempotency-key': 'save' });
  assert.equal(retry.headers['idempotent-replayed'], 'true'); assert.deepEqual(retry.body, saved.body);
  const publish = () => f.call('/api/v1/analyses/draft/publish', 'POST', {}, { 'if-match': saved.headers.etag, 'idempotency-key': 'publish' });
  const published = await publish(); assert.equal(published.status, 201, JSON.stringify(published.body));
  const again = await publish(); assert.equal(again.headers['idempotent-replayed'], 'true'); assert.deepEqual(again.body, published.body);
  const id = published.body.DashboardId, list = await f.call('/api/v1/dashboards'); assert.equal(list.body.items.length, 1); assert.equal(list.body.items[0].id, id);
  assert.equal((await f.call('/api/v1/dashboards', 'GET', undefined, { cursor: Buffer.from('{"offset":1}').toString('base64'), limit: '1' })).body.items.length, 0);
  const read = await f.call(`/api/v1/dashboards/${id}`); assert.equal(read.status, 200);
  const shared = await f.call(`/api/v1/dashboards/${id}/shares/user/other`, 'PUT', { role: 'viewer' }, { 'if-match': read.headers.etag, 'idempotency-key': 'share' });
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  const sharedAgain = await f.call(`/api/v1/dashboards/${id}/shares/user/other`, 'PUT', { role: 'viewer' }, { 'if-match': read.headers.etag, 'idempotency-key': 'share' });
  assert.equal(sharedAgain.headers['idempotent-replayed'], 'true');
  assert.equal((await f.call(`/api/v1/dashboards/${id}`, 'GET', undefined, { authorization: 'two' })).status, 404);
  const deleted = await f.call('/api/v1/analyses/draft', 'DELETE', undefined, { 'if-match': '"1"', 'idempotency-key': 'delete' });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal((await f.call('/api/v1/analyses/draft', 'DELETE', undefined, { 'if-match': '"1"', 'idempotency-key': 'delete' })).headers['idempotent-replayed'], 'true');
  assert.equal((await f.call(`/api/v1/dashboards/${id}`)).status, 200);
  assert.ok(!f.queries.some(sql => /^CREATE|^ALTER/.test(sql)), 'invocations must not run migrations');
});
test('D-86 tenant invitations work through edge and Lambda and cannot cross tenant or role boundaries', async t => {
  const f = await fixture(t, { OPENSIGHT_WORKER_SMTP_CAPABILITY: 'configured' });
  const created = await f.call('/api/invitations', 'POST', { email: 'invited@example.test', name: 'Invited', role: 'reader' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const listed = await f.call('/api/invitations'); assert.equal(listed.status, 200);
  assert.equal((await f.call('/api/invitations', 'POST', { email: 'forged@example.test', name: 'Forged', role: 'reader', tenantId: 'tenant-two' })).status, 403);
  assert.deepEqual((await f.call('/api/invitations', 'GET', undefined, { authorization: 'two' })).body, []);
  assert.equal((await f.call(`/api/invitations/${created.body.invitation.id}`, 'DELETE', undefined, { authorization: 'two' })).status, 404);
  const revoked = await f.call(`/api/invitations/${created.body.invitation.id}`, 'DELETE'); assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.equal(f.queued.length, 2); assert.ok(f.queued.every(e => Object.keys(e).sort().join() === 'deploymentEpoch,eventId,kind,version'));
});
test('#511 the generated edge and invocation handler serve scoped member recovery', async t => {
  const f = await fixture(t);
  await f.db.transaction(async c => {
    await c.query("INSERT INTO h2_identities (subject,email,status) VALUES ('other','other@example.test','active')");
    await c.query(`INSERT INTO h2_memberships (subject,tenant_id,namespace_id,user_id,status,status_before_removal)
      VALUES ('other','tenant-one','one','other','removed','active')`);
  });
  const path = '/api/namespaces/one/users';
  assert.equal((await f.call(path + '/removed')).body[0].userId, 'other');
  assert.equal((await f.call(path + '/other/reinstate', 'POST', {})).body.reinstated, true);
  const result = await f.call(path + '/admin/transfer-assets', 'POST', { toUserId: 'other' });
  assert.deepEqual(result.body, { moved: 3 }); // source, encrypted upload and sample
  assert.deepEqual((await f.call(path + '/removed')).body, []);
});
test('D-86 concurrent publishes and revoked access cannot reuse a receipt unsafely', async t => {
  const f = await fixture(t); assert.equal((await f.call('/api/v1/analyses', 'POST', draft('draft'))).status, 201);
  const call = () => f.call('/api/v1/analyses/draft/publish', 'POST', {}, { 'if-match': '"1"', 'idempotency-key': 'publish' });
  const results = await Promise.all([call(), call()]);
  assert.ok(results.some(r => r.status === 201)); assert.ok(results.every(r => r.status === 201 || r.status === 409));
  const replay = await call(); assert.equal(replay.status, 201); assert.equal(replay.headers['idempotent-replayed'], 'true');
  assert.equal((await f.call('/api/v1/dashboards')).body.items.length, 1);
  await f.db.transaction(async c => {
    const row = (await c.query("SELECT body FROM h1_resources WHERE tenant_id = 'tenant-one' AND kind = 'user' AND resource_id = 'admin'"))[0];
    const body = JSON.parse(row.body); body.role = 'reader'; await c.query("UPDATE h1_resources SET body = ? WHERE tenant_id = 'tenant-one' AND kind = 'user' AND resource_id = 'admin'", [JSON.stringify(body)]);
  });
  assert.equal((await call()).status, 403);
});
test('D-86 route and method grammar stays closed outside the tested authoring slice', () => {
  const datasets = {
    '/api/v1/datasets': ['GET'], '/api/v1/datasets/a': ['GET', 'PUT', 'DELETE'],
    '/api/v1/datasets/a/lineage': ['GET'], '/api/v1/datasets/a/refresh-status': ['GET'],
    '/api/v1/datasets/a/query': ['POST'], '/api/v1/datasets/a/refresh': ['POST'],
  };
  for (const [path, methods] of Object.entries(datasets)) assert.deepEqual(serverlessV1Methods(path), methods, path);
  for (const path of [...Object.keys(datasets), '/api/v1/analyses', '/api/v1/analyses/a', '/api/v1/analyses/a/publish', '/api/v1/dashboards', '/api/v1/dashboards/a/versions/1', '/api/v1/dashboards/a/versions/1/visuals/v/query', '/api/v1/dashboards/a/shares/user/u', '/api/v1/dashboards/a/exports']) {
    assert.equal(serverlessDataPath(path), true);
    for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']) {
      if (serverlessV1Methods(path).includes(method)) assert.equal(adaptGatewayRequest(event('/api' + path, method), runtimeEnv()).path, path);
      else assert.throws(() => adaptGatewayRequest(event('/api' + path, method), runtimeEnv()));
    }
  }
  // #462: sources, folders and asset-catalog routes are inside the durable
  // slice with exactly the methods their handlers accept; unknown subpaths
  // and over-long identifiers stay closed.
  const catalog = {
    '/api/v1/sources': ['GET'], '/api/v1/sources/a': ['GET', 'DELETE'],
    '/api/v1/folders': ['GET'], '/api/v1/folders/a': ['GET', 'PUT', 'DELETE'],
    '/api/v1/folders/a/assets': ['GET'], '/api/v1/folders/a/permissions': ['GET', 'PUT'],
    '/api/v1/assets': ['GET'], '/api/v1/assets/analyses': ['GET'], '/api/v1/assets/dashboards': ['GET'],
    '/api/v1/assets/datasets': ['GET'], '/api/v1/assets/search': ['POST'], '/api/v1/assets/analyses/a/move': ['POST'],
    '/api/v1/assets/dashboards/a/copy': ['POST'],
  };
  for (const [path, methods] of Object.entries(catalog)) assert.deepEqual(serverlessV1Methods(path), methods, path);
  // Suffix words are valid identifiers: an id equal to a suffix word keeps the
  // item methods (the merged contract patterns decide by segment count).
  for (const [path, methods] of Object.entries({
    '/api/v1/sources/sources': ['GET', 'DELETE'],
    '/api/v1/folders/assets': ['GET', 'PUT', 'DELETE'], '/api/v1/folders/permissions': ['GET', 'PUT', 'DELETE'],
    '/api/v1/metrics/publish': ['GET', 'PUT'], '/api/v1/metrics/subscriptions': ['GET', 'PUT'],
    '/api/v1/datasets/query': ['GET', 'PUT', 'DELETE'], '/api/v1/analyses/publish': ['GET', 'PUT', 'DELETE'],
    '/api/v1/dashboards/versions': ['GET', 'DELETE'], '/api/v1/dashboards/question': ['GET', 'DELETE'],
    '/api/v1/metric-subscriptions/preview': ['DELETE'], '/api/v1/prep-templates/publish': ['GET', 'PUT'],
    '/api/v1/analyses/a/sheets/s/visuals/visuals': ['PUT', 'DELETE'], '/api/v1/analyses/a/filter-groups/filter-groups': ['PUT', 'DELETE'],
    // Collection paths whose analysis or sheet id equals a collection word
    // stay POST (segment parity, not the trailing word, decides).
    '/api/v1/analyses/visuals/filter-groups': ['POST'], '/api/v1/analyses/filter-groups/filter-groups': ['POST'],
    '/api/v1/analyses/a/sheets/visuals/visuals': ['POST'], '/api/v1/analyses/a/sheets/filter-groups/visuals': ['POST'],
  })) assert.deepEqual(serverlessV1Methods(path), methods, path);
  for (const path of Object.keys(catalog)) {
    assert.equal(serverlessDataPath(path), true, path);
    for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']) {
      if (serverlessV1Methods(path).includes(method)) assert.equal(adaptGatewayRequest(event('/api' + path, method), runtimeEnv()).path, path);
      else assert.throws(() => adaptGatewayRequest(event('/api' + path, method), runtimeEnv()));
    }
  }
  for (const path of ['/api/v1/datasets/a/unknown', '/api/v1/datasets/' + 'x'.repeat(129), '/api/v1/sources/a/unknown', '/api/v1/assets/unknown', '/api/v1/folders/a/unknown', '/api/v1/analyses/a/unknown', '/api/v1/dashboards/a/versions/0', '/api/v1/host/tenants']) {
    assert.equal(serverlessDataPath(path), false); assert.throws(() => adaptGatewayRequest(event('/api' + path), runtimeEnv()));
  }
  for (const [path, allowed] of [['/api/invitations', ['GET', 'POST']], ['/api/invitations/id', ['DELETE']]]) for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
    if (allowed.includes(method)) assert.equal(adaptGatewayRequest(event('/api' + path, method), runtimeEnv()).path, path);
    else assert.throws(() => adaptGatewayRequest(event('/api' + path, method), runtimeEnv()));
  }
});


test('#462 invocation composition serves the asset catalog, transfer and source routes', async t => {
  const f = await fixture(t);
  const saved = await f.call('/api/v1/analyses', 'POST', draft('draft'), { 'idempotency-key': 'save' });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const catalog = await f.call('/api/v1/assets'); assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
  assert.ok(catalog.body.items.some(a => a.id === 'draft'), JSON.stringify(catalog.body));
  const summaries = await f.call('/api/v1/assets/analyses'); assert.equal(summaries.status, 200);
  assert.ok(summaries.body.items.some(a => a.id === 'draft'));
  const search = await f.call('/api/v1/assets/search', 'POST', { query: 'Draft' });
  assert.equal(search.status, 200, JSON.stringify(search.body)); assert.ok(search.body.items.some(a => a.id === 'draft'));
  const copied = await f.call('/api/v1/assets/analyses/draft/copy', 'POST', { newId: 'copy', name: 'Copy' }, { 'idempotency-key': 'copy' });
  assert.equal(copied.status, 201, JSON.stringify(copied.body)); assert.equal(copied.body.Id, 'copy');
  const moved = await f.call('/api/v1/assets/analyses/copy/move', 'POST', { folderId: null }, { 'idempotency-key': 'move' });
  assert.equal(moved.status, 200, JSON.stringify(moved.body)); assert.equal(moved.body.FolderId, null);
  const folders = await f.call('/api/v1/folders'); assert.equal(folders.status, 200, JSON.stringify(folders.body));
  assert.ok(Array.isArray(folders.body.items));
  const sources = await f.call('/api/v1/sources'); assert.equal(sources.status, 200, JSON.stringify(sources.body));
  assert.ok(sources.body.items.some(s => s.id === f.uploaded[0].id), JSON.stringify(sources.body));
  const described = await f.call(`/api/v1/sources/${f.uploaded[0].id}`); assert.equal(described.status, 200, JSON.stringify(described.body));
});

test('#462 source retirement rolls back when its receipt cannot persist, then retries under the same key', async t => {
  const f = await fixture(t, { OPENSIGHT_SERVERLESS_DATA: 'durable' });
  // Durable data mode verifies the production builtin auth (same seeding as #376).
  const config = hostedConfig(f.env), { tenantId, namespaceId, userId } = f.contexts[0];
  await HostedAuth.create(f.db, config);
  const token = 'mcp_a_' + randomBytes(32).toString('base64url'), scopes = mcpScopes.join(' ');
  const binding = { tenantId, namespaceId, userId, subject: namespaceId, membershipVersion: 1,
    origin: config.origin, issuer: config.issuer, audience: config.audience, keyId: config.keyId };
  const now = Date.now(), expires = now + 3600000;
  await f.db.transaction(async c => {
    await c.query("INSERT INTO h2_mcp_clients VALUES ('client','Connector','[]',?,?)", [scopes, now]);
    await c.query("INSERT INTO h2_mcp_grants VALUES ('grant',?,?,'client',?,?,?,?,0)", [tenantId, namespaceId, JSON.stringify(binding), scopes, now, expires]);
    await c.query("INSERT INTO h2_mcp_tokens VALUES (?,?,'grant','access','{}',?,0)", [digest(token), tenantId, expires]);
  });
  const auth = { authorization: `Bearer ${token}` };
  const id = f.uploaded[0].id, path = `/api/v1/sources/${id}`;
  const listed = await f.call('/api/v1/sources', 'GET', undefined, auth);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const version = listed.body.items.find(s => s.id === id)?.version; assert.equal(version, 1);
  const used = await f.db.transaction(async c =>
    (await c.query("SELECT bytes FROM sr_v1_capacity WHERE tenant_id = 'tenant-one'"))[0]?.bytes);
  f.env.OPENSIGHT_RETRY_CACHE_MAX_BYTES = String(Number(used ?? 0) + 1);
  const retire = () => f.call(path, 'DELETE', undefined, { ...auth, 'if-match': '"1"', 'idempotency-key': 'retire' });
  const failed = await retire(); assert.equal(failed.status, 429, JSON.stringify(failed.body));
  assert.equal(failed.body.errorCode, 'IDEMPOTENCY_CAPACITY_EXCEEDED');
  // Pre-#462 the retirement committed first and only the receipt failed,
  // leaving the source retired under a request the caller was told failed.
  const after = await f.call(path, 'GET', undefined, auth);
  assert.equal(after.status, 200, JSON.stringify(after.body));
  delete f.env.OPENSIGHT_RETRY_CACHE_MAX_BYTES;
  const retried = await retire(); assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(retried.body.retired, true); assert.equal(retried.headers['idempotent-replayed'], undefined);
  const replay = await retire(); assert.equal(replay.headers['idempotent-replayed'], 'true');
  assert.deepEqual(replay.body, retried.body);
});

test('#190 edge and serverless composition forward AI routes and commit managed credits', async t => {
  const f = await fixture(t, { NODE_ENV: 'test', OPENSIGHT_AI_MANAGED: 'stub', OPENSIGHT_AI_TEST_STUB: '1',
    OPENSIGHT_ENTITLEMENTS: JSON.stringify({ defaults: { apiCalls: 1000, storageBytes: 1000000, computeAttempts: 20, aiCallsPerMonth: 10 }, tenants: {} }) });
  const { HostedData } = await import('../dist/hosted-data.js'), { HostedPrep } = await import('../dist/hosted-prep.js');
  const { TenantBudgets } = await import('../dist/budgets.js');
  const budgets = new TenantBudgets(f.budgets, c => f.metadata.assertContext(c)); t.after(() => budgets.shutdown());
  const prep = new HostedPrep(new HostedData(f.sources, undefined, budgets));
  await prep.save(f.contexts[0], 'sales', { name: 'Sales', expectedVersion: 0, pipeline: { version: 1, input: f.uploaded[0].id, steps: [{ id: 'rename', kind: 'rename', config: { column: 'amount', name: 'revenue' } }] } });
  assert.equal((await f.call('/api/admin/ai', 'POST', { mode: 'managed' })).status, 200);
  const status = await f.call('/api/o/status'); assert.equal(status.status, 200, JSON.stringify(status.body)); assert.equal(status.body.credits.remaining, 10);
  const answer = await f.call('/api/o/generate', 'POST', { question: 'Which region drove revenue?', datasetId: 'sales' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body)); assert.equal(answer.body.interpretations[0].measure, 'revenue');
  assert.equal((await f.call('/api/o/status')).body.credits.remaining, 9);
  assert.equal((await f.call('/api/admin/ai/test', 'POST', {})).status, 200);
  assert.equal((await f.call('/api/o/status')).body.credits.remaining, 9);
  assert.equal((await f.call('/api/admin/ai', 'POST', { mode: 'off' })).status, 200);
  assert.equal((await f.call('/api/o/status')).body.configured, false);
});

test('#555 the viewer and gateway carry only authenticated, scoped help', async t => {
  const f = await fixture(t);
  for (const base of ['/api', '/api/namespaces/one']) {
    const result = await f.call(base + '/admin/help');
    assert.equal(result.status, 200);
    assert.match(result.body[0].steps[0], /Email address/);
    assert.match(result.headers['cache-control'], /no-store/);
  }
  assert.equal((await f.call('/api/admin/help', 'GET', undefined, { authorization: 'invalid' })).status, 401);
  assert.equal((await f.call('/api/namespaces/two/admin/help')).status, 404);
  assert.equal(f.queued.length, 0);
});
