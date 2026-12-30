import { adaptGatewayRequest } from '../dist/runtime-ingress.js';
import { event, runtimeEnv } from './runtime-helpers.mjs';
import { insertResource } from '../dist/metadata-resources.js';
import { OPERATOR_ACTOR, readWorkspaceAudit } from '../dist/operator-audit.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { serving } from './v1-helpers.mjs';
import { authFixture, decode32 } from './hosted-helpers.mjs';
import { digest, totp } from '../dist/auth-crypto.js';
import { identityCollisions } from '../dist/identity-operator.js';

const query = (f, sql, params) => f.db.transaction(c => c.query(sql, params));
const report = '/api/host/identity-collisions';
const operator = f => ({ Authorization: 'Operator ' + f.config.operatorKey.toString('base64url') });
const alias = 'alternate@example.test';
const send = (t, f) => serving(t, f, {}, { clock: f.clock, mailTransport: f.mail });
const mailed = f => f.mail.messages.at(-1).html.match(/#invite=([\w-]+)/)[1];
const response = ({ status, body }) => ({ status, body });

async function collision(t, shared = false) {
  // Legacy store exists before owner migrations run. Only the primary email
  // constraint is missing. Keep the real foreign keys and production DDL.
  const f = await authFixture(t, db => db.transaction(c => c.query(`CREATE TABLE h2_identities (
    subject TEXT PRIMARY KEY, email TEXT NOT NULL, password_hash TEXT, totp_secret TEXT,
    status TEXT NOT NULL, last_step BIGINT NOT NULL DEFAULT -1)`)));
  const email = 'other@example.test', password = randomBytes(24).toString('base64');
  const tenant = await f.provisioning.provision('other', { name: 'Other', displayName: 'Other', administrator: { email, name: 'Second' } });
  const token = mailed(f), { secret } = await f.auth.enroll(token, password, 'peer');
  const code = () => totp(decode32(secret), Math.floor(f.clock() / 30000));
  await f.auth.accept(token, password, code(), 'peer'); f.advance();
  if (shared) {
    await f.provisioning.inviteMember('shared', f.tenant.tenantId, { email, name: 'Second', role: 'author' });
    await f.auth.accept(mailed(f), password, code(), 'peer'); f.advance();
  }
  const [person] = await query(f, 'SELECT subject FROM h2_identities WHERE email = ?', [f.email]);
  const [other] = await query(f, 'UPDATE h2_identities SET email = ? WHERE email = ? RETURNING subject', [f.email, email]);
  await query(f, 'INSERT INTO h2_identity_aliases VALUES (?,?)', [alias, other.subject]);
  return { ...f, survivor: person.subject, other: { ...other, tenant, password, code } };
}

test('#514 only the operator can inventory duplicate primaries, including imports with no workspace', async t => {
  const f = await collision(t, true), request = await send(t, f);
  const { token } = await f.auth.login(alias, f.other.password, f.other.code(), f.other.tenant.tenantId, 'peer');
  await query(f, "INSERT INTO h2_identities (subject,email,status) VALUES ('extra',?,'invited'),('unique','single@example.test','invited')", [f.email.toUpperCase()]);
  const result = await request(report, { headers: operator(f) });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { collisions: [{ email: f.email, identities: [
    { subject: f.survivor, tenantIds: [f.tenant.tenantId] },
    { subject: f.other.subject, tenantIds: [f.tenant.tenantId, f.other.tenant.tenantId].sort() },
    { subject: 'extra', tenantIds: [] },
  ].sort((a, b) => a.subject < b.subject ? -1 : 1) }] });
  assert.deepEqual(await query(f, 'SELECT * FROM h2_identity_merges'), []);
  for (const options of [{}, { token }, { headers: { ...operator(f), Origin: f.config.origin } }]) {
    const denied = response(await request(report, options));
    assert.deepEqual(denied, { status: 403, body: { errorCode: 'OPERATOR_REQUIRED' } });
    assert.deepEqual(denied, response(await request('/api/host/missing', options)));
  }
  assert.equal((await request(report, { method: 'POST', headers: operator(f) })).status, 405);
  await query(f, "UPDATE h2_identities SET email = subject || '@example.test'");
  assert.deepEqual(await identityCollisions(f.db), []);
});

