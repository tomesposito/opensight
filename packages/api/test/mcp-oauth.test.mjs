import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mcpFixture, readScope, writeScope, allScopes } from './mcp-helpers.mjs';
import { HostedAuth } from '../dist/hosted-auth.js';
import { digest } from '../dist/auth-crypto.js';
import { readWorkspaceAudit } from '../dist/operator-audit.js';

const refresh = (f, g, overrides = {}) => f.form('/api/mcp/oauth/token', { grant_type: 'refresh_token', client_id: g.client.client_id, refresh_token: g.refresh_token, ...overrides });
test('discovery and standard public-client PKCE flow expose 60 governed tools and one-hour tokens', async t => {
  const f = await mcpFixture(t);
  const challenge = await f.http('/api/mcp', { method: 'POST', body: {} }); assert.equal(challenge.status, 401);
  assert.match(challenge.headers['www-authenticate'], /oauth-protected-resource\/api\/mcp/);
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/api/mcp']) {
    const d = await f.http(path); assert.equal(d.status, 200); assert.equal(d.body.resource, `${f.config.origin}/api/mcp`);
  }
  const metadata = (await f.http('/.well-known/oauth-authorization-server')).body;
  assert.equal(metadata.authorization_endpoint, `${f.config.origin}/?mcp_oauth=1`);
  assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['none']);
  const g = await f.grant(); assert.equal(g.expires_in, 3600); assert.equal(g.token_type, 'Bearer');
  assert.equal((await f.rpc(g.access_token, 'tools/list')).body.result.tools.length, 60);
  assert.equal((await f.call(g.access_token, 'list_datasets')).isError, undefined);
  const rows = await f.db.transaction(c => c.query('SELECT * FROM h2_mcp_tokens'));
  assert.ok(!JSON.stringify(rows).includes(g.access_token)); assert.ok(!JSON.stringify(rows).includes(g.refresh_token));
  const fresh = await HostedAuth.create(f.db, f.config, f.clock); assert.ok((await fresh.mcpAccess(g.access_token)).identity.userId);
  f.advance(3600000); assert.equal((await f.rpc(g.access_token, 'tools/list')).status, 401);
  assert.equal((await refresh(f, g)).status, 200);
});
test('registration/consent refuse unsafe redirects, secrets, PKCE downgrade, forged claims and scope escalation', async t => {
  const f = await mcpFixture(t);
  for (const uri of ['http://remote.example/callback', 'https://u:p@connector.example/cb', 'javascript:alert(1)', 'https://connector.example/cb#x']) {
    assert.equal((await f.http('/api/mcp/register', { method: 'POST', body: { redirect_uris: [uri] } })).status, 400);
  }
  const client = await f.register({ scope: readScope });
  for (const change of [{ redirect_uri: 'https://attacker.example/cb' }, { code_challenge_method: 'plain' }, { resource: 'https://attacker.example/api/mcp' }, { userId: 'admin' }, { scope: allScopes }]) {
    assert.equal((await f.interaction(client, readScope, change)).result.status, 400);
  }
  const i = await f.interaction(client, readScope); assert.equal(i.result.status, 200);
  assert.equal((await f.browser('/api/mcp/oauth/authorize', { id: i.result.body.id, action: 'approve', scope: allScopes })).status, 400);
  const deny = await f.browser('/api/mcp/oauth/authorize', { id: i.result.body.id, action: 'deny' });
  assert.equal(new URL(deny.body.redirect).searchParams.get('error'), 'access_denied');
  assert.equal((await f.browser('/api/mcp/oauth/authorize', { id: i.result.body.id, action: 'deny' })).status, 400);
});
test('code is bound to client, redirect and PKCE; successful replay revokes its connection', async t => {
  const f = await mcpFixture(t), client = await f.register(), other = await f.register(), i = await f.interaction(client);
  const consent = await f.browser('/api/mcp/oauth/authorize', { id: i.result.body.id, action: 'approve', scope: allScopes });
  const p = { grant_type: 'authorization_code', client_id: client.client_id, code: new URL(consent.body.redirect).searchParams.get('code'), redirect_uri: client.redirect_uris[0], code_verifier: i.verifier };
  for (const change of [{ client_id: other.client_id }, { redirect_uri: 'https://attacker.example/cb' }, { code_verifier: randomBytes(32).toString('base64url') }, { resource: 'https://elsewhere.example/api/mcp' }]) assert.equal((await f.form('/api/mcp/oauth/token', { ...p, ...change })).status, 400);
  const exchanged = await f.form('/api/mcp/oauth/token', p); assert.equal(exchanged.status, 200);
  assert.equal((await f.form('/api/mcp/oauth/token', p)).body.error, 'invalid_grant');
  assert.equal((await f.rpc(exchanged.body.access_token, 'tools/list')).status, 401);
});
test('refresh rotates atomically, rejects cross-client use, narrowing persists, and replay kills access and refresh', async t => {
  const f = await mcpFixture(t), g = await f.grant(), other = await f.register();
  assert.equal((await refresh(f, g, { client_id: other.client_id })).status, 400);
  const next = await refresh(f, g, { scope: readScope }); assert.equal(next.status, 200); assert.notEqual(next.body.refresh_token, g.refresh_token);
  assert.equal((await f.call(g.access_token, 'create_analysis')).structuredContent.errorCode, 'MCP_SCOPE_REQUIRED');
  assert.equal((await refresh(f, { ...g, ...next.body }, { scope: allScopes })).body.error, 'invalid_scope');
  assert.equal((await refresh(f, g)).body.error, 'invalid_grant');
  assert.equal((await f.rpc(next.body.access_token, 'tools/list')).status, 401);
  assert.equal((await refresh(f, { ...g, ...next.body })).body.error, 'invalid_grant');
});
test('concurrent refresh has one winner and a committed family revocation', async t => {
  const f = await mcpFixture(t), g = await f.grant();
  const results = await Promise.all([refresh(f, g), refresh(f, g)]); assert.deepEqual(results.map(r => r.status).sort(), [200, 400]);
  assert.equal((await f.rpc(results.find(r => r.status === 200).body.access_token, 'tools/list')).status, 401);
});
for (const kind of ['refresh', 'code']) for (const scope of [allScopes, 'unknown', '']) {
  test(`${kind} replay revokes a narrowed connection before validating scope ${JSON.stringify(scope)}`, async t => {
    const f = await mcpFixture(t), g = await f.grant(), other = await f.register();
    const next = await refresh(f, g, { scope: readScope }); assert.equal(next.status, 200);
    const replay = kind === 'refresh'
      ? { grant_type: 'refresh_token', client_id: g.client.client_id, refresh_token: g.refresh_token }
      : g.exchange;
    // An unbound caller cannot revoke the family, even using a consumed credential.
    assert.equal((await f.form('/api/mcp/oauth/token', { ...replay, client_id: other.client_id, scope })).body.error, 'invalid_grant');
    if (kind === 'code') {
      for (const change of [{ code_verifier: randomBytes(32).toString('base64url') }, { redirect_uri: 'https://attacker.example/cb' }]) {
        assert.equal((await f.form('/api/mcp/oauth/token', { ...replay, ...change, scope })).body.error, 'invalid_grant');
      }
    }
    assert.equal((await f.rpc(next.body.access_token, 'tools/list')).status, 200);
    assert.equal((await f.form('/api/mcp/oauth/token', { ...replay, scope })).body.error, 'invalid_grant');
    const grants = await f.db.transaction(c => c.query('SELECT revoked FROM h2_mcp_grants'));
    assert.equal(Number(grants[0].revoked), 1);
    for (const token of [g.access_token, next.body.access_token]) assert.equal((await f.rpc(token, 'tools/list')).status, 401);
    assert.equal((await refresh(f, { ...g, ...next.body })).body.error, 'invalid_grant');
  });
}
test('read scope and browser/MCP credential separation are enforced for HTTP and direct REST', async t => {
  const f = await mcpFixture(t), g = await f.grant(readScope);
  assert.equal((await f.rpc(f.token(), 'tools/list')).status, 401);
  const list = (await f.rpc(g.access_token, 'tools/list')).body.result.tools;
  assert.ok(!list.some(tool => tool.name === 'create_analysis'));
  assert.equal((await f.call(g.access_token, 'create_analysis')).structuredContent.errorCode, 'MCP_SCOPE_REQUIRED');
  assert.equal((await f.http('/api/v1/analyses', { method: 'POST', token: g.access_token, body: {} })).status, 403);
  for (const path of ['/api/session', '/api/auth/switch', '/api/mcp/connections', '/api/mcp/oauth/authorize']) assert.ok([401, 403].includes((await f.browser(path, {}, g.access_token)).status));
  assert.equal((await f.http('/api/mcp/oauth/authorize', { method: 'POST', token: f.token(), body: {} })).status, 403);
  assert.equal((await f.http('/api/mcp', { method: 'POST', token: g.access_token, body: {}, headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await f.http('/api/mcp', { method: 'POST', token: g.access_token, body: {}, headers: { 'X-User': 'admin' } })).body.errorCode, 'FORGED_PRINCIPAL');
});
test('self-serve and RFC revocation end access and refresh; unknown tokens reveal nothing', async t => {
  const f = await mcpFixture(t), g = await f.grant(), listed = await f.browser('/api/mcp/connections');
  assert.equal(listed.body.connections.length, 1); assert.equal(listed.body.connections[0].clientName, 'Synthetic connector');
  const id = listed.body.connections[0].id;
  assert.equal((await f.browser('/api/mcp/connections', { id })).status, 200);
  assert.equal((await f.rpc(g.access_token, 'tools/list')).status, 401); assert.equal((await refresh(f, g)).body.error, 'invalid_grant');
  const second = await f.grant();
  for (const token of [randomBytes(32).toString('hex'), second.access_token]) assert.equal((await f.form('/api/mcp/oauth/revoke', { client_id: second.client.client_id, token })).status, 200);
  assert.equal((await refresh(f, second)).body.error, 'invalid_grant');
});
test('an authorization code cannot revoke its connection in any state (#372)', async t => {
  const f = await mcpFixture(t);
  const revoke = (client_id, token) => f.form('/api/mcp/oauth/revoke', { client_id, token });
  const grantRevoked = async () => (await f.db.transaction(c => c.query('SELECT revoked FROM h2_mcp_grants'))).some(r => Number(r.revoked)) ? 1 : 0;
  // Fresh code: revocation is a no-op and the code still exchanges.
  const client = await f.register(), i = await f.interaction(client);
  const consent = await f.browser('/api/mcp/oauth/authorize', { id: i.result.body.id, action: 'approve', scope: allScopes });
  const code = new URL(consent.body.redirect).searchParams.get('code');
  assert.equal((await revoke(client.client_id, code)).status, 200);
  assert.equal(await grantRevoked(), 0);
  const exchanged = await f.form('/api/mcp/oauth/token', { grant_type: 'authorization_code', client_id: client.client_id, code, redirect_uri: client.redirect_uris[0], code_verifier: i.verifier });
  assert.equal(exchanged.status, 200);
  // Consumed code: the now-active connection stays intact.
  assert.equal((await revoke(client.client_id, code)).status, 200);
  assert.equal(await grantRevoked(), 0);
  assert.equal((await f.rpc(exchanged.body.access_token, 'tools/list')).status, 200);
  // Expired code: a second connection whose code lapses is likewise untouched.
  const g = await f.grant();
  await f.db.transaction(c => c.query("UPDATE h2_mcp_tokens SET expires_at = 0 WHERE kind = 'code'"));
  assert.equal((await revoke(g.client.client_id, g.exchange.code)).status, 200);
  assert.equal(await grantRevoked(), 0);
  assert.equal((await f.rpc(g.access_token, 'tools/list')).status, 200);
  assert.equal((await refresh(f, g)).status, 200);
  // Expired, never-exchanged code: its grant stays active, and the response is
  // indistinguishable from presenting a wholly unknown token.
  const client2 = await f.register(), i2 = await f.interaction(client2);
  const consent2 = await f.browser('/api/mcp/oauth/authorize', { id: i2.result.body.id, action: 'approve', scope: allScopes });
  const staleCode = new URL(consent2.body.redirect).searchParams.get('code');
  await f.db.transaction(c => c.query("UPDATE h2_mcp_tokens SET expires_at = 0 WHERE kind = 'code' AND consumed = 0"));
  const codeResponse = await revoke(client2.client_id, staleCode);
  const unknownResponse = await revoke(client2.client_id, randomBytes(32).toString('hex'));
  assert.equal(codeResponse.status, 200);
  assert.deepEqual(codeResponse.body, unknownResponse.body);
  assert.equal(await grantRevoked(), 0);
});
test('expired codes/interactions, wrong browser sessions and removed members fail closed', async t => {
  const f = await mcpFixture(t), client = await f.register(), i = await f.interaction(client);
  await f.renew(); assert.equal((await f.browser('/api/mcp/oauth/authorize', { id: i.result.body.id, action: 'approve', scope: allScopes })).status, 400);
  const g = await f.grant();
  await f.db.transaction(c => c.query("UPDATE h2_memberships SET status = 'removed', version = version + 1 WHERE tenant_id = ?", [f.tenant.tenantId]));
  assert.equal((await f.rpc(g.access_token, 'tools/list')).status, 401); assert.equal((await refresh(f, g)).body.error, 'invalid_grant');
});

test('expired interaction and code cannot mint tokens, duplicate form keys and secrets are rejected', async t => {
  const f = await mcpFixture(t), client = await f.register(), i = await f.interaction(client);
  await f.db.transaction(c => c.query('UPDATE h2_mcp_interactions SET expires_at = 0'));
  assert.equal((await f.browser('/api/mcp/oauth/authorize', { id: i.result.body.id, action: 'approve', scope: allScopes })).status, 400);
  const g = await f.grant();
  await f.db.transaction(c => c.query("UPDATE h2_mcp_tokens SET expires_at = 0 WHERE kind = 'code'"));
  assert.equal((await f.form('/api/mcp/oauth/token', g.exchange)).body.error, 'invalid_grant');
  // The replay above presented the consumed code after its 60-second window with
  // the correct binding, so it revokes the whole family it minted (#373): the
  // previously issued access and refresh credentials die with it.
  assert.equal((await f.rpc(g.access_token, 'tools/list')).status, 401);
  assert.equal((await refresh(f, g)).body.error, 'invalid_grant');
  assert.equal((await f.form('/api/mcp/oauth/token', { ...g.exchange, client_secret: 'forbidden' })).body.error, 'invalid_request');
  const duplicate = await f.http('/api/mcp/oauth/token', { method: 'POST', rawBody: 'grant_type=refresh_token&grant_type=authorization_code', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal(duplicate.body.error, 'invalid_request');
});

test('an expired-code replay revokes only after client, redirect and verifier check out (#373)', async t => {
  const f = await mcpFixture(t), g = await f.grant();
  await f.db.transaction(c => c.query("UPDATE h2_mcp_tokens SET expires_at = 0 WHERE kind = 'code'"));
  // Wrong verifier: rejected, and the live family is NOT revoked on an unverified claim.
  assert.equal((await f.form('/api/mcp/oauth/token', { ...g.exchange, code_verifier: 'A'.repeat(43) })).body.error, 'invalid_grant');
  assert.equal((await f.rpc(g.access_token, 'tools/list')).status, 200);
  // Wrong redirect: same — no revocation.
  assert.equal((await f.form('/api/mcp/oauth/token', { ...g.exchange, redirect_uri: 'https://evil.example/cb' })).body.error, 'invalid_grant');
  assert.equal((await f.rpc(g.access_token, 'tools/list')).status, 200);
  // Wrong client: same — no revocation.
  const other = await f.register();
  assert.equal((await f.form('/api/mcp/oauth/token', { ...g.exchange, client_id: other.client_id })).body.error, 'invalid_grant');
  assert.equal((await f.rpc(g.access_token, 'tools/list')).status, 200);
  // Correctly bound replay: invalid_grant AND the family is revoked for its whole lifetime.
  assert.equal((await f.form('/api/mcp/oauth/token', g.exchange)).body.error, 'invalid_grant');
  assert.equal((await f.rpc(g.access_token, 'tools/list')).status, 401);
  assert.equal((await refresh(f, g)).body.error, 'invalid_grant');
});

test('a first exchange after the code deadline mints nothing and revokes nothing (#373)', async t => {
  const f = await mcpFixture(t), client = await f.register(), i = await f.interaction(client);
  const consent = await f.browser('/api/mcp/oauth/authorize', { id: i.result.body.id, action: 'approve', scope: allScopes });
  const p = { grant_type: 'authorization_code', client_id: client.client_id, code: new URL(consent.body.redirect).searchParams.get('code'), redirect_uri: client.redirect_uris[0], code_verifier: i.verifier };
  await f.db.transaction(c => c.query("UPDATE h2_mcp_tokens SET expires_at = 0 WHERE kind = 'code'"));
  assert.equal((await f.form('/api/mcp/oauth/token', p)).body.error, 'invalid_grant');
  const rows = await f.db.transaction(c => c.query('SELECT revoked FROM h2_mcp_grants'));
  assert.equal(rows.length, 1); assert.equal(Number(rows[0].revoked), 0);
  const minted = await f.db.transaction(c => c.query("SELECT COUNT(*) AS n FROM h2_mcp_tokens WHERE kind IN ('access', 'refresh')"));
  assert.equal(Number(minted[0].n), 0);
});

test('a verified code replay during tenant suspension still retires the family (#373)', async t => {
  const f = await mcpFixture(t), g = await f.grant();
  await f.db.transaction(c => c.query("UPDATE h1_tenants SET state = 'suspended' WHERE tenant_id = ?", [f.tenant.tenantId]));
  // Access is already fenced while suspended; the replay must still land its revocation.
  assert.equal((await f.rpc(g.access_token, 'tools/list')).status, 401);
  assert.equal((await f.form('/api/mcp/oauth/token', g.exchange)).body.error, 'invalid_grant');
  await f.db.transaction(c => c.query("UPDATE h1_tenants SET state = 'active' WHERE tenant_id = ?", [f.tenant.tenantId]));
  // After the tenant resumes, the family stays revoked instead of reviving.
  assert.equal((await f.rpc(g.access_token, 'tools/list')).status, 401);
  assert.equal((await refresh(f, g)).body.error, 'invalid_grant');
});

test('suspension, origin change and key rotation fence OAuth authority', async t => {
  const f = await mcpFixture(t), g = await f.grant();
  const changedOrigin = await HostedAuth.create(f.db, { ...f.config, origin: 'https://another.example' }, f.clock);
  await assert.rejects(changedOrigin.mcpAccess(g.access_token), { code: 'AUTHENTICATION_FAILED' });
  await f.db.transaction(c => c.query("UPDATE h1_tenants SET state = 'suspended' WHERE tenant_id = ?", [f.tenant.tenantId]));
  assert.equal((await f.rpc(g.access_token, 'tools/list')).status, 401); assert.equal((await refresh(f, g)).body.error, 'invalid_grant');
  await f.db.transaction(async c => { await c.query("UPDATE h1_tenants SET state = 'active' WHERE tenant_id = ?", [f.tenant.tenantId]); await c.query('UPDATE h2_keys SET active = 0'); });
  assert.equal((await f.rpc(g.access_token, 'tools/list')).status, 401); assert.equal((await refresh(f, g)).body.error, 'invalid_grant');
});

test('registration reclaims abandoned clients and expired families, recovering capacity without disturbing an active client (#378)', async t => {
  const f = await mcpFixture(t), g = await f.grant();
  const now = f.clock();
  await f.db.transaction(async c => {
    // An expired family: grant and tokens past the 30-day grant lifetime.
    await c.query('INSERT INTO h2_mcp_clients VALUES (?,?,?,?,?)', ['mcp_client_expired', 'Stale', '[]', allScopes, now - 40 * 86400000]);
    const subject = (await c.query('SELECT subject FROM h2_mcp_grants LIMIT 1'))[0].subject;
    await c.query('INSERT INTO h2_mcp_grants VALUES (?,?,?,?,?,?,?,?,0)', ['mcp_grant_expired', f.tenant.tenantId, subject, 'mcp_client_expired', '{}', allScopes, now - 40 * 86400000, now - 10 * 86400000]);
    await c.query("INSERT INTO h2_mcp_tokens VALUES ('expiredtok', ?, 'mcp_grant_expired', 'refresh', '{}', ?, 1)", [f.tenant.tenantId, now - 10 * 86400000]);
    // The active client is itself old; only its live grant protects it.
    await c.query('UPDATE h2_mcp_clients SET created_at = ? WHERE client_id = ?', [now - 40 * 86400000, g.client.client_id]);
    // Fill the registration table to the cap with abandoned registrations.
    for (let i = 0; i < 10000; i++) await c.query('INSERT INTO h2_mcp_clients VALUES (?,?,?,?,?)', [`mcp_client_dead_${i}`, 'Dead', '[]', allScopes, now - 31 * 86400000]);
  });
  // Registration would refuse at the cap; reclamation runs first and recovers it.
  const fresh = await f.register(); assert.ok(fresh.client_id);
  const counts = await f.db.transaction(async c => ({
    clients: Number((await c.query('SELECT COUNT(*) AS n FROM h2_mcp_clients'))[0].n),
    expiredGrants: Number((await c.query("SELECT COUNT(*) AS n FROM h2_mcp_grants WHERE grant_id = 'mcp_grant_expired'"))[0].n),
    expiredTokens: Number((await c.query("SELECT COUNT(*) AS n FROM h2_mcp_tokens WHERE grant_id = 'mcp_grant_expired'"))[0].n),
    activeClients: Number((await c.query('SELECT COUNT(*) AS n FROM h2_mcp_clients WHERE client_id = ?', [g.client.client_id]))[0].n),
  }));
  assert.equal(counts.expiredGrants, 0); assert.equal(counts.expiredTokens, 0); assert.equal(counts.activeClients, 1);
  assert.ok(counts.clients < 100, `expected abandoned clients reclaimed, saw ${counts.clients}`);
  // The active client and its live connection are untouched.
  assert.equal((await f.rpc(g.access_token, 'tools/list')).status, 200);
  assert.equal((await refresh(f, g)).status, 200);
  const listed = await f.browser('/api/mcp/connections');
  assert.equal(listed.body.connections.length, 1); assert.equal(listed.body.nextCursor, null);
});

test('reclamation retains a client with a live consent interaction, then reclaims it once the interaction lapses (#431)', async t => {
  const f = await mcpFixture(t), client = await f.register();
  const count = async id => Number((await f.db.transaction(c => c.query('SELECT COUNT(*) AS n FROM h2_mcp_clients WHERE client_id = ?', [id])))[0].n);
  // Age the client past the abandonment threshold; it has no grant, so only
  // a live interaction can protect it.
  await f.db.transaction(c => c.query('UPDATE h2_mcp_clients SET created_at = ? WHERE client_id = ?', [f.clock() - 31 * 86400000, client.client_id]));
  const i = await f.interaction(client); assert.equal(i.result.status, 200);
  // A fresh registration triggers reclamation; the client survives it.
  await f.register();
  assert.equal(await count(client.client_id), 1);
  // And the consent that was already open still completes.
  const consent = await f.browser('/api/mcp/oauth/authorize', { id: i.result.body.id, action: 'approve', scope: allScopes });
  assert.equal(consent.status, 200); assert.ok(new URL(consent.body.redirect).searchParams.get('code'));
  // A second old client whose interaction has lapsed is reclaimed as before.
  const stale = await f.register();
  await f.db.transaction(c => c.query('UPDATE h2_mcp_clients SET created_at = ? WHERE client_id = ?', [f.clock() - 31 * 86400000, stale.client_id]));
  const lapsed = await f.interaction(stale); assert.equal(lapsed.result.status, 200);
  await f.db.transaction(c => c.query('UPDATE h2_mcp_interactions SET expires_at = 0'));
  await f.register();
  assert.equal(await count(stale.client_id), 0);
});

test('initializeMcp upgrades a pre-#431 interactions table in place (#431)', async t => {
  const { SqliteMetadataDatabase } = await import('../dist/metadata-db.js');
  const { initializeMcp } = await import('../dist/mcp/schema.js');
  const db = new SqliteMetadataDatabase(':memory:'); t.after(() => db.close());
  await db.transaction(async c => {
    // The pre-#431 schema: four interaction columns, no client_id, no FK.
    await c.query(`CREATE TABLE h2_mcp_clients (client_id TEXT PRIMARY KEY, name TEXT NOT NULL, redirects TEXT NOT NULL, scopes TEXT NOT NULL, created_at BIGINT NOT NULL)`);
    await c.query(`CREATE TABLE h2_mcp_interactions (interaction_id TEXT PRIMARY KEY, session_hash TEXT NOT NULL, params TEXT NOT NULL, expires_at BIGINT NOT NULL)`);
    await c.query(`CREATE TABLE h2_mcp_grants (grant_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, subject TEXT NOT NULL, client_id TEXT NOT NULL, binding TEXT NOT NULL, scopes TEXT NOT NULL, created_at BIGINT NOT NULL, expires_at BIGINT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)`);
    await c.query(`CREATE TABLE h2_mcp_tokens (token_hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, grant_id TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL, expires_at BIGINT NOT NULL, consumed INTEGER NOT NULL DEFAULT 0)`);
    await c.query("INSERT INTO h2_mcp_clients VALUES ('legacy-client','Legacy','[]','opensight/mcp.read',1)");
    await c.query("INSERT INTO h2_mcp_interactions VALUES ('live','hash',?,9999999999999)", [JSON.stringify({ client_id: 'legacy-client' })]);
    await c.query("INSERT INTO h2_mcp_interactions VALUES ('orphan','hash',?,9999999999999)", [JSON.stringify({ client_id: 'gone-client' })]);
    await initializeMcp(c);
    const columns = await c.query('PRAGMA table_info(h2_mcp_interactions)');
    assert.ok(columns.some(row => row.name === 'client_id'));
    const rows = await c.query('SELECT interaction_id, client_id FROM h2_mcp_interactions');
    assert.deepEqual(rows.map(r => [r.interaction_id, r.client_id]), [['live', 'legacy-client']]);
    const indexes = await c.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'h2_mcp_interactions_client'");
    assert.equal(indexes.length, 1);
    // Idempotent: a second initialization changes nothing.
    await initializeMcp(c);
    assert.equal((await c.query('SELECT COUNT(*) AS n FROM h2_mcp_interactions'))[0].n, 1);
  });
});

test('MCP schema carries the reclamation indexes (#431)', async t => {
  const f = await mcpFixture(t);
  const names = await f.db.transaction(c => c.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name LIKE 'h2_mcp%'"));
  const present = new Set(names.map(r => String(r.name)));
  for (const index of ['h2_mcp_clients_created', 'h2_mcp_grants_expiry', 'h2_mcp_grants_client', 'h2_mcp_tokens_expiry', 'h2_mcp_interactions_expiry', 'h2_mcp_interactions_client']) assert.ok(present.has(index), index);
});

test('reclamation retains replay evidence while a family is live (#378)', async t => {
  const f = await mcpFixture(t), g = await f.grant();
  const next = await refresh(f, g); assert.equal(next.status, 200);
  // Move past the code's own 60-second deadline: its replay-evidence role
  // runs for the family's whole life, not the code's.
  f.advance(120000);
  // Trigger reclamation through a fresh registration; the consumed refresh
  // token and the consumed code must survive while the family is live.
  await f.register();
  const kinds = await f.db.transaction(c => c.query('SELECT kind, consumed FROM h2_mcp_tokens ORDER BY kind, consumed'));
  assert.ok(kinds.some(r => r.kind === 'code' && Number(r.consumed) === 1));
  assert.ok(kinds.some(r => r.kind === 'refresh' && Number(r.consumed) === 1));
  // And the retained evidence still works: replaying the rotated refresh revokes.
  assert.equal((await refresh(f, g)).body.error, 'invalid_grant');
  assert.equal((await f.rpc(next.body.access_token, 'tools/list')).status, 401);
});

test('connections are paginated with a stable cursor (#378)', async t => {
  const f = await mcpFixture(t);
  for (let i = 0; i < 5; i++) { await f.grant(); f.advance(1000); }
  const page = headers => f.http('/api/mcp/connections', { method: 'GET', token: f.token(), headers: { Origin: f.config.origin, ...headers } });
  const seen = [];
  let cursor;
  for (let n = 0; n < 4; n++) {
    const result = await page({ limit: '2', ...(cursor ? { cursor } : {}) });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    seen.push(...result.body.connections.map(c => c.id));
    cursor = result.body.nextCursor;
    if (cursor === null) break;
  }
  assert.equal(cursor, null);
  assert.equal(seen.length, 5); assert.equal(new Set(seen).size, 5);
  assert.equal((await page({ limit: '0' })).status, 400);
  assert.equal((await page({ limit: '101' })).status, 400);
  assert.equal((await page({ cursor: 'bogus' })).status, 400);
  // The unpaginated default still returns the first page in one read.
  const all = await f.browser('/api/mcp/connections');
  assert.equal(all.body.connections.length, 5); assert.equal(all.body.nextCursor, null);
});
test('#383 scope denials at both entry points record one denial for the verified member; invalid credentials record none', async t => {
  const f = await mcpFixture(t), g = await f.grant(readScope);
  const member = (await f.db.transaction(c => c.query('SELECT user_id FROM h2_memberships WHERE tenant_id = ?', [f.tenant.tenantId])))[0];
  const denials = async action => (await readWorkspaceAudit(f.db, f.tenant.tenantId, { limit: 200 })).items
    .filter(e => e.action === action);
  // The direct path appends from the handler's finally block, after the
  // response ends; wait for the records instead of racing them.
  const settled = async (action, count) => { for (let i = 0; i < 80; i++) { const entries = await denials(action); if (entries.length >= count) return entries; await new Promise(r => setTimeout(r, 25)); } return denials(action); };
  const check = (entry, action) => {
    assert.equal(entry.actor, String(member.user_id)); assert.equal(entry.tenantId, f.tenant.tenantId);
    assert.equal(entry.detail.operationId, action); assert.equal(entry.detail.outcome, 'denied'); assert.equal(entry.detail.status, 403);
  };
  // Direct v1: the OAuth member is resolved, then the scope check throws.
  // Assert this entry point's delta on its own before involving the other.
  assert.equal((await f.http('/api/v1/analyses', { method: 'POST', token: g.access_token, body: {} })).status, 403);
  const direct = await settled('create_analysis', 1);
  assert.equal(direct.length, 1, JSON.stringify(direct)); check(direct[0], 'create_analysis');
  // HTTP MCP: the tool is rejected at the scope filter before v1 dispatch.
  assert.equal((await f.call(g.access_token, 'create_analysis')).structuredContent.errorCode, 'MCP_SCOPE_REQUIRED');
  const both = await settled('create_analysis', 2);
  assert.equal(both.length, 2, JSON.stringify(both)); both.forEach(e => check(e, 'create_analysis'));
  // No verified actor: garbage credentials stay unrecorded.
  assert.equal((await f.http('/api/v1/analyses', { method: 'POST', token: `mcp_a_${'A'.repeat(43)}`, body: {} })).status, 401);
  assert.equal((await settled('create_analysis', 2)).length, 2);
  // The history-read exclusion covers successful reads on both transports,
  // but a scope denial of that read records once per entry point, under the
  // same normalized operation.
  const w = await f.grant(writeScope);
  assert.equal((await f.http('/api/v1/workspace/action-history', { token: w.access_token })).status, 403);
  const historyDirect = await settled('list_workspace_action_history', 1);
  assert.equal(historyDirect.length, 1, JSON.stringify(historyDirect)); check(historyDirect[0], 'list_workspace_action_history');
  assert.equal((await f.call(w.access_token, 'list_workspace_action_history')).structuredContent.errorCode, 'MCP_SCOPE_REQUIRED');
  const historyBoth = await settled('list_workspace_action_history', 2);
  assert.equal(historyBoth.length, 2, JSON.stringify(historyBoth)); historyBoth.forEach(e => check(e, 'list_workspace_action_history'));
});
