import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { serving } from './v1-helpers.mjs';
import { authFixture, decode32 } from './hosted-helpers.mjs';
import { totp } from '../dist/auth-crypto.js';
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
  assert.deepEqual((await request('/api/auth/merges', { token })).body, { merges: [] });
});