const denied = { status: 401, body: { errorCode: 'AUTHENTICATION_FAILED' } };
const login = (request, f, who, tenantId) => request('/api/auth/login', {
  method: 'POST', body: { email: f.email.toUpperCase(), password: who.password, code: who.code(), tenantId },
});

test('#514 deployment login explains duplicates only after proof, gives no authority and leaves both direct sign-ins usable', async t => {
  const f = await collision(t), request = await send(t, f);
  const before = await query(f, 'SELECT * FROM h2_identities');
  const result = await login(request, f, f);
  assert.equal(result.status, 401);
  assert.equal(result.headers['set-cookie'], undefined);
  assert.deepEqual(Object.keys(result.body).sort(), ['Message', 'errorCode']);
  assert.equal(result.body.errorCode, denied.body.errorCode);
  assert.match(result.body.Message, /Duplicate sign-ins.*Link another sign-in/);
  for (const hidden of [f.email, f.survivor, f.other.subject, f.tenant.tenantId, f.other.tenant.tenantId]) assert.ok(!result.body.Message.includes(hidden));
  assert.deepEqual(response(await login(request, f, f.other)), response(result));
  assert.deepEqual(response(await login(request, f, { ...f, password: f.password + 'x' })), denied);
  assert.deepEqual(response(await login(request, f, { ...f, code: f.other.code })), denied);
  assert.deepEqual(response(await login(request, f, f, f.other.tenant.tenantId)), denied);
  assert.deepEqual(response(await login(request, f, f, 'missing')), denied);
  assert.deepEqual(await query(f, 'SELECT * FROM h2_identities'), before);
  for (const table of ['h2_sessions', 'h2_refresh_tokens', 'h2_login_selections', 'h2_identity_merges']) assert.deepEqual(await query(f, 'SELECT * FROM ' + table), []);
  for (const who of [f, f.other]) {
    const direct = await login(request, f, who, who.tenant.tenantId);
    assert.equal(direct.status, 200);
    assert.equal((await f.auth.verify(direct.body.token)).namespaceId, who.tenant.namespaceId);
  }
});

for (const reverse of [true, false]) test(`#514 either direct sign-in can link the other at the same address (reverse=${reverse})`, async t => {
  const f = await collision(t, true), request = await send(t, f);
  // Even overlapping workspaces require the particular member's two proofs.
  const keep = reverse ? f.other : f, retire = reverse ? f : f.other;
  const current = await login(request, f, keep, f.tenant.tenantId); f.advance();
  assert.equal(current.status, 200);
  const link = who => request('/api/auth/link', { token: current.body.token, method: 'POST',
    body: { email: f.email, password: who.password, code: who.code() } });
  assert.deepEqual(response(await link(keep)), denied);
  assert.equal((await link(retire)).body.merged, true);
  assert.deepEqual(await identityCollisions(f.db), []);
  assert.deepEqual((await query(f, 'SELECT subject FROM h2_identities')).map(r => r.subject), [reverse ? f.other.subject : f.survivor]);
  assert.equal((await login(request, f, keep)).body.selectionRequired, true);
});

test('#514 ambiguous attempts charge neither credential, direct logins and aliases share only their own budget', async t => {
  const f = await collision(t);
  for (let i = 0; i < 10; i++) await f.auth.limit(f.email, 'peer');
  await assert.rejects(f.auth.login(f.email, f.password, f.code(), undefined, 'peer'), { code: 'AUTH_RATE_LIMITED' });
  for (let i = 0; i < 9; i++) await f.auth.limit('subject:' + f.other.subject, 'peer');
  await f.auth.login(alias, f.other.password, f.other.code(), undefined, 'peer'); f.advance();
  await assert.rejects(f.auth.login(f.email, f.other.password, f.other.code(), f.other.tenant.tenantId, 'peer'), { code: 'AUTH_RATE_LIMITED' });
  assert.equal((await f.login()).tenantId, f.tenant.tenantId);
});

