import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { authFixture, decode32 } from './hosted-helpers.mjs';
import { h8Fixture, serveH8 } from './h8-helpers.mjs';
import { TenantMetadata } from '../dist/metadata.js';
import { digest, totp } from '../dist/auth-crypto.js';
import { initializeAuth } from '../dist/auth-schema.js';
import { resolveIdentityByEmail } from '../dist/hosted-auth.js';
import { StubMailTransport } from '../dist/mail.js';

const alias = 'second@example.test';
const mismatch = { code: 'SECURITY_INVITATION_PRINCIPAL_MISMATCH', status: 403 };
const denied = { code: 'AUTHENTICATION_FAILED', status: 401 };
const query = (f, sql, params) => f.db.transaction(c => c.query(sql, params));
const mailed = mail => mail.messages.at(-1).html.match(/#invite=([\w-]+)/)[1];
const membership = (f, tenant) => query(f, 'SELECT * FROM h2_memberships WHERE tenant_id = ?', [tenant.tenantId]);
async function signedIn(t) {
  const f = await authFixture(t);
  const session = await f.login();
  const context = await new TenantMetadata(f.db, f.db).authenticate(session.token, token => f.auth.verify(token));
  const [person] = await query(f, 'SELECT * FROM h2_identities');
  return { ...f, context, person, session };
}
async function invite(f, name, email = alias) {
  const tenant = await f.provisioning.provision(name, { name, displayName: name, administrator: { name, email } });
  assert.deepEqual(f.mail.messages.at(-1).to, [email.toLowerCase()]);
  return { ...tenant, token: mailed(f.mail) };
}

test('#514 an emailed invitation links a new address once, preserving the credential and local membership', async t => {
  const f = await signedIn(t), second = await invite(f, 'Second', alias.toUpperCase());
  const [placeholder] = await membership(f, second);
  assert.notEqual(placeholder.subject, f.person.subject);
  const events = [];
  f.auth.analytics = { track: (scope, event) => events.push({ scope, event }) };
  const accept = () => f.auth.acceptInvitation(f.context, second.token, 'local');
  const results = await Promise.allSettled([accept(), accept()]);
  assert.deepEqual(results.find(r => r.status === 'fulfilled').value, { accepted: true });
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'INVITATION_USED');
  assert.deepEqual(events, [{ scope: { tenantId: second.tenantId, namespaceId: second.namespaceId }, event: { name: 'user_activated' } }]);
  assert.equal((await query(f, "SELECT * FROM h1_outbox WHERE tenant_id = ? AND event_type = 'membership.accepted'", [second.tenantId])).length, 1);
  assert.deepEqual(await query(f, 'SELECT * FROM h2_identities'), [f.person]);
  assert.deepEqual((await query(f, 'SELECT * FROM h2_identity_aliases')).map(r => ({ ...r })), [{ alias_email: alias, subject: f.person.subject }]);
  assert.deepEqual({ ...(await membership(f, second))[0] }, { ...placeholder, subject: f.person.subject, status: 'active', version: placeholder.version + 1 });
  const [accepted] = await query(f, 'SELECT * FROM h2_invitations WHERE tenant_id = ?', [second.tenantId]);
  assert.equal(accepted.subject, f.person.subject); assert.equal(accepted.accepted, 1);
  assert.equal((await query(f, 'SELECT * FROM h2_sessions')).length, 1);
  assert.equal((await f.auth.verify(f.session.token)).namespaceId, f.context.namespaceId);

  const third = await invite(f, 'Third');
  assert.equal((await query(f, 'SELECT * FROM h2_identities')).length, 1);
  assert.equal((await membership(f, third))[0].subject, f.person.subject);
  assert.deepEqual(await f.auth.enroll(third.token, f.password, 'local'), { enrollmentRequired: false });
  const input = { email: alias, name: 'Another name', role: 'reader' };
  await assert.rejects(f.provisioning.inviteMember('again', third.tenantId, input), { code: 'MEMBERSHIP_EXISTS' });
  await assert.rejects(f.provisioning.inviteTenantMember(f.context, input), { code: 'MEMBERSHIP_EXISTS' });
  await query(f, "UPDATE h2_memberships SET status = 'removed' WHERE tenant_id = ?", [third.tenantId]);
  await assert.rejects(f.provisioning.inviteMember('removed', third.tenantId, input), { code: 'MEMBERSHIP_REMOVED' });
  const foreign = await invite(f, 'Foreign', 'foreign@example.test');
  const direct = await f.auth.login(alias.toUpperCase(), f.password, f.code(), second.tenantId, 'local'); f.advance();
  assert.deepEqual(await f.auth.verify(direct.token), { namespaceId: second.namespaceId, userId: placeholder.user_id });
  assert.ok(!JSON.stringify(direct).includes(alias));
  const picker = await f.auth.login(alias, f.password, f.code(), undefined, 'local');
  assert.equal(picker.email, f.email); assert.ok(!JSON.stringify(picker).includes(alias));
  assert.deepEqual(new Set(picker.workspaces.map(w => w.tenantId)), new Set([f.tenant.tenantId, second.tenantId]));
  for (const id of [foreign.tenantId, 'nonexistent']) await assert.rejects(f.auth.completeLogin(picker.selectionToken, id, 'local'), denied);
  const selected = await f.auth.completeLogin(picker.selectionToken, second.tenantId, 'local');
  assert.ok(!JSON.stringify(selected).includes(alias));
  assert.equal((await f.auth.verify(selected.token)).userId, placeholder.user_id);
  assert.ok((await query(f, 'SELECT subject FROM h2_sessions')).every(r => r.subject === f.person.subject));
});

