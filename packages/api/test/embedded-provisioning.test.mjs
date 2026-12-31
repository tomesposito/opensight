import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { totp } from '../dist/auth-crypto.js';
import { resourceArn } from '../dist/embed-sessions.js';
import { decode32 } from './hosted-helpers.mjs';
import { parentOrigin, sessionFixture } from './embed-session-helpers.mjs';
import { httpStack } from './embed-http-helpers.mjs';
import { readerMember, seedEmbedContent } from './embed-content-helpers.mjs';

const query = (f, sql, params) => f.db.transaction(c => c.query(sql, params));
const mailed = f => f.mail.messages.at(-1).html.match(/#invite=([\w-]+)/)[1];
const operator = f => 'Operator ' + f.hostedConfig.operatorKey.toString('base64url');
const response = ({ status, body }) => ({ status, body });
const registered = '/api/embedding/GenerateEmbedUrlForRegisteredUser';
const alias = 'confirmed@example.test';
const profile = { name: 'Product A reader', role: 'reader' };
const localUser = (namespaceId, userId) => resourceArn(namespaceId, 'user', userId);
const app = UserArn => ({ UserArn, ExperienceConfiguration: { FullApp: { InitialPath: '/data' } } });
const credentials = f => query(f, 'SELECT subject, email, password_hash, totp_secret, status FROM h2_identities ORDER BY subject');
const members = (f, subject) => query(f, 'SELECT * FROM h2_memberships WHERE subject = ?', [subject]);

// Use the same hosted API, identity store and embed key for both products.
// A new product can either invite A's administrator or start with its own.
async function products(t, shared = false) {
  const f = await sessionFixture(t);
  const email = shared ? f.email : 'product-b@example.test';
  const input = { name: 'Product B', displayName: 'Product B', administrator: { email: email.toUpperCase(), name: 'B administrator' } };
  const before = await credentials(f);
  const b = await f.provisioning.provision('product-b', input);
  const invitation = mailed(f);
  let password = f.password, code = f.code;
  if (shared) {
    assert.deepEqual(await credentials(f), before);
    assert.deepEqual(await f.auth.enroll(invitation, randomBytes(24).toString('base64'), 'local'), { enrollmentRequired: false });
  } else {
    password = randomBytes(24).toString('base64');
    const { secret } = await f.auth.enroll(invitation, password, 'local');
    code = () => totp(decode32(secret), Math.floor(f.clock() / 30000));
  }
  await f.auth.accept(invitation, password, code(), 'local'); f.advance();
  const loginB = async () => {
    const { token } = await f.auth.login(email, password, code(), b.tenantId, 'local'); f.advance();
    return 'Bearer ' + token;
  };
  f.policyInput.tenants.push({ ...f.policyInput.tenants[0], tenantId: b.tenantId });
  const { call } = await httpStack(t, f);
  assert.equal((await call('/api/embedding/config', 'PUT', f.config, await loginB(), { 'if-match': '"0"' })).status, 200);
  const [person] = await query(f, 'SELECT subject FROM h2_identities WHERE email = ?', [email]);
  const member = (await members(f, person.subject)).find(row => row.tenant_id === b.tenantId);
  return { ...f, call, before, inputB: input, b: { ...b, email, password, code, subject: person.subject, userId: member.user_id, api: await loginB() } };
}

async function open(f, api, arn) {
  const issued = await f.call(registered, 'POST', app(arn), api);
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  const id = issued.body.sessionId, root = '/api/embed/sessions/' + id;
  const redeemed = await f.call(root + '/redeem', 'POST', { bootstrap: new URL(issued.body.EmbedUrl).hash.slice(11),
    parentOrigin, channelId: randomBytes(24).toString('base64url') });
  assert.equal(redeemed.status, 200);
  const auth = 'Embed ' + redeemed.body.credential;
  const get = path => f.call(root + path, 'GET', undefined, auth);
  return { id, root, auth, get, bootstrap: new URL(issued.body.EmbedUrl).hash.slice(11) };
}

test('#514 registered products share a primary sign-in, with two local registrations and one private picker', async t => {
  const f = await products(t, true), { b } = f;
  assert.deepEqual(await credentials(f), f.before);
  const rows = await members(f, f.before[0].subject);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.status === 'active'));
  assert.notEqual(b.userId, f.identity.userId);
  const again = await f.provisioning.provision('product-b', f.inputB);
  assert.equal(again.tenantId, b.tenantId);
  await assert.rejects(f.provisioning.provision('product-b', { ...f.inputB, displayName: 'Elsewhere' }), { code: 'OPERATION_ID_REUSED' });
  assert.equal(f.mail.messages.length, 2);
  const aFrame = await open(f, 'Bearer ' + (await f.login()).token, f.arn('user', f.identity.userId));
  const bFrame = await open(f, b.api, localUser(b.namespaceId, b.userId));
  for (const [frame, tenant, name] of [[aFrame, f.tenant, f.input.administrator.name], [bFrame, b, f.inputB.administrator.name]]) {
    const member = rows.find(row => row.tenant_id === tenant.tenantId);
    assert.deepEqual(response(await frame.get('/app/session')), { status: 200, body: {
      id: member.user_id, tenantId: tenant.tenantId, namespaceId: tenant.namespaceId, name, role: 'administrator',
    } });
  }
  const picker = await f.call('/api/auth/login', 'POST', { email: f.email, password: f.password, code: f.code() });
  assert.equal(picker.body.selectionRequired, true);
  assert.deepEqual(picker.body.workspaces.map(w => w.tenantId).sort(), [f.tenant.tenantId, b.tenantId].sort());
});