test('#514 invitation and onboarding reject ambiguous addresses without minting a third identity or exposing a collision', async t => {
  const f = await collision(t), request = await send(t, f);
  const outsider = 'unrelated@example.test', password = randomBytes(24).toString('base64');
  await f.provisioning.provision('outside', { name: 'Outside', displayName: 'Outside', administrator: { email: outsider, name: 'Outside' } });
  const invitation = mailed(f), { secret } = await f.auth.enroll(invitation, password, 'local');
  const code = () => totp(decode32(secret), Math.floor(f.clock() / 30000));
  await f.auth.accept(invitation, password, code(), 'local'); f.advance();
  const { token, tenantId } = await f.auth.login(outsider, password, code(), undefined, 'local');
  await f.auth.verify(token); // Record the caller’s normal session activity before the snapshot.
  const invitationBody = { email: f.email.toUpperCase(), name: 'Reader', role: 'reader' };
  const snapshot = async () => Promise.all(['h2_identities', 'h2_identity_aliases', 'h2_memberships', 'h2_invitations',
    'h2_requests', 'h2_onboarding', 'h1_tenants', 'h1_resources', 'h1_operations', 'h1_outbox'].map(table => query(f, 'SELECT * FROM ' + table)));
  const before = await snapshot(), messages = f.mail.messages.length;
  const headers = { ...operator(f), 'idempotency-key': 'collision' };
  for (const [url, body] of [
    ['/api/host/tenants', { ...f.input, displayName: 'Third' }],
    [`/api/host/tenants/${tenantId}/invitations`, invitationBody],
  ]) assert.deepEqual(response(await request(url, { method: 'POST', headers, body })), denied);
  const invite = body => request('/api/invitations', { token, method: 'POST', body });
  const refused = response(await invite(invitationBody));
  assert.deepEqual(refused, { status: 400, body: { errorCode: 'METADATA_INVALID' } });
  assert.deepEqual(refused, response(await invite({ ...invitationBody, email: 'unused@example.test', name: '' })));
  assert.deepEqual(await snapshot(), before);
  assert.equal(f.mail.messages.length, messages);
  const link = email => request('/api/auth/link', { token, method: 'POST', body: { email, password, code: code() } });
  assert.deepEqual(response(await link(f.email)), response(await link('missing@example.test')));
  const history = async () => response(await request('/api/auth/merges', { token }));
  const empty = await history();
  assert.deepEqual(empty, { status: 200, body: { merges: [] } });
  assert.equal((await merge(request, f)).status, 200);
  assert.deepEqual(await history(), empty);
  // The outsider cannot absorb a pending reset by proving the old password,
  // even through a transferred alias.
  await assert.rejects(f.auth.linkIdentity(token, alias, f.password, f.code(), 'local'), authDenied);
  assert.equal((await query(f, 'SELECT * FROM h2_identity_merges')).length, 1);
});

const mergePath = '/api/host/identity-merges';
const input = f => ({ survivingSubject: f.survivor, retiredSubject: f.other.subject, reason: 'Lost the second sign-in' });
const merge = (request, f, body = input(f)) => request(mergePath, { method: 'POST', headers: operator(f), body });
const authDenied = { code: 'AUTHENTICATION_FAILED', status: 401 };

