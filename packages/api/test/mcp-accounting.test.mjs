import test from 'node:test';
import assert from 'node:assert/strict';
import { assertMcpCharge, mcpFixture, readScope, usageEvents } from './mcp-helpers.mjs';

const limits = overrides => ({ OPENSIGHT_ENTITLEMENTS: JSON.stringify({
  defaults: { apiCalls: 10, computeAttempts: 10, storageBytes: 1000000, egressBytes: 1000000, ...overrides }, tenants: {},
}) });

test('MCP discovery at exhausted API quota records a denial and releases its egress reservation', async t => {
  const f = await mcpFixture(t, limits({ apiCalls: 0 })), grant = await f.grant(readScope);
  const result = await f.rpc(grant.access_token, 'tools/list');
  assert.equal(result.status, 429);
  assert.equal(result.body.errorCode, 'USAGE_LIMIT_EXCEEDED');
  assert.equal('result' in result.body, false);
  assert.deepEqual(await usageEvents(f), [['apiCalls', 'denied', 1]]);
  assert.deepEqual(await f.db.transaction(c => c.query('SELECT id FROM h8_egress_reservations')), []);
});

test('MCP discovery at exhausted egress quota stops before API-call admission', async t => {
  const f = await mcpFixture(t, limits({ egressBytes: 0 })), grant = await f.grant(readScope);
  const result = await f.rpc(grant.access_token, 'tools/list');
  assert.equal(result.status, 429);
  assert.equal(result.body.errorCode, 'USAGE_LIMIT_EXCEEDED');
  assert.equal('result' in result.body, false);
  assert.deepEqual(await usageEvents(f), []);
});

test('MCP initialize, discovery, ping and notifications each settle the bytes delivered', async t => {
  const f = await mcpFixture(t, limits({})), grant = await f.grant(readScope);
  const call = (method, params) => assertMcpCharge(f, () => f.rpc(grant.access_token, method, params));
  const init = await call('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'usage-test', version: '1' } });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.protocolVersion, '2025-11-25');
  const notification = await assertMcpCharge(f, () => f.http('/api/mcp', {
    method: 'POST', token: grant.access_token, headers: { Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25' },
    body: { jsonrpc: '2.0', method: 'notifications/initialized' },
  }));
  assert.equal(notification.status, 202);
  assert.equal(notification.bodyBytes, 0);
  const discovery = await call('tools/list');
  assert.equal(discovery.status, 200);
  assert.ok(discovery.body.result.tools.some(tool => tool.name === 'run_dataset_query'));
  const ping = await call('ping');
  assert.equal(ping.status, 200);
  assert.deepEqual(ping.body.result, {});
});

test('MCP authentication failures leave API and egress usage empty', async t => {
  const f = await mcpFixture(t, limits({}));
  for (const token of [undefined, f.token()]) {
    const result = await f.rpc(token, 'tools/list');
    assert.equal(result.status, 401);
    assert.equal(result.body.errorCode, 'AUTHENTICATION_FAILED');
    assert.match(result.headers['www-authenticate'], /oauth-protected-resource/);
  }
  assert.deepEqual(await usageEvents(f), []);
});