for (const via of ['operator', 'tenant admin']) test(`#514 ${via} can register an existing viewer by verified alias without copying B's profile`, async t => {
  const f = await products(t), { b } = f;
  await query(f, 'INSERT INTO h2_identity_aliases VALUES (?, ?)', [alias, b.subject]);
  const before = await credentials(f);
  const api = 'Bearer ' + (await f.login()).token;
  const invite = input => via === 'operator'
    ? f.call('/api/host/tenants/' + f.tenant.tenantId + '/invitations', 'POST', input, operator(f), { 'idempotency-key': 'register' })
    : f.call('/api/invitations', 'POST', input, api);
  const input = { ...profile, email: alias.toUpperCase() };
  const created = await invite(input);
  assert.equal(created.status, 201);
  assert.deepEqual(f.mail.messages.at(-1).to, [alias]);
  const token = mailed(f);
  if (via === 'operator') {
    assert.deepEqual(response(await invite(input)), response(created));
    assert.equal((await invite({ ...input, role: 'author' })).body.errorCode, 'OPERATION_ID_REUSED');
  } else {
    assert.equal((await invite(input)).body.errorCode, 'MEMBERSHIP_EXISTS');
  }
  assert.equal(f.mail.messages.length, 3);
  const rows = await members(f, b.subject);
  assert.equal(rows.length, 2);
  const local = rows.find(row => row.tenant_id === f.tenant.tenantId);
  assert.equal(local.status, 'invited');
  const arn = f.arn('user', local.user_id), issuer = 'Bearer ' + (await f.login()).token;
  assert.equal((await f.call(registered, 'POST', app(arn), issuer)).body.errorCode, 'EMBED_SUBJECT_UNRESOLVED');
  assert.deepEqual(response(await f.call('/api/invitations/accept', 'POST', { token }, b.api)), { status: 200, body: { accepted: true } });
  assert.deepEqual(await credentials(f), before);
  const aFrame = await open(f, issuer, arn), bFrame = await open(f, b.api, localUser(b.namespaceId, b.userId));
  assert.deepEqual((await aFrame.get('/app/session')).body, { ...profile, id: local.user_id, namespaceId: f.tenant.namespaceId, tenantId: f.tenant.tenantId });
  assert.equal((await f.call(aFrame.root + '/app/route', 'POST', { path: '/analyses/author' }, aFrame.auth)).body.errorCode, 'EMBED_AUTHOR_REQUIRED');
  assert.deepEqual((await bFrame.get('/app/session')).body, { name: f.inputB.administrator.name, role: 'administrator', id: b.userId, namespaceId: b.namespaceId, tenantId: b.tenantId });
});

