import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { authFixture, database } from './hosted-helpers.mjs';
import { initializeAuth } from '../dist/auth-schema.js';
import { HostedAuth, activateAuthKey } from '../dist/hosted-auth.js';
import { digest } from '../dist/auth-crypto.js';
import { HostedProvisioning } from '../dist/hosted-provisioning.js';
import { SqliteMetadataDatabase } from '../dist/metadata-db.js';
import { StubMailTransport } from '../dist/mail.js';

test('Issue #503: new and upgraded memberships start with null activity and reinitialization preserves recorded times', async t => {
  const f = await authFixture(t);
  const membership = async () => (await f.db.transaction(c => c.query('SELECT * FROM h2_memberships')))[0];
  const original = await membership();
  assert.equal(original.last_activity_at, null);
  await f.db.transaction(c => c.query('ALTER TABLE h2_memberships DROP COLUMN last_activity_at'));
  await initializeAuth(f.db);
  assert.deepEqual(await membership(), original);
  await f.db.transaction(c => c.query('UPDATE h2_memberships SET last_activity_at = ?', [f.clock()]));
  await initializeAuth(f.db);
  assert.equal((await membership()).last_activity_at, f.clock());
});

test('Issue #503: the throttle skips the activity write across sessions and isolates workspaces for one identity', async t => {
  const f = await authFixture(t);
  const other = await f.provisioning.provision('onboard-two', { ...f.input, name: 'Second', displayName: 'Second' });
  const invitation = f.mail.messages.at(-1).html.match(/<code>([^<]+)<\/code>/)[1];
  await f.auth.accept(invitation, f.password, f.code(), 'local');
  f.advance();
  const first = await f.login(), second = await f.login();
  const writes = [];
  const transaction = f.db.transaction.bind(f.db);
  t.mock.method(f.db, 'transaction', work => transaction(c => work({ query(sql, values) {
    if (/UPDATE h2_memberships SET last_activity_at/i.test(sql)) writes.push(sql);
    return c.query(sql, values);
  } })));
  const activity = async tenantId => (await transaction(c => c.query('SELECT last_activity_at FROM h2_memberships WHERE tenant_id = ?', [tenantId])))[0].last_activity_at;
  const firstTime = f.clock();
  await f.auth.verify(first.token);
  f.advance();
  await f.auth.verify(second.token);
  assert.equal(writes.length, 1);
  assert.equal(await activity(f.tenant.tenantId), firstTime);
  assert.equal(await activity(other.tenantId), null);
  const switched = await f.auth.switchTenant(second.token, other.tenantId);
  await f.auth.verify(switched.token);
  assert.equal(await activity(other.tenantId), f.clock());
  assert.equal(await activity(f.tenant.tenantId), firstTime);
  f.advance(300000);
  await transaction(c => c.query("UPDATE h2_memberships SET status = 'removed' WHERE tenant_id = ?", [other.tenantId]));
  await assert.rejects(f.auth.verify(switched.token), { code: 'AUTHENTICATION_FAILED' });
  assert.equal(writes.length, 2);
});

test('Issue #503: activity write failure leaves admission and cookie rotation intact, and a stale cookie probe records nothing', async t => {
  const f = await authFixture(t), session = await f.login();
  const query = sql => f.db.transaction(c => c.query(sql));
  const activity = async () => (await query('SELECT last_activity_at FROM h2_memberships'))[0].last_activity_at;
  await query(`CREATE TRIGGER reject_activity BEFORE UPDATE OF last_activity_at ON h2_memberships
    BEGIN SELECT RAISE(ABORT, 'activity unavailable'); END`);
  assert.equal((await f.auth.verify(session.token)).namespaceId, f.tenant.namespaceId);
  const restored = await f.auth.restore(session.refreshToken);
  await assert.rejects(f.auth.verify(session.token), { code: 'AUTHENTICATION_FAILED' });
  assert.equal(await activity(), null);
  await query('DROP TRIGGER reject_activity');
  assert.equal(await f.auth.restoreSuperseded(session.refreshToken), true);
  assert.equal(await activity(), null);
  await f.auth.restore(restored.refreshToken);
  assert.equal(await activity(), f.clock());
});