test('#514 an operator decision requires a valid reason and a current collision, with no tenant or delegated route', async t => {
  const f = await collision(t), request = await send(t, f);
  const { token } = await f.login(), body = input(f);
  for (const reason of [undefined, ' ', null, 42, 'note\nnext', 'a'.repeat(1025)]) {
    assert.equal((await merge(request, f, { ...body, reason })).status, 400);
  }
  await query(f, "INSERT INTO h2_identities(subject,email,status) VALUES ('different','another@example.test','active')");
  for (const retiredSubject of ['different', 'absent']) {
    assert.deepEqual(response(await merge(request, f, { ...body, retiredSubject })), denied);
  }
  for (const bearer of [token, 'mcp_a_' + 'a'.repeat(43), '']) {
    for (const path of [report, mergePath]) {
      const attempt = target => request(target, { token: bearer, ...(path === mergePath ? { method: 'POST', body } : {}) });
      const refused = response(await attempt(path));
      assert.deepEqual(refused, { status: 403, body: { errorCode: 'OPERATOR_REQUIRED' } });
      assert.deepEqual(refused, response(await attempt('/api/host/missing')));
    }
  }
  for (const suffix of ['auth/merges', 'host/identity-collisions', 'host/identity-merges']) {
    const scoped = id => request('/api/namespaces/' + id + '/' + suffix, { token });
    const result = response(await scoped(f.other.tenant.namespaceId));
    assert.ok([403, 404].includes(result.status));
    assert.deepEqual(result, response(await scoped('missing')));
  }
  assert.equal((await request('/api/auth/merges', { token, method: 'POST', body })).status, 405);
  assert.equal((await request('/api/auth/link', { token, method: 'POST', body })).status, 400);
  assert.deepEqual(await query(f, 'SELECT * FROM h2_identity_merges'), []);
  assert.equal((await identityCollisions(f.db)).length, 1);
});