test('#514 a colliding address cannot create a third identity, a local registration or an embed grant', async t => {
  const f = await sessionFixture(t), { call } = await httpStack(t, f);
  const api = 'Bearer ' + (await f.login()).token;
  // Case-distinct legacy imports can coexist under the exact email uniqueness constraint.
  const email = 'duplicate@example.test';
  await query(f, "INSERT INTO h2_identities(subject,email,status) VALUES ('first',?,'active'),('second',?,'active')", [email, email.toUpperCase()]);
  const before = await credentials(f), input = { ...profile, email };
  const headers = { 'idempotency-key': 'refused' };
  assert.equal((await call('/api/host/tenants', 'POST', { ...f.input, displayName: 'Blocked', administrator: { name: 'Blocked', email } }, operator(f), headers)).body.errorCode, 'AUTHENTICATION_FAILED');
  assert.equal((await call('/api/host/tenants/' + f.tenant.tenantId + '/invitations', 'POST', input, operator(f), headers)).body.errorCode, 'AUTHENTICATION_FAILED');
  assert.deepEqual(response(await call('/api/invitations', 'POST', input, api)), { status: 400, body: { errorCode: 'METADATA_INVALID' } });
  for (const id of ['first', 'second']) assert.equal((await call(registered, 'POST', app(f.arn('user', id)), api)).body.errorCode, 'EMBED_SUBJECT_UNRESOLVED');
  assert.deepEqual(await credentials(f), before);
  assert.equal((await query(f, 'SELECT * FROM h2_memberships')).length, 1);
  assert.equal((await query(f, 'SELECT * FROM h2_requests')).length, 1);
  assert.deepEqual(await query(f, 'SELECT * FROM h6_sessions'), []);
  assert.equal(f.mail.messages.length, 1);
});

async function sameDenial(attempt, target, absent, status, errorCode) {
  const expected = { status, body: { errorCode } };
  for (const id of [absent, target]) {
    const result = await attempt(id);
    assert.deepEqual(response(result), expected);
    assert.equal(result.headers['set-cookie'], undefined);
  }
}

test('#514 a product backend cannot distinguish another registration or its session handles from missing ones', async t => {
  const f = await products(t, true), { call, b } = f;
  const api = 'Bearer ' + (await f.login()).token;
  const bArn = localUser(b.namespaceId, b.userId);
  const frame = await open(f, b.api, bArn);
  const issue = arn => call(registered, 'POST', app(arn), api);
  for (const arn of [bArn, f.arn('user', b.userId), f.arn('user', b.subject)]) {
    await sameDenial(issue, arn, f.arn('user', 'missing'), 403, 'EMBED_SUBJECT_UNRESOLVED');
  }
  for (const [method, suffix] of [['POST', '/renew'], ['DELETE', '']]) {
    await sameDenial(id => call('/api/embedding/sessions/' + id + suffix, method, {}, api),
      frame.id, 'x'.repeat(32), 404, 'RESOURCE_NOT_FOUND');
  }
  assert.equal((await frame.get('/app/session')).status, 200);
});

test('#514 a foreign frame credential cannot probe the other product even after removal or revocation', async t => {
  const f = await products(t, true), { call, b } = f;
  const a = await open(f, 'Bearer ' + (await f.login()).token, f.arn('user', f.identity.userId));
  const target = await open(f, b.api, localUser(b.namespaceId, b.userId));
  const second = await open(f, b.api, localUser(b.namespaceId, b.userId));
  // Check the timing-sensitive work deterministically. Even an active target
  // must be rejected before reading its membership or locking its tenant.
  const transaction = f.db.transaction.bind(f.db), statements = [];
  t.mock.method(f.db, 'transaction', (work, scope) => transaction(c => work({ query(sql, values) {
    statements.push(sql);
    return c.query(sql, values);
  } }), scope));
  const probe = async idToProbe => {
    statements.length = 0;
    await sameDenial(id => call('/api/embed/sessions/' + id + '/app/session', 'GET', undefined, a.auth),
      idToProbe, 'x'.repeat(32), 401, 'INVALID_EMBED_TOKEN');
    assert.equal(statements.length, 2);
    assert.equal(statements[0], statements[1]);
    assert.doesNotMatch(statements[0], /h2_memberships|h1_tenants/);
    await sameDenial(id => call('/api/embed/sessions/' + id + '/redeem', 'POST', {
      bootstrap: a.bootstrap, parentOrigin, channelId: 'c'.repeat(32),
    }), idToProbe, 'x'.repeat(32), 401, 'INVALID_EMBED_TOKEN');
  };
  await probe(target.id);
  assert.equal((await call('/api/embedding/sessions/' + second.id, 'DELETE', {}, b.api)).status, 200);
  assert.equal((await second.get('/status')).body.errorCode, 'EMBED_SESSION_REVOKED');
  await probe(second.id);
  await f.provisioning.removeMember(b.tenantId, b.userId);
  assert.equal((await target.get('/app/session')).body.errorCode, 'EMBED_SESSION_REVOKED');
  await probe(target.id);
  assert.equal((await a.get('/app/session')).status, 200);
});

