import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { authFixture } from './hosted-helpers.mjs';
import { HostedAuth, activateAuthKey } from '../dist/hosted-auth.js';
import { createHostedApiServer } from '../dist/hosted-server.js';
import { dispatchRuntimeRequest } from '../dist/runtime-http-bridge.js';
import { publicPath } from '../dist/runtime-ingress.js';
import { digest } from '../dist/auth-crypto.js';
import { REFRESH_COOKIE } from '../dist/session-cookie.js';

const rows = (f, sql, args = []) => f.db.transaction(c => c.query(sql, args));
const denied = { code: 'AUTHENTICATION_FAILED', status: 401 };
async function serving(t, f, invocation = false) {
  const c = f.config;
  const env = { OPENSIGHT_PUBLIC_ORIGIN: c.origin, OPENSIGHT_AUTH_ISSUER: c.issuer, OPENSIGHT_AUTH_AUDIENCE: c.audience,
    OPENSIGHT_AUTH_KEY_ID: c.keyId, OPENSIGHT_AUTH_SIGNING_KEY: c.signingKey.toString('base64'),
    OPENSIGHT_AUTH_ENCRYPTION_KEY: c.encryptionKey.toString('base64'), OPENSIGHT_OPERATOR_KEY: c.operatorKey.toString('base64'),
    OPENSIGHT_SESSION_SECONDS: String(c.sessionSeconds), OPENSIGHT_INVITATION_SECONDS: String(c.invitationSeconds) };
  const server = await createHostedApiServer({ membershipDatabase: f.db, tenantDatabase: f.db, security: { authenticate: f.auth.authenticate },
    builtinAuth: f.auth, env, clock: f.clock, mailTransport: f.mail,
    ...(invocation ? { invocation: { signal: new AbortController().signal } } : {}) });
  t.after(() => server.close());
  return async (path, { cookie, authorization, body = {}, headers = {}, method = 'POST' } = {}) => {
    const raw = await dispatchRuntimeRequest(server, { method, path, peer: '127.0.0.1', requestTime: f.clock(), body: Buffer.from(JSON.stringify(body)),
      headers: { host: new URL(c.origin).host, origin: c.origin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...(authorization ? { authorization } : {}), ...headers } }, new AbortController().signal);
    const text = Buffer.from(raw.body, raw.isBase64Encoded ? 'base64' : 'utf8').toString();
    return { ...raw, body: JSON.parse(text), text, cookie: raw.cookies?.[0]?.split(';')[0] };
  };
}
const signIn = (f, request, remember = false) => request('/api/auth/login', { body: { email: f.email, password: f.password, code: f.code(), remember } });
function rejected(result, status = 401, code = 'AUTHENTICATION_FAILED') {
  assert.equal(result.statusCode, status); assert.equal(result.body.errorCode, code);
  assert.equal(result.body.token, undefined); assert.equal(result.body.tenantId, undefined);
}

function assertSessionHint(result, value = '1') {
  const [refresh, hint] = result.cookies;
  const attributes = refresh.split('; HttpOnly; ')[1];
  assert.ok(attributes);
  assert.equal(hint, `opensight-session-hint=${value}; Path=/; ${attributes}`);
}

