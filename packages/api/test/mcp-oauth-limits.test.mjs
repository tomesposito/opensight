import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mcpFixture, allScopes, readScope } from './mcp-helpers.mjs';
import { serving } from './v1-helpers.mjs';
import { digest } from '../dist/auth-crypto.js';

// A second hosted server over a query-recording database. UPDATEs against
// the grant, tenant, and signing-key rows are the shared authentication
// locks the token path takes; the recording connection sees every lock the
// OAuth store acquires, so tests can assert an over-limit request took none.
async function recordingServer(t, f) {
  const locks = [];
  const recording = {
    dialect: f.db.dialect, durable: f.db.durable,
    transaction: (work, scope) => f.db.transaction(async c => work({
      query: (sql, values) => { if (/^UPDATE (h2_mcp_grants|h1_tenants|h2_keys)\b/.test(sql)) locks.push(sql); return c.query(sql, values); },
    }), scope),
    close: async () => {},
  };
  const http = await serving(t, f, {}, { clock: f.clock, membershipDatabase: recording, tenantDatabase: recording });
  const form = (path, body) => http(path, { method: 'POST', rawBody: new URLSearchParams(body).toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  return { form, locks };
}

const refresh = (f, g, overrides = {}) => f.form('/api/mcp/oauth/token', { grant_type: 'refresh_token', client_id: g.client.client_id, refresh_token: g.refresh_token, ...overrides });
const revoke = (f, g, token = g.refresh_token) => f.form('/api/mcp/oauth/revoke', { client_id: g.client.client_id, token });
const attempts = f => f.db.transaction(c => c.query('SELECT * FROM h2_attempts ORDER BY bucket'));
const limited = result => {
  assert.equal(result.status, 429, JSON.stringify(result.body));
  assert.equal(result.body.error, 'temporarily_unavailable'); assert.equal(result.headers['retry-after'], '900');
};

test('independent connections on one public client and IP exchange, refresh and revoke without consuming login budgets', async t => {
  const f = await mcpFixture(t), before = await attempts(f), client = await f.register(), grants = [];
  for (let i = 0; i < 12; i++) grants.push(await f.grant(allScopes, undefined, client));
  for (const g of grants) {
    const next = await refresh(f, g); assert.equal(next.status, 200, JSON.stringify(next.body));
    assert.equal((await revoke(f, g, next.body.refresh_token)).status, 200);
    assert.equal((await f.rpc(next.body.access_token, 'tools/list')).status, 401);
  }
  const after = await attempts(f);
  for (const row of before) assert.deepEqual(after.find(r => r.bucket === row.bucket), row);
  // The interactive principal still gets its full independent allowance.
  for (let i = 0; i < 10; i++) await f.auth.limit('interactive-independent', '127.0.0.1');
});

test('connection limits persist across rotation and restart, recover after the window, and do not block revocation', async t => {
  const f = await mcpFixture(t), g = await f.grant(); let current = g;
  for (let i = 0; i < 9; i++) {
    const next = await refresh(f, current); assert.equal(next.status, 200); current = { ...g, ...next.body };
  }
  const http = await serving(t, f, {}, { clock: f.clock });
  const restarted = { form: (path, body) => http(path, { method: 'POST', rawBody: new URLSearchParams(body).toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }) };
  limited(await refresh(restarted, current));
  const other = await f.grant(); assert.equal((await refresh(f, other)).status, 200);
  assert.equal((await revoke(f, other)).status, 200);
  f.advance(900001);
  const next = await refresh(restarted, current); assert.equal(next.status, 200);
  assert.equal((await revoke(f, current, next.body.refresh_token)).status, 200);
  assert.equal((await f.rpc(next.body.access_token, 'tools/list')).status, 401);
});

test('replay revokes the family even when the connection token budget is exhausted', async t => {
  const f = await mcpFixture(t), g = await f.grant(); let current = g;
  for (let i = 0; i < 9; i++) {
    const next = await refresh(f, current, { scope: readScope }); assert.equal(next.status, 200); current = { ...g, ...next.body };
  }
  limited(await refresh(f, g, { scope: allScopes }));
  assert.equal((await f.rpc(current.access_token, 'tools/list')).status, 401);
  assert.equal((await refresh(f, current)).body.error, 'invalid_grant');
});

test('unknown credentials and forged client IDs are throttled separately from valid connections and revoke', async t => {
  const f = await mcpFixture(t), g = await f.grant();
  for (let i = 0; i < 50; i++) {
    const bad = await refresh(f, g, { client_id: `invented_${i}`, refresh_token: randomBytes(32).toString('base64url') });
    assert.equal(bad.status, 400);
  }
  limited(await refresh(f, g, { refresh_token: 'unknown' }));
  // Possession and client binding, rather than an attacker-selected ID or IP, select the valid budget.
  const next = await refresh(f, g); assert.equal(next.status, 200);
  for (let i = 0; i < 50; i++) assert.equal((await revoke(f, g, `unknown_${i}`)).status, 200);
  limited(await revoke(f, g, 'unknown_over_limit'));
  assert.equal((await revoke(f, g, next.body.refresh_token)).status, 200);
  assert.equal((await f.rpc(next.body.access_token, 'tools/list')).status, 401);
});

test('over-limit unbound token traffic takes no authentication locks, grows no peer bucket, and leaves valid connections working', async t => {
  const f = await mcpFixture(t), g = await f.grant();
  const { form, locks } = await recordingServer(t, f);
  // Seed the global unbound bucket at its limit; the next unbound attempt crosses it.
  await f.db.transaction(c => c.query('INSERT INTO h2_attempts VALUES (?,?,?)', [digest('mcp:token:unknown:global'), f.clock(), 200]));
  const before = await attempts(f); locks.length = 0;
  limited(await form('/api/mcp/oauth/token', { grant_type: 'refresh_token', client_id: 'invented', refresh_token: 'unknown' }));
  // The request was rejected by the budget alone: no lock-taking UPDATE
  // reached the OAuth store, and no peer bucket was created or grown.
  assert.deepEqual(locks, []);
  const after = await attempts(f);
  assert.equal(after.length, before.length);
  assert.equal(after.some(r => r.bucket === digest('mcp:token:unknown:peer:127.0.0.1')), false);
  // Control: an independent valid connection still exchanges on the same
  // server, and its exchange does take the grant lock.
  const next = await form('/api/mcp/oauth/token', { grant_type: 'refresh_token', client_id: g.client.client_id, refresh_token: g.refresh_token });
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.ok(locks.some(sql => sql.includes('h2_mcp_grants')), JSON.stringify(locks));
});

test('a fresh credential over the bound token budget mints nothing and revokes nothing, while replay still revokes', async t => {
  const f = await mcpFixture(t), g = await f.grant(); let current = g;
  for (let i = 0; i < 9; i++) {
    const next = await refresh(f, current); assert.equal(next.status, 200, JSON.stringify(next.body)); current = { ...g, ...next.body };
  }
  limited(await refresh(f, current));
  // The throttled attempt neither consumed the fresh token nor revoked the
  // family: the current access token still works, and the same refresh
  // token exchanges once the window passes.
  assert.equal((await f.rpc(current.access_token, 'tools/list')).status, 200);
  // Replay of the consumed original token still retires the family, even
  // over the exhausted budget (#373).
  limited(await refresh(f, g));
  assert.equal((await f.rpc(current.access_token, 'tools/list')).status, 401);
});

test('bad scope attempts count against the bound connection without consuming its refresh token', async t => {
  const f = await mcpFixture(t), g = await f.grant(readScope);
  for (let i = 0; i < 9; i++) assert.equal((await refresh(f, g, { scope: allScopes })).body.error, 'invalid_scope');
  limited(await refresh(f, g));
  assert.equal((await f.rpc(g.access_token, 'tools/list')).status, 200);
  // A saturated token budget must not prevent the member from revoking this connection.
  assert.equal((await revoke(f, g)).status, 200);
  assert.equal((await f.rpc(g.access_token, 'tools/list')).status, 401);
});