const history = '/api/v1/workspace/action-history';
test('#514 linking a reader to B leaves A’s frame, admin lists, activity and audit history unchanged', async t => {
  const f = await products(t), { call, b } = f;
  const reader = await readerMember(f);
  const readerSession = await reader.login(), api = 'Bearer ' + (await f.login()).token;
  const a = await open(f, api, f.arn('user', reader.identity.userId));
  const other = await open(f, b.api, localUser(b.namespaceId, b.userId));
  const read = async path => {
    const result = await call(path, 'GET', undefined, api);
    assert.equal(result.status, 200);
    return result.body;
  };
  const snapshot = async () => ({
    users: await read('/api/users'), removed: await read('/api/users/removed'), pending: await read('/api/invitations'),
    namespaces: await read('/api/namespaces'), session: await read('/api/session'), merges: await read('/api/auth/merges'),
    audit: await read(history), frame: response(await a.get('/app/session')), status: response(await a.get('/status')),
    dashboards: response(await a.get('/app/api/v1/dashboards')),
  });
  const before = await snapshot();
  assert.equal(before.users.length, 2);
  assert.equal(before.dashboards.status, 200);
  assert.deepEqual(before.merges, { merges: [] });
  const events = () => query(f, "SELECT * FROM h8_audit WHERE action = 'embed.session.issued' ORDER BY event_id");
  const original = await events();
  assert.equal(original.length, 2);
  assert.ok(before.audit.items.every(item => item.tenantId === f.tenant.tenantId));
  assert.equal(before.audit.items.find(item => item.subject === a.id).detail.userId, reader.identity.userId);

  await query(f, 'INSERT INTO h2_identity_aliases VALUES (?, ?)', [alias, b.subject]);
  const { mergeId } = await f.auth.linkIdentity(readerSession.token, b.email, b.password, b.code(), 'local');
  assert.deepEqual(await events(), original);
  const [person] = await query(f, 'SELECT subject FROM h2_identity_aliases WHERE alias_email = ?', [alias]);
  assert.equal((await members(f, person.subject)).length, 2);
  assert.equal((await f.auth.listOwnMerges(readerSession.token))[0].mergeId, mergeId);
  const bSession = await f.auth.switchTenant((await reader.login()).token, b.tenantId);
  const bApi = 'Bearer ' + bSession.token;
  const newFrame = await open(f, bApi, localUser(b.namespaceId, b.userId));
  assert.equal((await newFrame.get('/app/session')).body.role, 'administrator');
  const bAudit = (await call(history, 'GET', undefined, bApi)).body.items;
  assert.ok(bAudit.every(item => item.tenantId === b.tenantId));
  for (const id of [other.id, newFrame.id]) assert.equal(bAudit.find(item => item.subject === id).actor, b.userId);
  assert.deepEqual(await snapshot(), before);
  for (const hidden of [b.tenantId, b.namespaceId, b.userId, b.subject, b.email, alias, f.inputB.administrator.name,
    person.subject, mergeId, other.id, newFrame.id]) assert.ok(!JSON.stringify(before).includes(hidden));
  for (const suffix of ['users', 'invitations', 'users/removed', 'v1/workspace/action-history']) {
    await sameDenial(ns => call('/api/namespaces/' + ns + '/' + suffix, 'GET', undefined, api),
      b.namespaceId, 'missing', 404, 'RESOURCE_NOT_FOUND');
  }
  await sameDenial(user => call('/api/users/' + user + '/reinstate', 'POST', {}, api), b.userId, 'missing', 404, 'RESOURCE_NOT_FOUND');
  await sameDenial(id => call('/api/host/tenants/' + id + '/users', 'GET', undefined, api), b.tenantId, 'missing', 403, 'OPERATOR_REQUIRED');
  assert.equal((await other.get('/app/session')).status, 401);
});