test('#514 both unknown addresses give the same generic denial and aliases share the primary attempt limit', async t => {
  const f = await authFixture(t);
  for (const email of [alias, 'unknown@example.test']) {
    await assert.rejects(f.auth.login(email, f.password, f.code(), undefined, 'local'), { ...denied, message: denied.code, detail: undefined });
  }
  await query(f, 'INSERT INTO h2_identity_aliases SELECT ?, subject FROM h2_identities', [alias]);
  for (let i = 0; i < 9; i++) await f.auth.limit(f.email, 'peer');
  const session = await f.auth.login(alias, f.password, f.code(), undefined, 'local'); f.advance();
  assert.equal(session.tenantId, f.tenant.tenantId); assert.equal(session.selectionRequired, undefined);
  for (const email of [f.email, alias]) {
    await assert.rejects(f.auth.login(email, f.password, f.code(), undefined, 'another'), { code: 'AUTH_RATE_LIMITED', status: 429 });
  }
});

test('#514 an enrolling or active identity cannot be claimed even with its emailed token', async t => {
  const f = await signedIn(t), second = await invite(f, 'Enrolled');
  const password = randomBytes(24).toString('base64');
  const enrollment = await f.auth.enroll(second.token, password, 'peer');
  const accept = () => f.auth.acceptInvitation(f.context, second.token, 'local');
  await assert.rejects(accept(), mismatch);
  await f.auth.accept(second.token, password, totp(decode32(enrollment.secret), Math.floor(f.clock() / 30000)), 'peer');
  const another = await invite(f, 'Another');
  await assert.rejects(f.auth.acceptInvitation(f.context, another.token, 'local'), mismatch);
  assert.deepEqual(await query(f, 'SELECT * FROM h2_identity_aliases'), []);
  assert.equal((await query(f, 'SELECT * FROM h2_identities')).length, 2);
});

test('#514 another membership, even removed, prevents an invitation from linking an address', async t => {
  const f = await signedIn(t), second = await invite(f, 'Second'), third = await invite(f, 'Third');
  for (const status of ['invited', 'removed']) {
    await query(f, 'UPDATE h2_memberships SET status = ? WHERE tenant_id = ?', [status, third.tenantId]);
    await assert.rejects(f.auth.acceptInvitation(f.context, second.token, 'local'), mismatch);
  }
  assert.deepEqual(await query(f, 'SELECT * FROM h2_identity_aliases'), []);
  assert.equal((await membership(f, second))[0].status, 'invited');
});