test('H2 preprovisioned enrollment is confirmed by MFA, cannot reset credentials and replays without issuing sessions', async t => {
  const f = await authFixture(t);
  assert.deepEqual(await f.auth.accept(f.invitation, f.password, f.code(), 'local'), { accepted: true });
  assert.deepEqual(await f.auth.enroll(f.invitation, f.password, 'local'), { enrollmentRequired: false });
  assert.equal((await f.db.transaction(c => c.query('SELECT * FROM h2_sessions'))).length, 0);
  await assert.rejects(f.auth.login('unknown@example.test', f.password, f.code(), f.tenant.tenantId, 'local'), { code: 'AUTHENTICATION_FAILED' });
  await assert.rejects(f.auth.login(f.email, f.password + 'x', f.code(), f.tenant.tenantId, 'local'), { code: 'AUTHENTICATION_FAILED' });
  await assert.rejects(f.auth.login(f.email, f.password, '000000', f.tenant.tenantId, 'local'), { code: 'AUTHENTICATION_FAILED' });
  await assert.rejects(f.auth.login(f.email, f.password, f.code(), 'missing', 'local'), { code: 'AUTHENTICATION_FAILED' });
  const session = await f.login(); assert.equal((await f.auth.verify(session.token)).namespaceId, f.tenant.namespaceId);
  const [identity] = await f.db.transaction(c => c.query('SELECT * FROM h2_identities'));
  assert.ok(!JSON.stringify(identity).includes(f.password)); assert.ok(!JSON.stringify(identity).includes(f.secret.toString('base64')));
  assert.equal((await f.db.transaction(c => c.query('SELECT * FROM h2_identities'))).length, 1);
});
test('H2 login and acceptance refuse inactive invitations, unconfirmed MFA, expired and removed memberships', async t => {
  const { db, config } = await database(t), mail = new StubMailTransport(); let now = 1800000000000;
  const auth = await HostedAuth.create(db, config, () => now), provision = new HostedProvisioning(db, config, mail, () => now);
  const email = 'new@example.test', password = randomBytes(24).toString('base64');
  const tenant = await provision.provision('new', { name: 'New', displayName: 'New', administrator: { email, name: 'New' } });
  const token = mail.messages[0].html.match(/<code>([^<]+)<\/code>/)[1];
  await assert.rejects(auth.login(email, password, '123456', tenant.tenantId, 'local'), { code: 'AUTHENTICATION_FAILED' });
  await auth.enroll(token, password, 'local');
  await assert.rejects(auth.enroll(token, password + 'x', 'local'), { code: 'AUTHENTICATION_FAILED' });
  await assert.rejects(auth.login(email, password, '123456', tenant.tenantId, 'local'), { code: 'AUTHENTICATION_FAILED' });
  await assert.rejects(auth.accept(token, password, '123456', 'local'), { code: 'AUTHENTICATION_FAILED' });
  now += config.invitationSeconds * 1000;
  await assert.rejects(auth.enroll(token, password, 'local'), { code: 'AUTHENTICATION_FAILED' });
});
test('H2 sessions survive a process restart; forgery, wrong issuer/audience/origin and expiry fail closed', async t => {
  const f = await authFixture(t), session = await f.login();
  const second = new SqliteMetadataDatabase(f.path); t.after(() => second.close());
  const restarted = await HostedAuth.create(second, f.config, f.clock);
  assert.deepEqual(await restarted.verify(session.token), await f.auth.verify(session.token));
  for (const token of [session.token + 'x', 'forged', session.token.replace('h2.', 'h1.'), session.token.replace('.test-key.', '.other-key.')]) await assert.rejects(restarted.verify(token), { code: 'AUTHENTICATION_FAILED' });
  for (const field of ['issuer', 'audience', 'origin']) {
    const other = await HostedAuth.create(second, { ...f.config, [field]: 'wrong' }, f.clock);
    await assert.rejects(other.verify(session.token), { code: 'AUTHENTICATION_FAILED' });
  }
  f.advance(f.config.sessionSeconds * 1000);
  await assert.rejects(restarted.verify(session.token), { code: 'AUTHENTICATION_FAILED' });
});
test('H2 TOTP consumption is atomic across concurrent logins', async t => {
  const f = await authFixture(t), code = f.code();
  const results = await Promise.allSettled([1, 2].map(() => f.auth.login(f.email, f.password, code, f.tenant.tenantId, 'local')));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'AUTHENTICATION_FAILED');
});
test('H2 tenant switching verifies preprovisioned membership and revokes the old session atomically', async t => {
  const f = await authFixture(t);
  const other = await f.provisioning.provision('onboard-two', { ...f.input, name: 'Second tenant', displayName: 'Second tenant' });
  const token = f.mail.messages[1].html.match(/<code>([^<]+)<\/code>/)[1];
  let session = await f.login();
  await assert.rejects(f.auth.switchTenant(session.token, other.tenantId), { code: 'AUTHENTICATION_FAILED' });
  assert.ok(await f.auth.verify(session.token));
  await f.auth.accept(token, f.password, f.code(), 'local'); f.advance();
  const switched = await f.auth.switchTenant(session.token, other.tenantId);
  assert.equal(switched.expiresAt, session.expiresAt, 'Switching cannot renew the authenticated session lifetime');
  assert.equal((await f.auth.verify(switched.token)).namespaceId, other.namespaceId);
  await assert.rejects(f.auth.verify(session.token), { code: 'AUTHENTICATION_FAILED' });
  await f.auth.logout(switched.token);
  await assert.rejects(f.auth.verify(switched.token), { code: 'AUTHENTICATION_FAILED' });
  assert.equal((await f.db.transaction(c => c.query('SELECT * FROM h2_identities'))).length, 1);
});
test('H2 configuration changes preserve sessions; suspension/resume, security revisions, membership removal and signing-key rotation invalidate them', async t => {
  const f = await authFixture(t); let session = await f.login();
  let state = await f.provisioning.operator.tenant(f.tenant.tenantId);
  await f.provisioning.operator.transition('suspend', state.tenantId, 'suspend', state.version);
  await assert.rejects(f.auth.verify(session.token), { code: 'AUTHENTICATION_FAILED' });
  state = await f.provisioning.operator.tenant(state.tenantId);
  await f.provisioning.operator.transition('resume', state.tenantId, 'resume', state.version);
  await assert.rejects(f.auth.verify(session.token), { code: 'AUTHENTICATION_FAILED' });
  session = await f.login();
  const beforeConfiguration = await f.auth.verify(session.token);
  await f.db.transaction(c => c.query('UPDATE h1_revisions SET configuration = configuration + 1 WHERE tenant_id = ?', [state.tenantId]));
  assert.deepEqual(await f.auth.verify(session.token), beforeConfiguration);
  for (const field of ['authorization', 'policy']) {
    session = await f.login();
    await f.db.transaction(c => c.query(`UPDATE h1_revisions SET "${field}" = "${field}" + 1 WHERE tenant_id = ?`, [state.tenantId]));
    await assert.rejects(f.auth.verify(session.token), { code: 'AUTHENTICATION_FAILED' });
  }
  session = await f.login();
  const next = { ...f.config, keyId: 'rotated', signingKey: randomBytes(32) };
  await activateAuthKey(f.db, next);
  await assert.rejects(f.auth.verify(session.token), { code: 'AUTH_KEY_REVOKED' });
  await assert.rejects(HostedAuth.create(f.db, f.config, f.clock), { code: 'AUTH_KEY_REVOKED' });
  await assert.rejects(activateAuthKey(f.db, f.config), { code: 'AUTH_KEY_REUSED' });
  const current = await HostedAuth.create(f.db, next, f.clock);
  session = await current.login(f.email, f.password, f.code(), state.tenantId, 'local');
  const identity = await current.verify(session.token);
  await f.provisioning.removeMember(state.tenantId, identity.userId);
  await assert.rejects(current.verify(session.token), { code: 'AUTHENTICATION_FAILED' });
  f.advance(); await assert.rejects(current.login(f.email, f.password, f.code(), state.tenantId, 'local'), { code: 'AUTHENTICATION_FAILED' });
});
test('H2 durable rate limits survive restart and recover only after their window', async t => {
  const { db, config } = await database(t); let now = 1800000000000;
  let auth = await HostedAuth.create(db, config, () => now);
  for (let i = 0; i < 10; i++) await auth.limit('same-account', 'peer');
  auth = await HostedAuth.create(db, config, () => now);
  await assert.rejects(auth.limit('same-account', 'different-peer'), { code: 'AUTH_RATE_LIMITED' });
  for (let i = 0; i < 40; i++) await auth.limit(`other-${i}`, 'peer');
  await assert.rejects(auth.limit('other-final', 'peer'), { code: 'AUTH_RATE_LIMITED' });
  now += 900000; await auth.limit('same-account', 'peer');
});
test('H2 one peer cannot exhaust the global rate-limit bucket (#410)', async t => {
  const { db, config } = await database(t); const now = 1800000000000;
  const auth = await HostedAuth.create(db, config, () => now);
  // Drive 201 attempts from a single peer with distinct principals: only the
  // first 50 pass the peer cap; the rest are peer-denied and must not burn
  // the global bucket.
  for (let i = 0; i < 50; i++) await auth.limit(`attacker-${i}`, 'attacker-peer');
  for (let i = 50; i < 201; i++) await assert.rejects(auth.limit(`attacker-${i}`, 'attacker-peer'), { code: 'AUTH_RATE_LIMITED' });
  // A login from a second peer/principal is not denied by the global bucket.
  await auth.limit('victim@example.test', 'victim-peer');
});
test('H2 one principal cannot exhaust the global rate-limit bucket (#410)', async t => {
  const { db, config } = await database(t); const now = 1800000000000;
  const auth = await HostedAuth.create(db, config, () => now);
  // One principal attacking from many peers: only the first 10 pass the
  // principal cap; the rest are principal-denied and must not burn global.
  for (let i = 0; i < 10; i++) await auth.limit('target@example.test', `peer-${i}`);
  for (let i = 10; i < 201; i++) await assert.rejects(auth.limit('target@example.test', `peer-${i}`), { code: 'AUTH_RATE_LIMITED' });
  await auth.limit('other@example.test', 'other-peer');
});
test('H2 a global denial does not consume peer or principal quota (#410)', async t => {
  const { db, config } = await database(t); let now = 1800000000000;
  const auth = await HostedAuth.create(db, config, () => now);
  for (let i = 0; i < 200; i++) await auth.limit(`principal-${i}`, `peer-${i}`);
  // Ten minutes later the late principal is denied by global alone, ten times.
  // Its own bucket window starts now, so without a refund those global denials
  // would still lock it out after the global window expires.
  now += 600000;
  for (let i = 0; i < 10; i++) await assert.rejects(auth.limit('late@example.test', 'late-peer'), { code: 'AUTH_RATE_LIMITED' });
  // The global window (started at the first fill) expires; the refunded late
  // attempts consumed none of the late principal's own quota (#433: a bucket
  // refunded to zero is deleted outright, so nothing of it lingers either).
  now += 300001;
  for (let i = 0; i < 10; i++) await auth.limit('late@example.test', 'late-peer');
});
test('H2 distributed attempts across many peers still trip the global bucket (#410)', async t => {
  const { db, config } = await database(t); const now = 1800000000000;
  const auth = await HostedAuth.create(db, config, () => now);
  for (let i = 0; i < 200; i++) await auth.limit(`principal-${i}`, `peer-${i}`);
  await assert.rejects(auth.limit('principal-final', 'peer-final'), { code: 'AUTH_RATE_LIMITED' });
});
test('H2 refunded attempts leave no zero-count bucket rows behind (#433)', async t => {
  const { db, config } = await database(t); const now = 1800000000000;
  const auth = await HostedAuth.create(db, config, () => now);
  const rows = () => db.transaction(c => c.query('SELECT * FROM h2_attempts'));
  for (let i = 0; i < 200; i++) await auth.limit(`principal-${i}`, `peer-${i}`);
  // 200 peer rows + 200 principal rows + the global row.
  assert.equal((await rows()).length, 401);
  // Under a saturated global bucket, every fresh principal/peer pair is
  // global-denied and refunded: none of them may leave a row behind,
  // however many distinct principals the attacker rotates through.
  for (let i = 0; i < 50; i++) await assert.rejects(auth.limit(`fresh-${i}`, `fresh-peer-${i}`), { code: 'AUTH_RATE_LIMITED' });
  const after = await rows();
  assert.equal(after.length, 401);
  assert.equal(after.filter(row => Number(row.attempts) <= 0).length, 0);
  // A principal-denied attempt likewise removes the peer bucket it minted:
  // the capped principal's own row keeps its count, the new peer row is gone.
  const fresh = await database(t);
  const auth2 = await HostedAuth.create(fresh.db, fresh.config, () => now);
  const rows2 = () => fresh.db.transaction(c => c.query('SELECT * FROM h2_attempts'));
  for (let i = 0; i < 10; i++) await auth2.limit('capped@example.test', `cap-peer-${i}`);
  const before = (await rows2()).length;
  await assert.rejects(auth2.limit('capped@example.test', 'brand-new-peer'), { code: 'AUTH_RATE_LIMITED' });
  assert.equal((await rows2()).length, before);
  assert.equal((await rows2()).filter(row => Number(row.attempts) <= 0).length, 0);
  // A bucket with a positive balance survives a refund intact: only the
  // refunded charge is removed, and its original window start is kept.
  const third = await database(t); let now3 = 1800000000000;
  const auth3 = await HostedAuth.create(third.db, third.config, () => now3);
  const read3 = name => third.db.transaction(async c => (await c.query('SELECT attempts, window_start FROM h2_attempts WHERE bucket = ?', [digest(name)]))[0]);
  await auth3.limit('existing', 'existing-peer'); await auth3.limit('existing', 'existing-peer');
  const principalBefore = await read3('principal:existing'), peerBefore = await read3('peer:existing-peer');
  await third.db.transaction(c => c.query('UPDATE h2_attempts SET attempts = 200 WHERE bucket = ?', [digest('global')]));
  now3 += 60000;
  await assert.rejects(auth3.limit('existing', 'existing-peer'), { code: 'AUTH_RATE_LIMITED' });
  const principalAfter = await read3('principal:existing'), peerAfter = await read3('peer:existing-peer');
  assert.equal(Number(principalAfter.attempts), Number(principalBefore.attempts));
  assert.equal(Number(principalAfter.window_start), Number(principalBefore.window_start));
  assert.equal(Number(peerAfter.attempts), Number(peerBefore.attempts));
  assert.equal(Number(peerAfter.window_start), Number(peerBefore.window_start));
});
test('H2 onboarding is idempotent, secret-free in responses, durable before delivery and resumes failed delivery', async t => {
  const { db, config } = await database(t); const mail = new StubMailTransport(); let fail = true;
  const provision = new HostedProvisioning(db, config, { configured: true, async send(message) { if (fail) throw Error('stub failure'); await mail.send(message); } });
  const input = { name: 'Retry', displayName: 'Retry', administrator: { email: 'retry@example.test', name: 'Retry' } };
  await assert.rejects(provision.provision('retry', input), /stub failure/);
  const [state] = await db.transaction(c => c.query('SELECT * FROM h1_tenants'));
  assert.equal(state.state, 'provisioning'); assert.equal((await db.transaction(c => c.query('SELECT * FROM h2_memberships'))).length, 1);
  fail = false; const completed = await provision.provision('retry', input);
  assert.deepEqual(await provision.provision('retry', input), completed); assert.equal(mail.messages.length, 1);
  await assert.rejects(provision.provision('retry', { ...input, name: 'Changed' }), { code: 'OPERATION_ID_REUSED' });
  assert.equal((await db.transaction(c => c.query('SELECT * FROM h1_tenants'))).length, 1);
  assert.ok(!/token|password|secret|email/i.test(JSON.stringify(completed)));
});

test('Issue #152: invitation mail leads with the browser link and retains the automation token', async t => {
  const { db, config } = await database(t), mail = new StubMailTransport();
  const provision = new HostedProvisioning(db, config, mail);
  const tenant = await provision.provision('browser-mail', {name:'Browser & workspace', displayName: 'Browser & workspace', administrator:{email:'browser@example.test',name:'Admin'}});
  await provision.inviteMember('browser-reader',tenant.tenantId,{email:'reader@example.test',name:'Reader',role:'reader'});
  for (const message of mail.messages) {
    const token = message.html.match(/<code>([A-Za-z0-9_-]{43})<\/code>/)[1];
    const href = message.html.match(/href="([^"]+)"/)[1];
    assert.equal(href, `${config.origin}/#invite=${token}`);
    assert.equal(new URL(href).search,'');
    assert.match(message.html,/Set up your OpenSight account.*in your browser/);
    assert.match(message.html,/Workspace: Browser &amp; workspace/);
    assert.match(message.html,/already have an account, sign in/);
    assert.ok(message.html.indexOf('href=') < message.html.indexOf('enrollment API'));
    assert.doesNotMatch(message.html,/Use this single-use invitation token with/);
  }
});