test('#514 operator merge retires authority, keeps the surviving profile and session, and suspends only moved memberships', async t => {
  const f = await collision(t, true), request = await send(t, f), current = await f.login();
  const old = await f.auth.login(f.email, f.other.password, f.other.code(), f.other.tenant.tenantId, 'peer'); f.advance();
  const local = await f.auth.verify(current.token);
  const [from] = await query(f, 'SELECT user_id FROM h2_memberships WHERE tenant_id = ? AND subject = ?', [f.tenant.tenantId, f.other.subject]);
  await f.db.transaction(c => insertResource(c, f.tenant, { kind: 'source', ownerId: from.user_id, id: 'owned' }, { binding: {} }));
  const retiredLocal = await f.auth.verify(old.token);
  await query(f, "INSERT INTO h6_keys VALUES ('key','test',1)");
  for (const [id, issuer, viewer] of [['issued', retiredLocal.userId, 'viewer'], ['received', 'issuer', retiredLocal.userId], ['other', 'issuer', 'viewer']]) {
    await query(f, `INSERT INTO h6_sessions (session_id,tenant_id,namespace_id,issuer_id,key_id,grant_body,bootstrap_hash,bootstrap_expires_at,credential_hash)
      VALUES (?,?,?,?,'key',?,'bootstrap',?,'credential')`, [id, f.other.tenant.tenantId, retiredLocal.namespaceId, issuer, JSON.stringify({ userId: viewer }), old.expiresAt]);
  }
  const selection = randomBytes(32).toString('base64url');
  await query(f, 'INSERT INTO h2_login_selections (selection_id,subject,expires_at) VALUES (?,?,?)', [digest(selection), f.survivor, old.expiresAt]);
  const before = await query(f, 'SELECT * FROM h2_identities WHERE subject = ?', [f.survivor]);
  const result = await merge(request, f);
  assert.equal(result.status, 200);
  const { mergeId } = result.body;
  assert.deepEqual(result.body, { merged: true, mergeId });
  assert.deepEqual((await query(f, 'SELECT * FROM h2_identity_merges')).map(r => ({ ...r })), [{
    merge_id: mergeId, surviving_subject: f.survivor, retired_subject: f.other.subject, actor: OPERATOR_ACTOR,
    reason: input(f).reason, created_at: f.clock(),
  }]);
  const identities = await query(f, 'SELECT * FROM h2_identities');
  assert.ok(identities[0].reset_id);
  assert.deepEqual(identities.map(r => ({ ...r, reset_id: null })), before.map(r => ({ ...r })));
  assert.deepEqual(await identityCollisions(f.db), []);
  assert.deepEqual((await query(f, 'SELECT * FROM h2_identity_aliases')).map(r => ({ ...r })), [{ alias_email: alias, subject: f.survivor }]);
  assert.deepEqual((await query(f, 'SELECT session_id, revoked, credential_hash FROM h6_sessions ORDER BY session_id'))
    .map(row => [row.session_id, row.revoked, row.credential_hash]), [['issued', 1, null], ['other', 0, 'credential'], ['received', 1, null]]);
  await assert.rejects(f.auth.verify(old.token), authDenied);
  await assert.rejects(f.auth.restore(old.refreshToken), authDenied);
  await assert.rejects(f.auth.completeLogin(selection, f.other.tenant.tenantId, 'peer'), authDenied);
  assert.deepEqual(await f.auth.verify(current.token), local);
  assert.equal((await query(f, "SELECT owner_id FROM h1_resources WHERE resource_id = 'owned'"))[0].owner_id, local.userId);
  const members = await query(f, 'SELECT * FROM h2_memberships');
  assert.equal(members.length, 2);
  assert.ok(members.every(m => m.subject === f.survivor && m.reset_pending === Number(m.tenant_id !== f.tenant.tenantId)));
  await assert.rejects(f.auth.switchTenant(current.token, f.other.tenant.tenantId), authDenied);
  await assert.rejects(f.auth.login(alias, f.other.password, f.other.code(), undefined, 'peer'), authDenied);
  await assert.rejects(f.auth.login(f.email, f.password, f.code(), f.other.tenant.tenantId, 'peer'), authDenied);
  const visible = await Promise.all(['/api/users', '/api/session', '/api/invitations'].map(path => request(path, { token: current.token }).then(r => r.body)));
  const { items } = await readWorkspaceAudit(f.db, f.tenant.tenantId, { viewer: local });
  assert.ok(items.some(item => item.action === 'membership.assets-transferred'));
  for (const value of [mergeId, f.other.subject, f.other.tenant.tenantId, f.survivor, input(f).reason, 'identity.merge', 'reset_pending']) {
    assert.ok(!JSON.stringify([visible, items]).includes(value));
  }
  assert.deepEqual(await f.auth.listOwnMerges(current.token), [{ mergeId, actor: OPERATOR_ACTOR, createdAt: f.clock(), reason: null }]);
  assert.equal((await f.auth.restore(current.refreshToken)).tenantId, f.tenant.tenantId);
});

test('#514 a failed audit rolls back an operator merge, and simultaneous attempts commit at most once', async t => {
  const f = await collision(t), request = await send(t, f), session = await f.login();
  const state = () => Promise.all(['h2_identities', 'h2_memberships', 'h2_identity_aliases', 'h2_sessions', 'h2_identity_merges'].map(table => query(f, 'SELECT * FROM ' + table)));
  const before = await state();
  await query(f, `CREATE TRIGGER fail_audit BEFORE INSERT ON h8_audit WHEN NEW.action = 'identity.merged'
    BEGIN SELECT RAISE(ABORT, 'audit offline'); END`);
  assert.equal((await merge(request, f)).status, 500);
  assert.deepEqual(await state(), before);
  await query(f, 'DROP TRIGGER fail_audit');
  const results = await Promise.all([merge(request, f), merge(request, f)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 401]);
  assert.equal((await f.auth.listOwnMerges(session.token)).length, 1);
});