test('#514 same-tenant collisions, legacy proof, extra credentials, invitations and sessions fail closed', async t => {
  const f = await signedIn(t);
  const collision = await f.provisioning.inviteTenantMember(f.context, { email: 'local@example.test', name: 'Local', role: 'reader' });
  await assert.rejects(f.auth.acceptInvitation(f.context, mailed(f.mail), 'local'), mismatch);
  await assert.rejects(f.auth.acceptInvitation(f.context, collision.token, 'local'), mismatch);
  const second = await invite(f, 'Second'), [placeholder] = await membership(f, second);
  const accept = () => f.auth.acceptInvitation(f.context, second.token, 'local');
  const update = (sql, params = []) => query(f, sql + ' WHERE subject = ?', [...params, placeholder.subject]);
  await update('UPDATE h2_invitations SET invited_email = NULL');
  await assert.rejects(accept(), mismatch);
  await update('UPDATE h2_invitations SET invited_email = ?', [alias]);
  for (const field of ['password_hash', 'totp_secret']) {
    await update(`UPDATE h2_identities SET ${field} = 'unexpected'`);
    await assert.rejects(accept(), mismatch);
    await update(`UPDATE h2_identities SET ${field} = NULL`);
  }
  await query(f, `INSERT INTO h2_invitations (invitation_id,subject,tenant_id,token_hash,token_secret,expires_at)
    VALUES ('extra',?,?,'extra-hash','',0)`, [placeholder.subject, second.tenantId]);
  await assert.rejects(accept(), mismatch);
  await query(f, "DELETE FROM h2_invitations WHERE invitation_id = 'extra'");
  await query(f, `INSERT INTO h2_sessions SELECT 'extra',?,?,?, ?,issuer,audience,origin,expires_at,key_id,
    membership_version,authorization_revision,policy_revision,configuration_revision,1 FROM h2_sessions`,
  [placeholder.subject, second.tenantId, second.namespaceId, placeholder.user_id]);
  await assert.rejects(accept(), mismatch);
  assert.deepEqual(await query(f, 'SELECT * FROM h2_identity_aliases'), []);
  assert.deepEqual(await membership(f, second), [placeholder]);
});

test('#514 failed activation rolls back the alias, invitation, membership and placeholder together', async t => {
  const f = await signedIn(t), second = await invite(f, 'Second');
  const state = () => Promise.all(['h2_identities', 'h2_identity_aliases', 'h2_memberships', 'h2_invitations'].map(table => query(f, 'SELECT * FROM ' + table)));
  const before = await state();
  await query(f, `CREATE TRIGGER fail_event BEFORE INSERT ON h1_outbox WHEN NEW.event_type = 'membership.accepted'
    BEGIN SELECT RAISE(ABORT, 'event unavailable'); END`);
  await assert.rejects(f.auth.acceptInvitation(f.context, second.token, 'local'), /event unavailable/);
  assert.deepEqual(await state(), before);
});

test('#514 only the mailed link proves control when accepting a tenant administrator invitation', async t => {
  const f = await signedIn(t), other = await invite(f, 'Another', 'another@example.test');
  const password = randomBytes(24).toString('base64');
  const enrollment = await f.auth.enroll(other.token, password, 'other');
  const code = () => totp(decode32(enrollment.secret), Math.floor(f.clock() / 30000));
  await f.auth.accept(other.token, password, code(), 'other'); f.advance();
  const login = await f.auth.login('another@example.test', password, code(), other.tenantId, 'other');
  const admin = await new TenantMetadata(f.db, f.db).authenticate(login.token, token => f.auth.verify(token));
  const { token } = await f.provisioning.inviteTenantMember(admin, { email: alias, name: 'Reader', role: 'reader' });
  const original = mailed(f.mail);
  await assert.rejects(f.auth.acceptInvitation(f.context, token, 'local'), mismatch);
  await assert.rejects(f.auth.acceptInvitation({ ...f.context, delegated: true }, original, 'local'), mismatch);
  assert.deepEqual(await query(f, 'SELECT * FROM h2_identity_aliases'), []);
  assert.deepEqual(await f.auth.acceptInvitation(f.context, original, 'local'), { accepted: true });
  assert.equal((await query(f, 'SELECT subject FROM h2_identity_aliases WHERE alias_email = ?', [alias]))[0].subject, f.person.subject);
  assert.deepEqual(await f.provisioning.listTenantInvitations(admin), []);
});