test('Issue #282: HTTP sign-in sets a private secure cookie; restore returns a fresh bearer, rotates once and preserves deadline', async t => {
  const f = await authFixture(t), request = await serving(t, f);
  const login = await signIn(f, request);
  assert.equal(login.statusCode, 200);
  assert.match(login.cookies[0], /; Path=\/api; HttpOnly; SameSite=Lax; Secure; Max-Age=900;/);
  assertSessionHint(login);
  const refresh = login.cookie.slice(REFRESH_COOKIE.length + 1);
  assert.match(refresh, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(!login.cookie.includes(login.body.token)); assert.ok(!login.text.includes(refresh));
  assert.deepEqual(Object.keys(login.body).sort(), ['expiresAt', 'tenantId', 'token']);
  const [stored] = await rows(f, 'SELECT * FROM h2_refresh_tokens');
  assert.equal(stored.token_hash, digest(refresh)); assert.ok(!JSON.stringify(stored).includes(refresh));
  f.advance(60000);
  const restored = await request('/api/auth/restore', { cookie: `${login.cookie}; opensight-session-hint=1` });
  assert.equal(restored.statusCode, 200); assert.notEqual(restored.body.token, login.body.token);
  assert.notEqual(restored.cookie, login.cookie); assert.equal(restored.body.expiresAt, login.body.expiresAt);
  assert.match(restored.cookies[0], /Max-Age=840;/);
  assertSessionHint(restored);
  assert.ok(!restored.text.includes(restored.cookie.split('=')[1])); assert.ok(!restored.cookie.includes(restored.body.token));
  assert.equal((await f.auth.verify(restored.body.token)).namespaceId, f.tenant.namespaceId);
  await assert.rejects(f.auth.verify(login.body.token), denied);
  rejected(await request('/api/auth/restore', { cookie: login.cookie }));
  const session = await f.auth.restore(restored.cookie.split('=')[1]);
  assert.equal(session.tenantId, f.tenant.tenantId);
});

test('Issue #282: remember-me lifetime is enforced server-side, including workspace selection and loopback cookie posture', async t => {
  const f = await authFixture(t);
  f.config = { ...f.config, sessionSeconds: 36000, origin: 'http://localhost:3000' };
  f.auth = await HostedAuth.create(f.db, f.config, f.clock);
  const request = await serving(t, f);
  for (const remember of [false, true]) {
    const result = await signIn(f, request, remember);
    assert.equal(result.statusCode, 200); assert.equal(result.body.expiresAt - f.clock(), (remember ? 36000 : 900) * 1000);
    assert.doesNotMatch(result.cookies[0], /; Secure/); assert.match(result.cookies[0], /HttpOnly; SameSite=Lax/);
    assertSessionHint(result);
    f.advance();
  }
  const second = await f.provisioning.provision('second', { ...f.input, name: 'Second', displayName: 'Second' });
  const invite = f.mail.messages.at(-1).html.match(/<code>([^<]+)<\/code>/)[1];
  await f.auth.accept(invite, f.password, f.code(), 'local'); f.advance();
  const challenge = await signIn(f, request, true);
  assert.equal(challenge.body.selectionRequired, true); assert.equal(challenge.cookies, undefined);
  const selected = await request('/api/auth/login/select', { body: { selectionToken: challenge.body.selectionToken, tenantId: second.tenantId, remember: true } });
  assertSessionHint(selected);
  assert.equal(selected.statusCode, 200); assert.equal(selected.body.expiresAt - f.clock(), 36000000);
  assert.equal((await request('/api/auth/restore', { cookie: selected.cookie })).body.tenantId, second.tenantId);
  rejected(await request('/api/auth/login', { body: { email: f.email, password: f.password, code: f.code(), remember: 'true' } }), 400, 'HOSTED_REQUEST_INVALID');
});

test('Issue #282: missing, malformed, duplicate, unknown and tampered cookies fail closed; no alternate credential or tenant selector', async t => {
  const f = await authFixture(t), request = await serving(t, f), login = await signIn(f, request);
  for (const cookie of [undefined, 'opensight-session-hint=1', 'unrelated=1', `${REFRESH_COOKIE}=garbage`, `${REFRESH_COOKIE}=${randomBytes(32).toString('base64url')}`,
    `${REFRESH_COOKIE}=%41${'a'.repeat(42)}`, `${login.cookie}; ${login.cookie}`, `${login.cookie}x`]) {
    const result = await request('/api/auth/restore', { cookie }); rejected(result); assert.match(result.cookies[0], /Max-Age=0;/);
    assertSessionHint(result, '');
  }
  rejected(await request('/api/auth/restore', { authorization: `Bearer ${login.body.token}` }), 400, 'HOSTED_REQUEST_INVALID');
  rejected(await request('/api/auth/restore', { cookie: login.cookie, body: { tenantId: 'other-tenant' } }), 400, 'METADATA_INVALID');
  rejected(await request('/api/auth/restore', { cookie: login.cookie, headers: { 'x-tenant-id': 'other-tenant' } }), 403, 'FORGED_PRINCIPAL');
  rejected(await request('/api/auth/restore', { cookie: login.cookie, headers: { origin: 'https://foreign.example' } }), 403, 'UNTRUSTED_ORIGIN');
  assert.notEqual((await request('/api/auth/restore', { cookie: login.cookie, headers: { 'content-type': 'text/plain' } })).statusCode, 200);
  rejected(await request('/api/namespaces/foreign/auth/restore', { cookie: login.cookie }));
  assert.equal((await request('/api/auth/restore', { cookie: login.cookie })).statusCode, 200, 'rejected bypasses must not consume the cookie');
});

for (const kind of ['expired', 'revoked', 'bearer-revoked', 'suspended', 'resumed', 'removed-user', 'inactive-user', 'authorization', 'policy', 'key-rotation', 'foreign-origin', 'foreign-audience', 'foreign-issuer', 'cross-tenant-row']) {
  test(`Issue #282: restore rejects ${kind} without partial authority`, async t => {
    const f = await authFixture(t), request = await serving(t, f), login = await signIn(f, request);
    if (kind === 'expired') f.advance(900000);
    if (kind === 'revoked') await rows(f, 'UPDATE h2_refresh_tokens SET revoked = 1');
    if (kind === 'bearer-revoked') await rows(f, 'UPDATE h2_sessions SET revoked = 1');
    if (['suspended', 'resumed'].includes(kind)) {
      const state = await f.provisioning.operator.tenant(f.tenant.tenantId);
      await f.provisioning.operator.transition('suspend', state.tenantId, 'suspend', state.version);
      if (kind === 'resumed') await f.provisioning.operator.transition('resume', state.tenantId, 'resume', state.version + 1);
    }
    if (kind === 'removed-user') await f.provisioning.removeMember(f.tenant.tenantId, (await f.auth.verify(login.body.token)).userId);
    if (kind === 'inactive-user') await rows(f, "UPDATE h2_identities SET status = 'invited'");
    if (['authorization', 'policy'].includes(kind)) await rows(f, `UPDATE h1_revisions SET "${kind}" = "${kind}" + 1`);
    if (kind === 'key-rotation') await activateAuthKey(f.db, { ...f.config, keyId: 'rotated', signingKey: randomBytes(32) });
    if (kind.startsWith('foreign-')) await rows(f, `UPDATE h2_sessions SET ${kind.slice(8)} = ?`, ['foreign']);
    if (kind === 'cross-tenant-row') await rows(f, 'UPDATE h2_refresh_tokens SET tenant_id = ?', ['other']);
    const result = await request('/api/auth/restore', { cookie: login.cookie });
    // Key admission can reject the whole request before the restore handler.
    if (kind === 'key-rotation') assert.equal(result.cookies, undefined);
    else assertSessionHint(result, '');
    rejected(result, 401, kind === 'key-rotation' ? 'AUTH_KEY_REVOKED' : 'AUTHENTICATION_FAILED');
  });
}

test('Issue #282: concurrent rotation has exactly one winner and survives auth process restart', async t => {
  const f = await authFixture(t), login = await f.login();
  const restarted = await HostedAuth.create(f.db, f.config, f.clock);
  const attempts = await Promise.allSettled([f.auth.restore(login.refreshToken), restarted.restore(login.refreshToken)]);
  assert.equal(attempts.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(x => x.status === 'rejected').reason.code, 'AUTHENTICATION_FAILED');
  const rotated = attempts.find(x => x.status === 'fulfilled').value;
  assert.ok(await restarted.restore(rotated.refreshToken));
});

for (const mode of ['cookie', 'bearer', 'expired', 'suspended']) test(`Issue #282: ${mode} logout clears and revokes refresh credentials`, async t => {
  const f = await authFixture(t), request = await serving(t, f), login = await signIn(f, request);
  if (mode === 'expired') f.advance(900000);
  if (mode === 'suspended') await rows(f, "UPDATE h1_tenants SET state = 'suspended'");
  const result = await request('/api/auth/logout', mode === 'bearer' ? { authorization: `Bearer ${login.body.token}` } : { cookie: login.cookie });
  assert.equal(result.statusCode, 200); assert.equal(result.body.loggedOut, true);
  assertSessionHint(result, '');
  assert.match(result.cookies[0], /opensight_refresh=; Path=\/api; HttpOnly; SameSite=Lax; Secure; Max-Age=0; Expires=Thu, 01 Jan 1970/);
  assert.equal((await rows(f, 'SELECT revoked FROM h2_refresh_tokens'))[0].revoked, 1);
  rejected(await request('/api/auth/restore', { cookie: login.cookie }));
  await assert.rejects(f.auth.verify(login.body.token), denied);
});

test('Issue #282: workspace switch replaces cookie binding and old refresh cannot switch it back', async t => {
  const f = await authFixture(t), second = await f.provisioning.provision('switch', { ...f.input, name: 'Switch', displayName: 'Switch' });
  await f.auth.accept(f.mail.messages.at(-1).html.match(/<code>([^<]+)<\/code>/)[1], f.password, f.code(), 'local'); f.advance();
  const request = await serving(t, f), login = await f.login();
  const switched = await request('/api/auth/switch', { authorization: `Bearer ${login.token}`, body: { tenantId: second.tenantId } });
  assertSessionHint(switched);
  assert.equal(switched.statusCode, 200); assert.equal(switched.body.expiresAt, login.expiresAt);
  await assert.rejects(f.auth.restore(login.refreshToken), denied);
  assert.equal((await request('/api/auth/restore', { cookie: switched.cookie })).body.tenantId, second.tenantId);
});

test('Issue #282: hosted invocation admits the public restore route and preserves Set-Cookie through the HTTP bridge', async t => {
  const f = await authFixture(t);
  await serving(t, f); // owner initialization; invocation itself performs no DDL
  const request = await serving(t, f, true), login = await signIn(f, request);
  assert.equal(login.statusCode, 200);
  const path = publicPath('/api/api/auth/restore');
  assert.equal(path, '/api/auth/restore');
  const restored = await request(path, { cookie: login.cookie });
  assert.equal(restored.statusCode, 200); assert.match(restored.cookies[0], /HttpOnly/);
  assert.throws(() => publicPath('/api/api/namespaces/other/auth/restore'), { code: 'RESOURCE_NOT_FOUND' });
});

test('Issue #371: restore commits first, then logout with the preceding cookie denies the replacement credentials', async t => {
  const f = await authFixture(t), request = await serving(t, f), login = await signIn(f, request);
  const restored = await request('/api/auth/restore', { cookie: login.cookie });
  assert.equal(restored.statusCode, 200);
  const result = await request('/api/auth/logout', { cookie: login.cookie });
  assert.equal(result.statusCode, 200); assert.equal(result.body.loggedOut, true);
  // Every credential from the signed-out sign-in is denied: both bearers, both refresh cookies.
  await assert.rejects(f.auth.verify(login.body.token), denied);
  await assert.rejects(f.auth.verify(restored.body.token), denied);
  rejected(await request('/api/auth/restore', { cookie: login.cookie }));
  rejected(await request('/api/auth/restore', { cookie: restored.cookie }));
  assert.ok((await rows(f, 'SELECT revoked FROM h2_refresh_tokens')).every(row => Number(row.revoked) === 1));
  assert.ok((await rows(f, 'SELECT revoked FROM h2_sessions')).every(row => Number(row.revoked) === 1));
});

test('Issue #371: logout commits first, then a restore attempt with that cookie is denied', async t => {
  const f = await authFixture(t), request = await serving(t, f), login = await signIn(f, request);
  const result = await request('/api/auth/logout', { cookie: login.cookie });
  assert.equal(result.body.loggedOut, true);
  rejected(await request('/api/auth/restore', { cookie: login.cookie }));
  await assert.rejects(f.auth.verify(login.body.token), denied);
});

test('Issue #371: family revocation leaves an independent sign-in untouched', async t => {
  const f = await authFixture(t);
  const a = await f.login(), a2 = await f.auth.restore(a.refreshToken), b = await f.login();
  assert.notEqual(a.refreshToken, b.refreshToken);
  await f.auth.logoutBrowser(a.refreshToken);
  await assert.rejects(f.auth.verify(a.token), denied);
  await assert.rejects(f.auth.verify(a2.token), denied);
  await assert.rejects(f.auth.restore(a.refreshToken), denied);
  await assert.rejects(f.auth.restore(a2.refreshToken), denied);
  // The second sign-in is a different family: bearer still verifies, refresh still rotates.
  assert.equal((await f.auth.verify(b.token)).namespaceId, f.tenant.namespaceId);
  const b2 = await f.auth.restore(b.refreshToken);
  assert.equal((await f.auth.verify(b2.token)).namespaceId, f.tenant.namespaceId);
});

test('Issue #371: bearer logout of the rotated session also denies the family refresh cookie', async t => {
  const f = await authFixture(t);
  const a = await f.login(), a2 = await f.auth.restore(a.refreshToken);
  await f.auth.logout(a2.token);
  await assert.rejects(f.auth.verify(a2.token), denied);
  await assert.rejects(f.auth.restore(a2.refreshToken), denied);
});

test('Issue #371: rotation preserves the family, and a legacy NULL-family row still revokes its replacement', async t => {
  const f = await authFixture(t);
  const a = await f.login();
  const [first] = await rows(f, 'SELECT * FROM h2_refresh_tokens');
  assert.ok(first.family_id, 'new sign-ins mint a family id');
  const a2 = await f.auth.restore(a.refreshToken);
  const live = (await rows(f, 'SELECT * FROM h2_refresh_tokens')).find(row => Number(row.revoked) === 0);
  assert.equal(live.family_id, first.family_id, 'restore inherits the family');
  // Simulate a pre-family database: strip the family from every row. The
  // legacy row is its own family, rotation inherits that, and logout with
  // the preceding cookie still denies the replacement pair.
  await rows(f, 'UPDATE h2_refresh_tokens SET family_id = NULL');
  const a3 = await f.auth.restore(a2.refreshToken);
  await f.auth.logoutBrowser(a2.refreshToken);
  await assert.rejects(f.auth.verify(a3.token), denied);
  await assert.rejects(f.auth.restore(a3.refreshToken), denied);
});

test('Issue #371: bearer-only logout with the preceding (rotation-revoked) bearer still revokes the family', async t => {
  const f = await authFixture(t);
  const a = await f.login(), a2 = await f.auth.restore(a.refreshToken);
  // a.token was revoked by the rotation itself; logout must not stop at
  // that admission failure and falsely confirm while a2 stays valid.
  await f.auth.logout(a.token);
  await assert.rejects(f.auth.verify(a2.token), denied);
  await assert.rejects(f.auth.restore(a2.refreshToken), denied);
});

test('Issue #371: the one-time legacy backfill groups a pre-family rotation pair under one family', async t => {
  const f = await authFixture(t);
  const { initializeAuth } = await import('../dist/auth-schema.js');
  const a = await f.login(), a2 = await f.auth.restore(a.refreshToken);
  // Recreate a pre-family database: drop the column, re-run initialization.
  await rows(f, 'ALTER TABLE h2_refresh_tokens DROP COLUMN family_id');
  await initializeAuth(f.db);
  const stored = await rows(f, 'SELECT * FROM h2_refresh_tokens ORDER BY session_id');
  assert.ok(stored.length >= 2 && stored.every(row => row.family_id === stored[0].session_id),
    'every legacy row of the subject shares the earliest session id as family');
  await f.auth.logoutBrowser(a.refreshToken);
  await assert.rejects(f.auth.verify(a2.token), denied);
  await assert.rejects(f.auth.restore(a2.refreshToken), denied);
});

// One shared browser cookie jar: applying a response's Set-Cookie replaces
// the stored cookie, a Max-Age=0 header deletes it, and a response with no
// Set-Cookie leaves it untouched — exactly how two tabs share one jar.
function cookieJar() {
  let current;
  return {
    apply(result) {
      const raw = result.cookies?.[0];
      if (!raw) return;
      current = /Max-Age=0;/.test(raw) ? undefined : raw.split(';')[0];
    },
    get cookie() { return current; },
  };
}

for (const order of ['winner-first', 'loser-first']) {
  test(`Issue #379: a losing restore response (${order}) does not delete the winning cookie; the next reload restores`, async t => {
    const f = await authFixture(t), request = await serving(t, f), jar = cookieJar();
    jar.apply(await signIn(f, request));
    const stale = jar.cookie;
    // Two tabs restore with the same cookie: exactly one rotation wins.
    const winner = await request('/api/auth/restore', { cookie: stale });
    assert.equal(winner.statusCode, 200); assert.notEqual(winner.cookie, stale);
    const loser = await request('/api/auth/restore', { cookie: stale });
    rejected(loser);
    assert.equal(loser.cookies, undefined, 'a stale 401 must not expire the shared cookie');
    if (order === 'winner-first') { jar.apply(winner); jar.apply(loser); } else { jar.apply(loser); jar.apply(winner); }
    assert.equal(jar.cookie, winner.cookie);
    const reload = await request('/api/auth/restore', { cookie: jar.cookie });
    assert.equal(reload.statusCode, 200, 'the surviving cookie restores on the next reload');
    assert.equal(reload.body.tenantId, f.tenant.tenantId);
  });
}

test('Issue #379: a restore 401 with no live successor still expires the cookie', async t => {
  const f = await authFixture(t), request = await serving(t, f), login = await signIn(f, request);
  // Family logout revokes every successor: the old cookie is genuinely dead.
  assert.equal((await request('/api/auth/logout', { cookie: login.cookie })).statusCode, 200);
  const afterLogout = await request('/api/auth/restore', { cookie: login.cookie });
  rejected(afterLogout); assert.match(afterLogout.cookies[0], /Max-Age=0;/);
  // Expiry likewise leaves no live successor to protect. Advance first so
  // the second sign-in uses a fresh TOTP step, and prove it really signed in.
  f.advance();
  const second = await signIn(f, request);
  assert.equal(second.statusCode, 200); assert.ok(second.cookie, 'second sign-in must set a cookie');
  f.advance(900000);
  const afterExpiry = await request('/api/auth/restore', { cookie: second.cookie });
  rejected(afterExpiry); assert.match(afterExpiry.cookies[0], /Max-Age=0;/);
});

test('Issue #379: an expired legacy-grouped sign-in is not superseded by an independent live sign-in in its backfill family', async t => {
  const f = await authFixture(t);
  const a = await f.login(), b = await f.login();
  // Recreate the legacy backfill grouping: independent sign-ins share a family.
  const stored = await rows(f, 'SELECT * FROM h2_refresh_tokens');
  await rows(f, 'UPDATE h2_refresh_tokens SET family_id = ?', [String(stored[0].session_id)]);
  await rows(f, 'UPDATE h2_refresh_tokens SET expires_at = ? WHERE token_hash = ?', [f.clock() - 1, digest(a.refreshToken)]);
  assert.equal(await f.auth.restoreSuperseded(a.refreshToken), false,
    'expiry is not consumption: the live grouped sign-in proves nothing about this token');
  await f.auth.restore(b.refreshToken);
  assert.equal(await f.auth.restoreSuperseded(b.refreshToken), true,
    'a token actually consumed by a rotation is superseded');
});

test('Issue #379: a successor invalidated by a policy revision change does not count as live', async t => {
  const f = await authFixture(t);
  const a = await f.login(), a2 = await f.auth.restore(a.refreshToken);
  assert.equal(await f.auth.restoreSuperseded(a.refreshToken), true);
  await rows(f, 'UPDATE h1_revisions SET policy = policy + 1');
  assert.equal(await f.auth.restoreSuperseded(a.refreshToken), false);
  await assert.rejects(f.auth.restore(a2.refreshToken), denied);
});
