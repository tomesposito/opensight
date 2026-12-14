import test from 'node:test';
import assert from 'node:assert/strict';
import { assertMcpCharge, mcpFixture, readScope } from './mcp-helpers.mjs';
import { upload } from './source-helpers.mjs';
import { HostedDataRoutes } from '../dist/hosted-data-routes.js';
import { createHostedApiServer } from '../dist/hosted-server.js';
import { HostedUsage } from '../dist/hosted-usage.js';
import { dispatchRuntimeRequest } from '../dist/runtime-http-bridge.js';
import { handleMcpHttp, mcpScopes } from '../../mcp-server/dist/http.js';
import { serverlessDataPath, serverlessResultPublisher } from '../dist/serverless-application.js';
import { applyMcpGatewayBudget, mcpGatewayFits, mcpResultBytes } from '../dist/mcp/results.js';
import { budgetConfig } from './budget-helpers.mjs';
import { serving } from './v1-helpers.mjs';
import { migrateRuntime } from '../dist/runtime-migration.js';
import { migrateV1Durable } from '../dist/v1-durable-schema.js';
import { DurableV1 } from '../dist/v1-durable.js';
import { HostedSources } from '../dist/hosted-sources.js';
import { HostedData } from '../dist/hosted-data.js';
import { EmbedContent } from '../dist/embed-content.js';

const descriptor = { operation: { id: 'synthetic-result', kind: 'result', state: 'completed', resultAvailable: true,
  result: { version: 1, byteLength: mcpResultBytes + 1, sha256: '0'.repeat(64), chunks: [{ index: 0, byteLength: mcpResultBytes, sha256: '0'.repeat(64) }] } } };
const assertSizeError = result => {
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.equal(result._meta.status, 413, JSON.stringify(result));
  assert.equal(result.structuredContent.errorCode, 'MCP_RESULT_TOO_LARGE');
  assert.match(result.structuredContent.message, /1 MiB.*Narrow the query/);
  assert.equal('rows' in result.structuredContent, false);
  assert.equal('operation' in result.structuredContent, false);
};

test('serverless MCP publication accepts exactly 1 MiB and rejects larger UTF-8 results before chunk storage', async () => {
  let stored = 0, authorized = 0, checked = 0;
  const publish = serverlessResultPublisher({ publish: async () => { stored++; return { status: 202, body: descriptor }; } }, async () => { authorized++; return { kind: 'author', id: 'synthetic', expiresAt: Date.now() + 60000 }; });
  const request = { headers: { authorization: 'Bearer mcp_a_synthetic' } };
  const body = { value: 'x'.repeat(mcpResultBytes - Buffer.byteLength(JSON.stringify({ value: '' }))) };
  assert.equal(Buffer.byteLength(JSON.stringify(body)), mcpResultBytes);
  assert.deepEqual(await publish(request, {}, 200, body, async () => { checked++; }), { status: 200, body });
  body.value += 'é';
  await assert.rejects(publish(request, {}, 200, body, async () => { checked++; }), { code: 'MCP_RESULT_TOO_LARGE', status: 413 });
  assert.equal(authorized, 1); assert.equal(checked, 1); assert.equal(stored, 0);
  await assert.rejects(publish(request, {}, 200, body, async () => { throw Error('ACCESS_REVOKED'); }), /ACCESS_REVOKED/);
  assert.equal(stored, 0);
  assert.equal((await publish({ headers: { authorization: 'Bearer browser-session' } }, {}, 200, body, async () => {})).status, 202);
  assert.equal(stored, 1);
});