const resetPath = '/api/auth/login/reset';
const resetCode = (f, setup, offset = 0) => totp(decode32(setup.secret), Math.floor(f.clock() / 30000) + offset);
test('#514 both direct and deployment login require a new password and fresh authenticator before any transferred session', async t => {
  const f = await collision(t), request = await send(t, f), current = await f.login();
  const pending = await f.provisioning.provision('pending', { name: 'Pending', displayName: 'Pending', administrator: { email: alias, name: 'Pending' } });
  const pendingToken = mailed(f);
  const removed = await f.provisioning.provision('removed', { name: 'Removed', displayName: 'Removed', administrator: { email: alias, name: 'Removed' } });
  await query(f, "UPDATE h2_memberships SET status = 'removed' WHERE tenant_id = ?", [removed.tenantId]);
  assert.equal((await merge(request, f)).status, 200);
  const password = randomBytes(24).toString('base64'), held = async () => {
    assert.deepEqual((await query(f, 'SELECT tenant_id FROM h2_memberships WHERE reset_pending = 1')).map(r => r.tenant_id).sort(),
      [f.other.tenant.tenantId, pending.tenantId, removed.tenantId].sort());
    assert.equal((await query(f, 'SELECT * FROM h2_sessions')).length, 1);
    assert.deepEqual(await query(f, 'SELECT * FROM h2_login_selections'), []);
    await assert.rejects(f.auth.switchTenant(current.token, f.other.tenant.tenantId), authDenied);
    assert.equal((await f.auth.verify(current.token)).namespaceId, f.tenant.namespaceId);
  };
  const challenge = async tenant => {
    const result = await login(request, f, f, tenant);
    assert.equal(result.status, 200);
    assert.equal(result.headers['set-cookie'], undefined);
    assert.deepEqual(Object.keys(result.body).sort(), ['resetRequired', 'resetToken', 'secret', 'uri']);
    assert.equal(result.body.resetRequired, true);
    assert.notDeepEqual(decode32(result.body.secret), f.secret);
    assert.equal(new URL(result.body.uri).searchParams.get('secret'), result.body.secret);
    return result.body;
  };
  await held();
  await assert.rejects(f.auth.enroll(pendingToken, password, 'peer'), authDenied);
  await assert.rejects(f.auth.accept(pendingToken, f.password, f.code(), 'peer'), authDenied);
  assert.deepEqual(response(await login(request, f, f, f.other.tenant.tenantId)), denied);
  const first = await challenge(f.tenant.tenantId);
  assert.deepEqual(response(await login(request, f, f)), denied); // replaying the old proof
  f.advance();
  const second = await challenge();
  const post = (patch = {}, token) => request(resetPath, { method: 'POST', token,
    body: { resetToken: second.resetToken, password, code: resetCode(f, second), ...patch } });
  const invalidCode = ['000000', '000001', '000002', '000003'].find(value => ![-1, 0, 1].map(i => resetCode(f, second, i)).includes(value));
  for (const patch of [{ resetToken: 'invalid' }, { resetToken: first.resetToken, code: resetCode(f, first) },
    { password: f.password }, { password: 'short' }, { code: undefined }, { code: invalidCode }]) {
    assert.deepEqual(response(await post(patch)), denied);
  }
  assert.equal((await post({}, current.token)).status, 400);
  await held();
  const results = await Promise.all([post(), post()]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 401]);
  const success = results.find(r => r.status === 200);
  assert.deepEqual(success.body, { reset: true });
  assert.equal(success.headers['set-cookie'], undefined);
  assert.deepEqual(response(await post()), denied);
  assert.deepEqual(await query(f, 'SELECT * FROM h2_memberships WHERE reset_pending = 1'), []);
  await assert.rejects(f.auth.login(f.email, password, resetCode(f, second), undefined, 'peer'), authDenied);
  f.advance();
  await assert.rejects(f.auth.login(f.email, f.password, f.code(), undefined, 'peer'), authDenied);
  const picker = await f.auth.login(alias, password, resetCode(f, second), undefined, 'peer');
  assert.deepEqual(picker.workspaces.map(w => w.tenantId).sort(), [f.tenant.tenantId, f.other.tenant.tenantId].sort());
  const session = await f.auth.completeLogin(picker.selectionToken, f.other.tenant.tenantId, 'peer');
  assert.equal((await f.auth.verify(session.token)).namespaceId, f.other.tenant.namespaceId);
  assert.equal((await f.auth.verify(current.token)).namespaceId, f.tenant.namespaceId);
  assert.equal((await query(f, 'SELECT status FROM h2_memberships WHERE tenant_id = ?', [removed.tenantId]))[0].status, 'removed');
  f.advance();
  await f.auth.accept(pendingToken, password, resetCode(f, second), 'peer');
  assert.equal((await query(f, 'SELECT status FROM h2_memberships WHERE tenant_id = ?', [pending.tenantId]))[0].status, 'active');
});