test('#514 tenant admins see only the invited address and local user data, never the other addresses or memberships', async t => {
  const f = await h8Fixture(t), mail = new StubMailTransport();
  await query(f, "INSERT INTO h2_identity_aliases VALUES (?, 'two'), ('hidden@example.test', 'two')", [alias]);
  const { request } = await serveH8(t, f, { mailTransport: mail });
  const headers = { authorization: 'one' }, input = { email: alias, name: 'A local reader', role: 'reader' };
  const result = await request('/api/invitations', { method: 'POST', headers, body: input });
  assert.equal(result.status, 201);
  const { invitation } = result.body;
  assert.deepEqual(invitation, { ...input, id: invitation.id, expiresAt: invitation.expiresAt, namespaceId: 'one' });
  assert.deepEqual(mail.messages[0].to, [alias]);
  assert.equal((await query(f, 'SELECT * FROM h2_identities')).length, 2);
  const [member] = await query(f, "SELECT * FROM h2_memberships WHERE tenant_id = 'tenant-one' AND subject = 'two'");
  assert.equal(member.status, 'invited');
  const pending = await request('/api/invitations', { headers }), users = await request('/api/users', { headers });
  assert.deepEqual(pending.body, [invitation]);
  assert.deepEqual(users.body.find(u => u.id === member.user_id), { id: member.user_id, name: input.name, namespaceId: 'one', role: 'reader', lastActivityAt: null });
  assert.doesNotMatch(JSON.stringify([result.body, pending.body, users.body]), /alias|subject|two@example|hidden@example|tenant-two/i);
  assert.ok(!JSON.stringify(users.body).includes(alias));
});

test('#514 primary takes precedence, aliases are unique and reference a real identity', async t => {
  const f = await h8Fixture(t);
  await query(f, "INSERT INTO h2_identity_aliases VALUES ('one@example.test', 'two')");
  const row = await f.db.transaction(c => resolveIdentityByEmail(c, 'ONE@example.test'));
  assert.equal(row.subject, 'one');
  await assert.rejects(query(f, "INSERT INTO h2_identity_aliases VALUES ('one@example.test', 'one')"), { code: 'METADATA_CONFLICT' });
  await assert.rejects(query(f, "INSERT INTO h2_identity_aliases VALUES ('unused@example.test', 'missing')"), { code: 'METADATA_REFERENCE_INVALID' });
});

test('#514 pre-upgrade invitations retain delivery to the original primary address', async t => {
  const f = await authFixture(t);
  const input = { email: alias, name: 'Pending', role: 'reader' };
  await f.provisioning.inviteMember('legacy', f.tenant.tenantId, input);
  const token = mailed(f.mail);
  await query(f, 'UPDATE h2_invitations SET delivered = 0 WHERE token_hash = ?', [digest(token)]);
  await query(f, 'DROP INDEX h2_invitations_copy_token');
  await query(f, 'ALTER TABLE h2_invitations DROP COLUMN copy_token_hash');
  await query(f, 'ALTER TABLE h2_invitations DROP COLUMN invited_email');
  await initializeAuth(f.db);
  await f.provisioning.inviteMember('legacy', f.tenant.tenantId, input);
  assert.deepEqual(f.mail.messages.at(-1).to, [alias]); assert.equal(mailed(f.mail), token);
});