test('#514 an embed cannot reach the picker, switch products, or read account and operator records', async t => {
  const f = await products(t, true), { call, b } = f;
  const frame = await open(f, 'Bearer ' + (await f.login()).token, f.arn('user', f.identity.userId));
  const picker = await f.auth.login(f.email, f.password, f.code(), undefined, 'local');
  assert.equal(picker.workspaces.length, 2);
  for (const [path, method, body] of [
    ['/api/users', 'GET'], ['/api/auth/merges', 'GET'], ['/api/host/identity-collisions', 'GET'],
    ['/api/auth/switch', 'POST', { tenantId: b.tenantId }],
    ['/api/auth/login', 'POST', {}],
    ['/api/auth/login/select', 'POST', { selectionToken: picker.selectionToken, tenantId: b.tenantId }],
  ]) {
    assert.deepEqual(response(await call(frame.root + '/app' + path, method, body, frame.auth)),
      { status: 403, body: { errorCode: 'EMBED_SCOPE_DENIED' } });
    const direct = await call(path, method, body, frame.auth);
    assert.ok([400, 401, 403].includes(direct.status));
    assert.deepEqual(Object.keys(direct.body), ['errorCode']);
    assert.equal(direct.headers['set-cookie'], undefined);
  }
  for (const path of ['/login', '/workspaces', '/account', '/admin/users']) {
    assert.equal((await call(frame.root + '/app/route', 'POST', { path }, frame.auth)).body.errorCode, 'EMBED_SCOPE_DENIED');
  }
  await sameDenial(id => call('/api/auth/switch', 'POST', { tenantId: id }, frame.auth), b.tenantId, 'missing', 401, 'AUTHENTICATION_FAILED');
  await sameDenial(id => call('/api/auth/login/select', 'POST', { selectionToken: frame.auth.slice(6), tenantId: id }),
    b.tenantId, 'missing', 401, 'AUTHENTICATION_FAILED');
  const selected = await f.auth.completeLogin(picker.selectionToken, b.tenantId, 'local');
  assert.equal((await f.auth.verify(selected.token)).userId, b.userId);
  assert.equal((await frame.get('/app/session')).body.tenantId, f.tenant.tenantId);
});

test('#514 operator access to linked registrations grants no dashboard or frame access', async t => {
  const f = await products(t, true), { call, b } = f;
  const seeded = await seedEmbedContent(f);
  t.after(() => seeded.budgets.close());
  const api = 'Bearer ' + (await f.login()).token, op = operator(f);
  const published = await call('/api/v1/analyses/analysis/publish', 'POST', {}, api, { 'if-match': '"1"' });
  assert.equal(published.status, 201);
  const dashboard = '/api/v1/dashboards/' + published.body.DashboardId;
  const frame = await open(f, api, f.arn('user', f.identity.userId));
  assert.equal((await call(dashboard, 'GET', undefined, api)).status, 200);
  assert.equal((await frame.get('/app' + dashboard)).status, 200);
  for (const [tenant, id] of [[f.tenant, f.identity.userId], [b, b.userId]]) {
    const directory = await call('/api/host/tenants/' + tenant.tenantId + '/users', 'GET', undefined, op);
    assert.equal(directory.body[0].id, id);
    assert.equal((await call(registered, 'POST', app(localUser(tenant.namespaceId, id)), op)).status, 401);
    assert.equal((await call('/api/namespaces/' + tenant.namespaceId + '/v1/dashboards', 'GET', undefined, op)).status, 401);
  }
  for (const path of [dashboard, frame.root + '/app' + dashboard, frame.root + '/app/session']) {
    assert.equal((await call(path, 'GET', undefined, op)).status, 401);
  }
  assert.equal((await call(registered, 'POST', app(f.arn('user', b.subject)), api)).body.errorCode, 'EMBED_SUBJECT_UNRESOLVED');
});

test('#514 revoking an invitation cannot expose the viewer’s deployment subject to the inviting admin', async t => {
  const f = await products(t), { b, call } = f;
  const api = 'Bearer ' + (await f.login()).token;
  const invite = await call('/api/invitations', 'POST', { ...profile, email: b.email }, api);
  assert.equal(invite.status, 201);
  const invitationId = invite.body.invitation.id;
  assert.equal((await call('/api/invitations/' + invitationId, 'DELETE', {}, api)).status, 200);
  const audit = (await call(history, 'GET', undefined, api)).body.items;
  assert.ok(audit.some(item => item.action === 'membership.invitation-revoked' && item.detail.invitationId === invitationId));
  assert.ok(!JSON.stringify(audit).includes(b.subject));
  assert.equal((await query(f, "SELECT subject FROM h8_audit WHERE action = 'membership.invitation-revoked'"))[0].subject, b.subject);
});