test('OAuth MCP returns a named error for a real >1 MiB dashboard query through the hosted publisher and bridge', async t => {
  const testBudgets = { ...budgetConfig,
    node: { ...budgetConfig.node, resultBytes: 4 * mcpResultBytes }, defaults: { ...budgetConfig.defaults, resultBytes: 4 * mcpResultBytes }
  };
  const f = await mcpFixture(t, {}, { testBudgets });
  // JSON escaping makes this result exceed 1 MiB while its CSV upload remains
  // within the normal control-request limit.
  const csv = 'region,amount\n' + Array.from({ length: 600 }, (_, i) => `region_${i}_${'\\'.repeat(1000)},1\n`).join('');
  const source = await f.http('/api/uploads', { method: 'POST', token: f.token(), body: { ...upload(), base64: Buffer.from(csv).toString('base64') } });
  assert.equal(source.status, 201, JSON.stringify(source.body)); await f.renew();
  const prep = await f.http('/api/datasets/sales/prep', { method: 'PUT', token: f.token(), body: { name: 'Sales', expectedVersion: 0, pipeline: { version: 1, input: source.body.id, steps: [] } } });
  assert.equal(prep.status, 200, JSON.stringify(prep.body)); await f.renew();
  const measure = { numericalMeasureField: { fieldId: 'value', column: { dataSetIdentifier: 'sales', columnName: 'amount' }, aggregationFunction: { simpleNumericalAggregation: 'SUM' } } };
  const draft = await f.http('/api/v1/analyses', { method: 'POST', token: f.token(), body: {
    analysisId: 'large-result', name: 'Synthetic large result', datasetBindings: { sales: { kind: 'prepared-dataset', id: 'sales' } },
    definition: { dataSetIdentifierDeclarations: [{ identifier: 'sales', dataSetArn: 'urn:synthetic:sales' }], calculatedFields: [], filterGroups: [], sheets: [{ sheetId: 'sheet', visuals: [
      { tableVisual: { visualId: 'large', chartConfiguration: { fieldWells: { tableAggregatedFieldWells: {
        groupBy: [{ categoricalDimensionField: { fieldId: 'region', column: { dataSetIdentifier: 'sales', columnName: 'region' } } }], values: [measure]
      } } } } },
      { kpiVisual: { visualId: 'small', chartConfiguration: { fieldWells: { values: [measure] } } } }
    ] }] }
  } });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  const published = await f.http('/api/v1/analyses/large-result/publish', { method: 'POST', token: f.token(), body: {}, headers: { 'If-Match': '"1"' } });
  assert.equal(published.status, 201, JSON.stringify(published.body));
  const id = published.body.DashboardId, grant = await f.grant(readScope);
  const args = visualId => ({ id, version: 1, visualId, body: {} });
  let chunksPublished = 0; const sizes = [];
  // Use the production serverless publication policy; only external object storage
  // is replaced. Query execution, v1 authorization, OAuth, HTTP and MCP are real.
  const publish = serverlessResultPublisher({ publish: async (_context, body) => {
    chunksPublished++; assert.ok(Buffer.byteLength(JSON.stringify(body)) > mcpResultBytes);
    return { status: 202, body: descriptor };
  } }, request => f.auth.resultSession(request));
  await migrateRuntime(f.db, { OPENSIGHT_MAINTENANCE: 'frozen', OPENSIGHT_DEPLOYMENT: 'test',
    OPENSIGHT_NODE_LIMITS: JSON.stringify(testBudgets.node), OPENSIGHT_TENANT_LIMIT_DEFAULTS: JSON.stringify(testBudgets.defaults) }, 'sqlite');
  await migrateV1Durable(f.db, 'test', 'sqlite');
  const hostedHttp = await serving(t, f, {}, { clock: f.clock, invocation: {
    signal: new AbortController().signal,
    compose: (metadata, budgets) => {
      const data = new HostedData(new HostedSources(metadata, f.config.encryptionKey.toString('base64'), []), undefined, budgets);
      return { data: new HostedDataRoutes(data, undefined, async (...params) => {
        sizes.push(Buffer.byteLength(JSON.stringify(params[3]))); return publish(...params);
      }), embedContent: new EmbedContent(data), allows: serverlessDataPath, capabilities: {},
      v1: context => new DurableV1(f.db, metadata, context, 'test', {}, 'sqlite'), route: async () => false, finish: async () => {} };
    }
  } });
  const hostedCall = async visualId => {
    const result = await hostedHttp('/api/mcp', { method: 'POST', token: grant.access_token,
      headers: { Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25' },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'query_dashboard_visual', arguments: args(visualId) } } });
    assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body.result;
  };
  const small = await hostedCall('small');
  assert.equal(small.isError, undefined, JSON.stringify(small)); assert.equal(small.structuredContent.rows[0].value, 600);
  assertSizeError(await hostedCall('large'));
  assert.ok(sizes.at(-1) > mcpResultBytes); assert.equal(chunksPublished, 0);
  const path = `/api/v1/dashboards/${id}/versions/1/visuals/large/query`;
  const direct = await hostedHttp(path, { method: 'POST', token: grant.access_token, body: {} });
  assert.equal(direct.status, 413); assert.equal(direct.body.errorCode, 'MCP_RESULT_TOO_LARGE');
  const browser = await hostedHttp(path, { method: 'POST', token: f.token(), body: {} });
  assert.equal(browser.status, 202, JSON.stringify(browser.body)); assert.deepEqual(browser.body, descriptor); assert.equal(chunksPublished, 1);
  // An inline upstream response over the boundary is also refused by the bridge.
  assertSizeError(await f.call(grant.access_token, 'query_dashboard_visual', args('large')));
  // Defense in depth: an upstream descriptor must never become tool success.
  const fallback = t.mock.method(HostedDataRoutes.prototype, 'output', async () => ({ status: 202, body: descriptor }));
  assertSizeError(await hostedCall('small'));
  fallback.mock.mockImplementation(async () => ({ status: 200, body: { rows: [{ value: 'x'.repeat(2 * mcpResultBytes) }] } }));
  assertSizeError(await hostedCall('small'));
  const chunk = await hostedHttp('/api/operations/synthetic-result/result/0', { token: grant.access_token });
  assert.equal(chunk.status, 403); assert.equal(chunk.body.errorCode, 'MCP_SCOPE_REQUIRED');
});

test('OAuth MCP budgets the final JSON-RPC representation against the gateway limit through the invocation bridge (#375)', async t => {
  const f = await mcpFixture(t);
  const csv = 'region,amount\nnorth,1\n';
  const source = await f.http('/api/uploads', { method: 'POST', token: f.token(), body: { ...upload(), base64: Buffer.from(csv).toString('base64') } });
  assert.equal(source.status, 201, JSON.stringify(source.body)); await f.renew();
  const prep = await f.http('/api/datasets/sales/prep', { method: 'PUT', token: f.token(), body: { name: 'Sales', expectedVersion: 0, pipeline: { version: 1, input: source.body.id, steps: [] } } });
  assert.equal(prep.status, 200, JSON.stringify(prep.body)); await f.renew();
  const measure = { numericalMeasureField: { fieldId: 'value', column: { dataSetIdentifier: 'sales', columnName: 'amount' }, aggregationFunction: { simpleNumericalAggregation: 'SUM' } } };
  const draft = await f.http('/api/v1/analyses', { method: 'POST', token: f.token(), body: {
    analysisId: 'gateway-result', name: 'Synthetic gateway result', datasetBindings: { sales: { kind: 'prepared-dataset', id: 'sales' } },
    definition: { dataSetIdentifierDeclarations: [{ identifier: 'sales', dataSetArn: 'urn:synthetic:sales' }], calculatedFields: [], filterGroups: [], sheets: [{ sheetId: 'sheet', visuals: [
      { kpiVisual: { visualId: 'small', chartConfiguration: { fieldWells: { values: [measure] } } } }
    ] }] }
  } });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  const published = await f.http('/api/v1/analyses/gateway-result/publish', { method: 'POST', token: f.token(), body: {}, headers: { 'If-Match': '"1"' } });
  assert.equal(published.status, 201, JSON.stringify(published.body));
  const id = published.body.DashboardId, grant = await f.grant(readScope);
  const args = { id, version: 1, visualId: 'small', body: {} };
  await migrateRuntime(f.db, { OPENSIGHT_MAINTENANCE: 'frozen', OPENSIGHT_DEPLOYMENT: 'test',
    OPENSIGHT_NODE_LIMITS: JSON.stringify(budgetConfig.node), OPENSIGHT_TENANT_LIMIT_DEFAULTS: JSON.stringify(budgetConfig.defaults) }, 'sqlite');
  await migrateV1Durable(f.db, 'test', 'sqlite');
  // A second hosted server over the same databases/auth, driven only through
  // the outer invocation handler (the runtime bridge), as in serverless.
  const c = f.config;
  const env = { OPENSIGHT_PUBLIC_ORIGIN: c.origin, OPENSIGHT_AUTH_ISSUER: c.issuer, OPENSIGHT_AUTH_AUDIENCE: c.audience,
    OPENSIGHT_AUTH_KEY_ID: c.keyId, OPENSIGHT_AUTH_SIGNING_KEY: c.signingKey.toString('base64'), OPENSIGHT_AUTH_ENCRYPTION_KEY: c.encryptionKey.toString('base64'),
    OPENSIGHT_OPERATOR_KEY: c.operatorKey.toString('base64'), OPENSIGHT_SESSION_SECONDS: String(c.sessionSeconds), OPENSIGHT_INVITATION_SECONDS: String(c.invitationSeconds),
    OPENSIGHT_SOURCE_ENDPOINTS: JSON.stringify([{ id: 'reference', host: 'localhost', port: 5433, database: 'opensight', tls: false }]) };
  const usage = new HostedUsage(f.db, { defaults: { apiCalls: 100, computeAttempts: 10, storageBytes: 1000000, egressBytes: 10000000 }, tenants: {} }, f.clock);
  const server = await createHostedApiServer({ membershipDatabase: f.db, tenantDatabase: f.db, security: { authenticate: f.auth.authenticate }, builtinAuth: f.auth, env, clock: f.clock,
    invocation: { signal: new AbortController().signal, usage,
      compose: (metadata, budgets) => {
        const data = new HostedData(new HostedSources(metadata, f.config.encryptionKey.toString('base64'), []), undefined, budgets);
        return { data: new HostedDataRoutes(data, undefined, async (_request, _context, status, body) => ({ status, body })), embedContent: new EmbedContent(data), allows: serverlessDataPath, capabilities: {},
          v1: context => new DurableV1(f.db, metadata, context, 'test', {}, 'sqlite'), route: async () => false, finish: async () => {} };
      } } });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const bridgeCall = requestId => assertMcpCharge(f, async () => {
    const raw = await dispatchRuntimeRequest(server, { method: 'POST', path: '/api/mcp', peer: '127.0.0.1', requestTime: f.clock(),
      headers: { host: new URL(c.origin).host, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25', authorization: `Bearer ${grant.access_token}` },
      body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: requestId, method: 'tools/call', params: { name: 'query_dashboard_visual', arguments: args } })) }, new AbortController().signal);
    const delivered = Buffer.from(raw.body, raw.isBase64Encoded ? 'base64' : 'utf8');
    return { ...raw, json: JSON.parse(delivered.toString()), bodyBytes: delivered.length };
  }, { compute: true });
  const output = t.mock.method(HostedDataRoutes.prototype, 'output', async () => ({ status: 200, body: { rows: [{ value: 'x'.repeat(500 * 1024) }] } }));
  const fits = await bridgeCall(41);
  assert.equal(fits.statusCode, 200, JSON.stringify(fits.json)); assert.equal(fits.json.id, 41);
  assert.equal(fits.json.result.isError, undefined, JSON.stringify(fits.json.result).slice(0, 200));
  assert.equal(fits.json.result.structuredContent.rows[0].value.length, 500 * 1024);
  // ~800 KiB of JSON passes the 1 MiB inner check but doubles past the gateway
  // budget: the caller gets the named tool error, not a transport 413.
  output.mock.mockImplementation(async () => ({ status: 200, body: { rows: [{ value: 'x'.repeat(800 * 1024) }] } }));
  const over = await bridgeCall(42);
  assert.equal(over.statusCode, 200, JSON.stringify(over.json).slice(0, 200)); assert.equal(over.json.id, 42); assertSizeError(over.json.result);
  // Escaping-heavy text: 300 KiB of backslashes fits pre-escaping at every
  // inner layer but inflates past the budget in the final serialization.
  output.mock.mockImplementation(async () => ({ status: 200, body: { rows: [{ value: '\\'.repeat(300 * 1024) }] } }));
  const escaped = await bridgeCall(43);
  assert.equal(escaped.statusCode, 200, JSON.stringify(escaped.json).slice(0, 200)); assert.equal(escaped.json.id, 43); assertSizeError(escaped.json.result);
  // The plain-text control with the same parsed length fits and succeeds.
  output.mock.mockImplementation(async () => ({ status: 200, body: { rows: [{ value: 'x'.repeat(300 * 1024) }] } }));
  const plain = await bridgeCall(44);
  assert.equal(plain.statusCode, 200); assert.equal(plain.json.id, 44);
  assert.equal(plain.json.result.isError, undefined, JSON.stringify(plain.json.result).slice(0, 200));
  assert.equal(plain.json.result.structuredContent.rows[0].value.length, 300 * 1024);
});

test('MCP gateway budget measures base64 binary results on their final representation (#375)', async () => {
  // No v1 tool route returns binary today (the API always sends JSON), so the
  // binary branch is exercised through the real MCP HTTP layer with only the
  // network fetch stubbed — its designed seam — and the exact budget helper
  // serveMcp applies to the serialized response.
  const call = async size => {
    const request = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'list_datasets', arguments: {} } };
    const response = await handleMcpHttp(new Request('https://opensight.example/api/mcp', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25' },
      body: JSON.stringify(request) }), { baseUrl: 'https://opensight.example/api/v1', scopes: mcpScopes,
      credentials: { accessToken: async () => 'synthetic-token', invalidate() {}, containsSecret: () => false },
      fetch: async () => new Response(Buffer.alloc(size, 7), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } }) });
    return { request: Buffer.from(JSON.stringify(request)), body: Buffer.from(await response.arrayBuffer()) };
  };
  const over = await call(800 * 1024);
  assert.equal(mcpGatewayFits(over.body.length, {}), false, String(over.body.length));
  const budgeted = applyMcpGatewayBudget(over.request, over.body);
  assert.equal(budgeted.replaced, true);
  const parsed = JSON.parse(budgeted.body.toString('utf8'));
  assert.equal(parsed.id, 7); assertSizeError(parsed.result);
  const fits = await call(400 * 1024);
  assert.equal(mcpGatewayFits(fits.body.length, {}), true, String(fits.body.length));
  assert.deepEqual(applyMcpGatewayBudget(fits.request, fits.body), { body: fits.body, replaced: false });
  // Non-result and unidentified bodies are never rewritten.
  const notification = Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  assert.equal(applyMcpGatewayBudget(notification, over.body).replaced, false);
});

