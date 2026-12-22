import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { assertMcpCharge, mcpFixture, readScope, usageEvents } from './mcp-helpers.mjs';
import { decode32 } from './hosted-helpers.mjs';
import { upload } from './source-helpers.mjs';
import { totp } from '../dist/auth-crypto.js';
import { providerAdapters } from '../dist/ai-providers.js';
import { TenantMetadata } from '../dist/metadata.js';
import { RetryStore } from '../dist/retry-store.js';
const query = { dimensions: [{ fieldId: 'region', columnName: 'region' }], measures: [{ fieldId: 'total', columnName: 'amount', aggregation: 'SUM' }], filters: [] };
const analysis = { analysisId: 'mcp-draft', name: 'MCP draft', definition: { dataSetIdentifierDeclarations: [], sheets: [], calculatedFields: [], filterGroups: [] }, datasetBindings: {} };
function error(result, code, status) { assert.equal(result.isError, true, JSON.stringify(result)); assert.equal(result.structuredContent.errorCode, code); if (status) assert.equal(result._meta.status, status); assert.equal('rows' in result.structuredContent, false); }
async function dataset(f, id = 'sales', input = upload()) {
  const source = await f.http('/api/uploads', { method: 'POST', token: f.token(), body: input }); assert.equal(source.status, 201, JSON.stringify(source.body)); await f.renew();
  const prep = await f.http(`/api/datasets/${id}/prep`, { method: 'PUT', token: f.token(), body: { name: id, pipeline: { version: 1, input: source.body.id, steps: [] }, expectedVersion: 0 } }); assert.equal(prep.status, 200, JSON.stringify(prep.body)); await f.renew(); return source.body;
}
async function member(f, role = 'reader') {
  const email = 'other@example.test', password = randomBytes(24).toString('base64');
  await f.provisioning.inviteMember('oauth-other', f.tenant.tenantId, { email, name: 'Other member', role });
  const invitation = f.mail.messages.at(-1).html.match(/<code>([^<]+)<\/code>/)[1];
  const enrollment = await f.auth.enroll(invitation, password, 'local'), secret = decode32(enrollment.secret);
  const code = () => totp(secret, Math.floor(f.clock() / 30000));
  await f.auth.accept(invitation, password, code(), 'local'); f.advance();
  const session = await f.auth.login(email, password, code(), f.tenant.tenantId, 'local'); f.advance(); return session;
}