test('#514 deployment recovery still works when only the transferred workspace is available', async t => {
  const f = await collision(t);
  await f.auth.mergeCollision(f.survivor, f.other.subject, input(f).reason);
  await query(f, "UPDATE h1_tenants SET state = 'suspended' WHERE tenant_id = ?", [f.tenant.tenantId]);
  const login = tenantId => f.auth.login(f.email, f.password, f.code(), tenantId, 'peer');
  for (const tenant of [f.tenant, f.other.tenant]) await assert.rejects(login(tenant.tenantId), authDenied);
  const setup = await login();
  assert.equal(setup.resetRequired, true);
  assert.equal(setup.workspaces, undefined);
  assert.equal(setup.token, undefined);
  const password = randomBytes(24).toString('base64');
  await f.auth.completeReset(setup.resetToken, password, resetCode(f, setup), 'peer');
  for (const table of ['h2_sessions', 'h2_login_selections']) assert.deepEqual(await query(f, 'SELECT * FROM ' + table), []);
  f.advance();
  const signIn = tenantId => f.auth.login(f.email, password, resetCode(f, setup), tenantId, 'peer');
  await assert.rejects(signIn(f.tenant.tenantId), authDenied);
  assert.equal((await signIn()).tenantId, f.other.tenant.tenantId);
});

test('#514 reset expiry and audit failure cannot release access to an existing session', async t => {
  const f = await collision(t), request = await send(t, f), current = await f.login();
  await merge(request, f);
  const start = () => f.auth.login(alias, f.password, f.code(), undefined, 'peer');
  const expired = await start(), password = randomBytes(24).toString('base64');
  f.advance(300000);
  const finish = setup => f.auth.completeReset(setup.resetToken, password, resetCode(f, setup), 'peer');
  await assert.rejects(finish(expired), authDenied);
  const next = await start();
  await query(f, `CREATE TRIGGER fail_reset BEFORE INSERT ON h8_audit WHEN NEW.action = 'identity.credentials-reset'
    BEGIN SELECT RAISE(ABORT, 'audit offline'); END`);
  await assert.rejects(finish(next), /audit offline/);
  assert.equal((await query(f, 'SELECT * FROM h2_memberships WHERE reset_pending = 1')).length, 1);
  await assert.rejects(f.auth.switchTenant(current.token, f.other.tenant.tenantId), authDenied);
  await query(f, 'DROP TRIGGER fail_reset');
  await finish(next);
  assert.equal((await f.auth.switchTenant(current.token, f.other.tenant.tenantId)).tenantId, f.other.tenant.tenantId);
});

test('#514 the gateway accepts only unscoped reset POSTs and never exposes the operator plane', () => {
  const adapt = (path, method) => adaptGatewayRequest(event('/api' + path, method, method === 'POST' ? {} : undefined), runtimeEnv());
  assert.equal(adapt(resetPath, 'POST').path, resetPath);
  assert.throws(() => adapt(resetPath, 'GET'));
  for (const path of [report, mergePath, '/api/namespaces/one/auth/login/reset']) {
    for (const method of ['GET', 'POST']) assert.throws(() => adapt(path, method), { code: 'RESOURCE_NOT_FOUND' });
  }
});