test('MCP gateway budget only rewrites the identified result for this request (#375)', async () => {
  const request = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'list_datasets', arguments: {} } }));
  const oversize = (id, meta) => Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }),
    result: { structuredContent: { pad: 'x'.repeat(2 * 1024 * 1024) }, content: [], ...(meta ? { _meta: meta } : {}) } }));
  // The original result's response headers survive in the replacement _meta.
  const replaced = applyMcpGatewayBudget(request, oversize(9, { status: 200, headers: { 'Content-Type': 'application/json' } }));
  assert.equal(replaced.replaced, true);
  const parsed = JSON.parse(replaced.body.toString('utf8'));
  assert.equal(parsed.id, 9); assertSizeError(parsed.result);
  assert.deepEqual(parsed.result._meta.headers, { 'Content-Type': 'application/json' });
  // A BOM-prefixed request body still yields its request ID.
  const bom = applyMcpGatewayBudget(Buffer.concat([Buffer.from('\uFEFF'), request]), oversize(9));
  assert.equal(bom.replaced, true); assert.equal(JSON.parse(bom.body.toString('utf8')).id, 9);
  // A response for a different ID, or with no ID, is not this request's result.
  assert.equal(applyMcpGatewayBudget(request, oversize(8)).replaced, false);
  assert.equal(applyMcpGatewayBudget(request, oversize(undefined)).replaced, false);
});