test('J10 HTTP: SDK client discovers 60 tools and executes a real read using a dynamically issued OAuth token', async t => {
  const f = await mcpFixture(t); await dataset(f); const g = await f.grant();
  const client = new Client({ name: 'local-connector-proof', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(`${f.config.origin}/api/mcp`), { requestInit: { headers: { Authorization: `Bearer ${g.access_token}` } }, fetch: async (url, init) => {
    assert.equal(new URL(url).origin, f.config.origin);
    const r = await f.http(new URL(url).pathname, { method: init?.method ?? 'GET', headers: Object.fromEntries(new Headers(init?.headers)), rawBody: typeof init?.body === 'string' ? init.body : undefined });
    return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status, headers: r.headers });
  } });
  await client.connect(transport); t.after(() => client.close());
  assert.equal((await client.listTools()).tools.length, 60);
  const result = await client.callTool({ name: 'run_dataset_query', arguments: { id: 'sales', query } });
  assert.deepEqual(result.structuredContent.rows, [{ region: 'east', total: 40 }, { region: 'west', total: 20 }]);
});
test('J10 HTTP: query PII stop, CLS, forged principals and current policy checks retain the v1 boundary', async t => {
  const f = await mcpFixture(t), source = await dataset(f); const g = await f.grant(readScope);
  const args = { id: 'sales', query, idempotencyKey: 'read-once' };
  assert.equal((await f.call(g.access_token, 'run_dataset_query', args)).isError, undefined);
  error(await f.call(g.access_token, 'run_dataset_query', { ...args, query: { ...query, userId: 'someone-else' } }), 'FORGED_PRINCIPAL');
  error(await f.call(g.access_token, 'run_dataset_query', { id: 'sales', query: { ...query, dimensions: [{ fieldId: 'private', columnName: 'person@example.test' }] } }), 'AI_FIELD_NAME_PII', 400);
  await dataset(f, 'pii', { ...upload(), base64: Buffer.from('region,amount,person@example.test\neast,10,private\n').toString('base64') });
  const stop = await f.call(g.access_token, 'run_dataset_query', { id: 'pii', query }); error(stop, 'AI_FIELD_NAME_PII', 400); assert.ok(!JSON.stringify(stop).includes('person@example.test'));
  const changed = await f.http(`/api/sources/${source.id}/bind`, { method: 'POST', token: f.token(), body: { expectedVersion: 1, policy: { rowLevel: false, rowRules: [], protectedColumns: ['amount'], columnGrants: [] } } }); assert.equal(changed.status, 200); await f.renew();
  const denied = await f.call(g.access_token, 'run_dataset_query', args);
  assert.equal(denied.isError, true); assert.equal('rows' in denied.structuredContent, false);
  const direct = await f.http('/api/v1/datasets/sales/query', { method: 'POST', token: f.token(), body: query });
  assert.equal(denied.structuredContent.errorCode, direct.body.errorCode);
});
test('J10 HTTP: discovery stops sensitive field names before either MCP representation is built (#370)', async t => {
  const f = await mcpFixture(t); await dataset(f);
  await dataset(f, 'pii', { ...upload(), base64: Buffer.from('region,amount,person@example.test\neast,10,private\n').toString('base64') });
  const identity = await f.auth.verify(f.token());
  const created = await f.http('/api/v1/metrics', { method: 'POST', token: f.token(), body: { id: 'pii-metric', dataset: { kind: 'prepared-dataset', id: 'sales', ownerId: identity.userId },
    definition: { name: 'person@example.test', expression: 'sum({amount})', defaultAggregation: 'SUM', format: { style: 'number', decimalPlaces: 2 }, description: '', synonyms: [] } } });
  assert.equal(created.status, 201, JSON.stringify(created.body)); await f.renew();
  const g = await f.grant(readScope);
  // Control: the clean dataset describes through the same transport.
  assert.equal((await f.call(g.access_token, 'describe_dataset', { id: 'sales' })).isError, undefined);
  for (const [name, args] of [['describe_dataset', { id: 'pii' }], ['list_metrics', {}], ['describe_metric', { id: 'pii-metric' }]]) {
    const stop = await f.call(g.access_token, name, args);
    error(stop, 'AI_FIELD_NAME_PII', 400);
    assert.ok(!JSON.stringify(stop).includes('person@example.test'), name);
  }
});
test('J10 HTTP: resolved dataset metrics are guarded on execution and replay of a historical receipt (#425)', async t => {
  const f = await mcpFixture(t); await dataset(f);
  const pii = 'person@example.test', identity = await f.auth.verify(f.token());
  const definition = { name: 'Sales total', expression: 'sum({amount})', defaultAggregation: 'SUM', format: { style: 'number', decimalPlaces: 2 }, description: '', synonyms: ['turnover'] };
  const write = async (path, method, body, status, version) => {
    const result = await f.http(path, { token: f.token(), method, body, headers: version ? { 'If-Match': `"${version}"` } : {} });
    assert.equal(result.status, status, JSON.stringify(result.body));
  };
  const metrics = '/api/v1/metrics';
  await write(metrics, 'POST', { id: 'net', dataset: { kind: 'prepared-dataset', id: 'sales', ownerId: identity.userId }, definition }, 201);
  await write(`${metrics}/net/publish`, 'POST', {}, 200, 1);
  const g = await f.grant(readScope);
  const run = idempotencyKey => f.call(g.access_token, 'run_dataset_query', { id: 'sales', idempotencyKey,
    query: { dimensions: [], measures: [{ fieldId: 'total', columnName: '__metric_net', aggregation: 'SUM' }], filters: [] } });
  const stopped = result => { error(result, 'AI_FIELD_NAME_PII', 400); assert.ok(!JSON.stringify(result).includes(pii)); };
  const reserve = t.mock.method(RetryStore.prototype, 'reserve');
  const clean = await run('legacy');
  assert.equal(clean.isError, undefined, JSON.stringify(clean));
  assert.deepEqual(clean.structuredContent.metrics, [{ ...definition, id: 'net', version: 2 }]);
  assert.deepEqual((await run('legacy')).structuredContent, clean.structuredContent);

  // Replace the stored response while keeping its real request fingerprint
  // and revision scope. The live metric and the caller's query stay clean.
  const { this: store, arguments: [tenant, key] } = reserve.mock.calls[0];
  const receipt = store.get(key);
  for (const field of [{ name: pii }, { synonyms: [pii] }, { expression: `sum({${pii}})` }]) {
    const legacy = structuredClone(receipt);
    Object.assign(legacy.body.metrics[0], field);
    store.set(tenant, key, legacy);
    stopped(await run('legacy'));
  }
  await write(`${metrics}/net`, 'PUT', { definition: { ...definition, name: pii } }, 200, 2);
  await write(`${metrics}/net/publish`, 'POST', {}, 200, 3);
  stopped(await run());
  stopped(await run('first-execution'));
});

test('J10 HTTP: historical analysis fields are guarded on describe while list and delete remain available (#425)', async t => {
  const f = await mcpFixture(t); await dataset(f);
  const pii = 'person@example.test', id = 'historical', name = 'Weekly sales';
  const identity = await f.auth.verify(f.token()), metadata = new TenantMetadata(f.db, f.db);
  const grant = await f.grant();
  const call = (tool, args) => f.call(grant.access_token, tool, args);
  let version = 0;
  // Seed the stored wire format directly to represent an analysis saved before the write guard.
  const store = async ({ columnName = 'amount', calcName = 'double', expression = '{amount} * 2' } = {}) => {
    const field = { FieldId: 'value', Column: { DataSetIdentifier: 'sales', ColumnName: columnName },
      AggregationFunction: { SimpleNumericalAggregation: 'SUM' } };
    const Definition = {
      DataSetIdentifierDeclarations: [{ Identifier: 'sales', DataSetArn: 'urn:synthetic:sales' }],
      CalculatedFields: [{ Name: calcName, DataSetIdentifier: 'sales', Expression: expression }],
      Sheets: [{ SheetId: 'weekly', Visuals: [{ KPIVisual: { VisualId: 'v',
        ChartConfiguration: { FieldWells: { Values: [{ NumericalMeasureField: field }] } } } }] }],
    };
    const context = await metadata.authenticate(null, async () => identity);
    await metadata.put(context, { kind: 'analysis', id }, { definition: { AnalysisId: id, Name: name, Definition }, folderId: null,
      datasets: [{ kind: 'prepared-dataset', id: 'sales', ownerId: identity.userId }] }, version);
    version++;
    return Definition;
  };
  const clean = await store();
  assert.deepEqual((await call('describe_analysis', { id })).structuredContent.Definition, clean);
  for (const fields of [{ columnName: pii }, { expression: `{${pii}} * 2` }, { calcName: pii }]) {
    await store(fields);
    const result = await call('describe_analysis', { id });
    error(result, 'AI_FIELD_NAME_PII', 400);
    assert.ok(!JSON.stringify(result).includes(pii));
  }
  const list = await call('list_analyses');
  assert.deepEqual(list.structuredContent.items.find(item => item.id === id), { kind: 'analysis', id, name });
  assert.ok(!JSON.stringify(list).includes(pii));
  const removed = await call('delete_analysis', { id, ifMatch: `"${version}"` });
  assert.deepEqual(removed.structuredContent, { id, removed: true });
});

test('J10 HTTP: member roles, cross-owner/tenant isolation and action history attribution survive the transport', async t => {
  const f = await mcpFixture(t); await dataset(f); const other = await member(f); await f.renew();
  const g = await f.grant(), reader = await f.grant(undefined, other.token);
  error(await f.call(reader.access_token, 'create_analysis', { body: analysis }), 'SOURCE_ACCESS_DENIED', 403);
  const own = await f.call(g.access_token, 'create_analysis', { body: analysis, idempotencyKey: 'draft-once' }); assert.equal(own.isError, undefined, JSON.stringify(own));
  const identity = await f.auth.verify(f.token());
  const history = await f.call(g.access_token, 'list_workspace_action_history', { limit: 200 });
  const entry = history.structuredContent.items.find(row => row.action === 'create_analysis' && row.detail.status === 201);
  assert.equal(entry.actor, identity.userId); assert.equal(entry.tenantId, f.tenant.tenantId);
  assert.ok(!JSON.stringify(history).includes(g.access_token));
  const list = await f.browser('/api/mcp/connections'); const ownerConnection = list.body.connections.find(c => !c.revoked);
  assert.equal((await f.browser('/api/mcp/connections', { id: ownerConnection.id }, other.token)).status, 404);
  assert.equal((await f.browser('/api/mcp/connections', undefined, other.token)).body.connections.length, 1);
  const second = await f.provisioning.provision('oauth-second-tenant', { ...f.input, name: 'Other workspace', displayName: 'Other workspace' });
  const invitation = f.mail.messages.at(-1).html.match(/<code>([^<]+)<\/code>/)[1];
  await f.auth.accept(invitation, f.password, f.code(), 'local'); f.advance();
  const session = await f.auth.login(f.email, f.password, f.code(), second.tenantId, 'local'); f.advance();
  const foreign = await f.grant(readScope, session.token);
  error(await f.call(foreign.access_token, 'run_dataset_query', { id: 'sales', query, idempotencyKey: 'draft-once' }), 'RESOURCE_NOT_FOUND', 404);
  assert.ok((await f.call(foreign.access_token, 'list_workspace_action_history')).structuredContent.items.every(row => row.tenantId === second.tenantId));
  const metadata = new TenantMetadata(f.db, f.db), context = await metadata.authenticate(null, async () => identity), user = await metadata.get(context, { kind: 'user', id: identity.userId });
  await metadata.put(context, { kind: 'user', id: identity.userId }, { ...user.body, role: 'reader' }, user.version);
  error(await f.call(g.access_token, 'create_analysis', { body: { ...analysis, analysisId: 'role-denied' } }), 'SOURCE_ACCESS_DENIED', 403);
});
test('#465 direct and MCP queries and refreshes each spend one attempt and settle the full response once', async t => {
  const f = await mcpFixture(t, { OPENSIGHT_ENTITLEMENTS: JSON.stringify({ defaults: { apiCalls: 10000, storageBytes: 10000000, computeAttempts: 3, egressBytes: 1000000 }, tenants: {} }) });
  await dataset(f);
  const g = await f.grant();
  // Direct v1 traffic with the same OAuth credential still pays its own API and egress charges.
  const before = (await usageEvents(f)).length;
  const direct = await f.http('/api/v1/datasets/sales/query', { method: 'POST', token: g.access_token, body: query,
    headers: { 'X-MCP-Internal': 'true' } });
  assert.equal(direct.status, 200);
  assert.deepEqual((await usageEvents(f)).slice(before), [['apiCalls', 'admitted', 1], ['computeAttempts', 'admitted', 1], ['egressBytes', 'admitted', direct.bodyBytes]]);
  const tool = (name, args) => f.rpc(g.access_token, 'tools/call', { name, arguments: args });
  const read = await assertMcpCharge(f, () => tool('run_dataset_query', { id: 'sales', query }), { compute: true });
  assert.equal(read.status, 200);
  assert.deepEqual(read.body.result.structuredContent.rows, [{ region: 'east', total: 40 }, { region: 'west', total: 20 }]);
  assert.ok(read.bodyBytes > direct.bodyBytes);
  const execution = await f.http('/api/datasets/sales/execution', { method: 'PUT', token: f.token(), body: { mode: 'BLAZE', intervalMinutes: null, expectedVersion: 1 } }); assert.equal(execution.status, 200); await f.renew();
  const refresh = await assertMcpCharge(f, () => tool('refresh_dataset', { id: 'sales', idempotencyKey: 'refresh-first' }), { compute: true });
  assert.equal(refresh.status, 200);
  assert.equal(refresh.body.result.isError, undefined);
  const duplicate = await assertMcpCharge(f, () => tool('refresh_dataset', { id: 'sales', idempotencyKey: 'refresh-first' }));
  assert.deepEqual(duplicate.body.result.structuredContent, refresh.body.result.structuredContent);
  error(await f.call(g.access_token, 'refresh_dataset', { id: 'sales', idempotencyKey: 'refresh-second' }), 'USAGE_LIMIT_EXCEEDED', 429);
});
test('J10 HTTP: AI spend cap stops the next provider call, even under read scope', async t => {
  const provider = t.mock.method(Object.getPrototypeOf(providerAdapters().stub), 'complete');
  const f = await mcpFixture(t, { OPENSIGHT_AI_MANAGED: 'stub', NODE_ENV: 'test', OPENSIGHT_AI_TEST_STUB: '1', OPENSIGHT_ENTITLEMENTS: JSON.stringify({ defaults: { apiCalls: 10000, storageBytes: 10000000, computeAttempts: 100, aiCallsPerMonth: 10, aiSpendCapCents: 12, aiCostCentsPerMillionTokens: 1000000 }, tenants: {} }) });
  await dataset(f, 'sales', { ...upload(), base64: Buffer.from('region,revenue\neast,17\nwest,23\n').toString('base64') });
  assert.equal((await f.http('/api/admin/ai', { method: 'POST', token: f.token(), body: { mode: 'managed' } })).status, 200);
  await f.renew();
  const g = await f.grant(readScope), args = { body: { question: 'sum revenue by region', datasetId: 'sales' } };
  const first = await f.call(g.access_token, 'ask_question', args); assert.equal(first.isError, undefined, JSON.stringify(first)); assert.equal(provider.mock.callCount(), 1);
  error(await f.call(g.access_token, 'ask_question', args), 'AI_SPEND_CAP_EXCEEDED', 429); assert.equal(provider.mock.callCount(), 1);
});
test('HTTP and direct REST consume the same v1 rate limit', async t => {
  const f = await mcpFixture(t, { OPENSIGHT_V1_RATE_LIMIT_PER_MINUTE: '1' }), g = await f.grant(readScope);
  assert.equal((await f.http('/api/v1/datasets', { token: f.token() })).status, 200);
  error(await f.call(g.access_token, 'list_datasets'), 'RATE_LIMIT_EXCEEDED', 429);
});

test('J10 HTTP: another author cannot read the delegating member’s private dataset or replay its result', async t => {
  const f = await mcpFixture(t); await dataset(f); const other = await member(f, 'author_ai'); await f.renew();
  const own = await f.grant(readScope), foreign = await f.grant(readScope, other.token), args = { id: 'sales', query, idempotencyKey: 'private-result' };
  assert.equal((await f.call(own.access_token, 'run_dataset_query', args)).isError, undefined);
  error(await f.call(foreign.access_token, 'run_dataset_query', args), 'RESOURCE_NOT_FOUND', 404);
});
