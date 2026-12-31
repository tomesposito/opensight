import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { authFixture, decode32 } from './hosted-helpers.mjs';
import { h8Fixture, serveH8 } from './h8-helpers.mjs';
import { columns, policy, upload } from './source-helpers.mjs';
import { event, runtimeEnv } from './runtime-helpers.mjs';
import { adaptGatewayRequest } from '../dist/runtime-ingress.js';
import { totp } from '../dist/auth-crypto.js';
import { hostedConfig, HostedProvisioning, readOperatorAudit, TenantMetadata } from '../dist/metadata-entry.js';
import { HostedSources } from '../dist/hosted-sources.js';
import { StubMailTransport } from '../dist/mail.js';
import { insertResource } from '../dist/metadata-resources.js';

const member = { email: 'member@example.test', name: 'Member', role: 'author' };
const grant = id => ({ principal: { type: 'user', id }, role: 'viewer' });
const folder = id => ({ name: 'Shared', grants: [grant(id)] });
const scope = { tenantId: 'tenant-one', namespaceId: 'one' };
const removed = '/api/users/removed';
const reinstate = '/api/users/member/reinstate';
const transfer = '/api/users/member/transfer-assets';
const source = { binding: { version: 3, connectorId: 'file', state: 'expired', columns, rowCount: 0, expiresAt: '2025-01-01T00:00:00.000Z' }, policy };

async function checkLog(db, tenant, actor, subject, action, revision, detail = null) {
  const entries = (await readOperatorAudit(db)).filter(e => e.action === action);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].actor, actor);
  assert.equal(entries[0].tenantId, tenant.tenantId);
  assert.equal(entries[0].subject, subject);
  assert.deepEqual(entries[0].detail, detail);
  const events = await db.transaction(c => c.query('SELECT revision FROM h1_outbox WHERE tenant_id = ? AND namespace_id = ? AND event_type = ?',
    [tenant.tenantId, tenant.namespaceId, action]));
  assert.deepEqual(events.map(e => e.revision), [revision]);
}

test('#511 reinstatement restores the original principal and grant, but never an old session', async t => {
  const f = await authFixture(t), metadata = new TenantMetadata(f.db, f.db);
  const { tenantId } = f.tenant;
  const context = session => metadata.authenticate(session.token, token => f.auth.verify(token));
  const admin = async () => context(await f.login());
  const { token } = await f.provisioning.inviteTenantMember(await admin(), member);
  const password = randomBytes(24).toString('base64');
  const secret = decode32((await f.auth.enroll(token, password, 'local')).secret);
  const code = () => totp(secret, Math.floor(f.clock() / 30000));
  await f.auth.accept(token, password, code(), 'local');
  const login = () => { f.advance(); return f.auth.login(member.email, password, code(), tenantId, 'local'); };
  const { userId } = await context(await login());
  await metadata.put(await admin(), { kind: 'folder', id: 'shared' }, folder(userId));
  const readFolder = actor => metadata.assetTransaction(actor, false, catalog => catalog.folder('shared').id);
  const old = await login();
  assert.equal(await readFolder(await context(old)), 'shared');
  const membership = async () => (await f.db.transaction(c => c.query(
    'SELECT subject, user_id, version, status FROM h2_memberships WHERE tenant_id = ? AND user_id = ?', [tenantId, userId])))[0];
  const original = await membership();
  await f.provisioning.removeMember(tenantId, userId);
  assert.equal((await membership()).status, 'removed');
  await assert.rejects(context(old), { code: 'AUTHENTICATION_FAILED' });
  await assert.rejects(login(), { code: 'AUTHENTICATION_FAILED' });

  const actor = await admin();
  await f.provisioning.reinstateMember(actor, userId);
  assert.deepEqual({ ...await membership() }, { ...original, status: 'active', version: original.version + 2 });
  await assert.rejects(context(old), { code: 'AUTHENTICATION_FAILED' });
  await assert.rejects(f.auth.restore(old.refreshToken), { code: 'AUTHENTICATION_FAILED' });
  const restored = await context(await login());
  assert.equal(restored.userId, userId);
  assert.equal(await readFolder(restored), 'shared');
  const fresh = await admin();
  assert.equal(fresh.authorizationRevision, actor.authorizationRevision + 1);
  assert.deepEqual(await f.provisioning.listRemovedMembers(fresh), []);
  await assert.rejects(f.provisioning.reinstateMember(fresh, userId), { code: 'MEMBERSHIP_NOT_REMOVED', status: 409 });
  await checkLog(f.db, f.tenant, actor.userId, userId, 'membership.reinstated', fresh.authorizationRevision);
});

async function fixture(t, clock) {
  const f = await h8Fixture(t), mail = new StubMailTransport(), metadata = new TenantMetadata(f.db, f.db);
  const provisioning = new HostedProvisioning(f.db, hostedConfig(f.env), mail, clock);
  const context = (userId = 'admin') => metadata.authenticate(null, async () => ({ namespaceId: 'one', userId }));
  const query = (sql, values) => f.db.transaction(c => c.query(sql, values));
  await f.db.transaction(async c => {
    for (const [userId, role] of [['member', 'author'], ['peer', 'reader']]) {
      await insertResource(c, scope, { kind: 'user', id: userId }, { name: userId === 'member' ? member.name : 'Peer', role });
      await c.query("INSERT INTO h2_identities (subject,email,status) VALUES (?,?,'active')", [userId, userId + '@example.test']);
      await c.query("INSERT INTO h2_memberships (subject,tenant_id,namespace_id,user_id,status) VALUES (?, 'tenant-one','one',?,'active')", [userId, userId]);
    }
    await insertResource(c, scope, { kind: 'source', id: 'private', ownerId: 'member' }, source, 4);
    await insertResource(c, scope, { kind: 'folder', id: 'shared' }, folder('member'));
    await insertResource(c, scope, { kind: 'group', id: 'member' }, { name: 'Group', userIds: ['member'] });
    // A group and a user can share the same ID. Only direct user grants count.
    await insertResource(c, scope, { kind: 'folder', id: 'group-only' }, { name: 'Group only', grants: [{ principal: { type: 'group', id: 'member' }, role: 'viewer' }] });
  });
  const { request, operator } = await serveH8(t, f, { mailTransport: mail, security: { authenticate: async req => {
    const id = req.headers.authorization;
    if (id === 'foreign') return { namespaceId: 'two', userId: 'admin' };
    if (id === 'admin' || id === 'peer') return { namespaceId: 'one', userId: id };
  } } });
  const call = (path, body, authorization = 'admin') => request(path, { method: body === undefined ? 'GET' : 'POST', body, headers: { authorization } });
  return { ...f, query, context, metadata, provisioning, request, operator, call, mail,
    remove: () => provisioning.removeMember(scope.tenantId, 'member') };
}
async function failure(response, status, code) {
  const result = await response;
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.equal(result.body.errorCode, code);
}

for (const state of ['revoked', 'expired', 'pending']) {
  test(`#566 reinstatement cannot activate a removed member whose invitation is ${state}`, async t => {
    let now = Date.now();
    const f = await fixture(t, () => now), admin = await f.context();
    // This identity is already active in a different workspace.
    const { invitation } = await f.provisioning.inviteTenantMember(admin, { ...member, email: 'two@example.test' });
    if (state === 'revoked') await f.provisioning.revokeTenantInvitation(admin, invitation.id);
    if (state === 'expired') now = Date.parse(invitation.expiresAt) + 1;
    const read = async () => (await f.query(`SELECT m.user_id, m.status, m.version, i.accepted, i.expires_at
      FROM h2_memberships m JOIN h2_invitations i ON i.subject = m.subject AND i.tenant_id = m.tenant_id
      WHERE i.invitation_id = ?`, [invitation.id]))[0];
    const invited = await read();
    assert.equal(invited.status, 'invited');
    assert.equal(invited.accepted, 0);
    assert.equal(invited.expires_at, state === 'revoked' ? 0 : Date.parse(invitation.expiresAt));
    await f.provisioning.removeMember(scope.tenantId, invited.user_id);
    const actor = await f.context();
    await failure(f.call(`/api/users/${invited.user_id}/reinstate`, {}), 409, 'MEMBERSHIP_NOT_PREVIOUSLY_ACTIVE');
    assert.deepEqual({ ...await read() }, { ...invited, status: 'removed', version: invited.version + 1 });
    assert.equal((await f.context()).authorizationRevision, actor.authorizationRevision);
    assert.deepEqual(await f.query("SELECT * FROM h1_outbox WHERE event_type = 'membership.reinstated'"), []);
    assert.ok(!(await readOperatorAudit(f.db)).some(e => e.action === 'membership.reinstated'));
  });
}

test('#566 repeated removal preserves reinstatement for an active member without an invitation', async t => {
  const f = await fixture(t);
  await f.remove();
  await f.remove();
  await f.provisioning.reinstateMember(await f.context(), 'member');
  const [restored] = await f.query("SELECT status, version FROM h2_memberships WHERE tenant_id = ? AND user_id = 'member'", [scope.tenantId]);
  assert.deepEqual({ ...restored }, { status: 'active', version: 3 });
});

test('#566 older removals require proof of acceptance for this person in this workspace', async t => {
  const f = await fixture(t);
  // Simulate older rows with no recorded status before removal. Neither an
  // active identity nor acceptance in another workspace proves prior access.
  await f.query("UPDATE h2_memberships SET status = 'removed' WHERE user_id IN ('member', 'peer')");
  await f.query("INSERT INTO h2_memberships (subject,tenant_id,namespace_id,user_id,status) VALUES ('member','tenant-two','two','member','active')");
  await f.query(`INSERT INTO h2_invitations (invitation_id,subject,tenant_id,token_hash,token_secret,expires_at,accepted,delivered) VALUES ('elsewhere','member','tenant-two','other-hash','',1,1,1),
    ('accepted','peer','tenant-one','peer-hash','',1,1,1)`);
  const admin = await f.context();
  const denied = { code: 'MEMBERSHIP_NOT_PREVIOUSLY_ACTIVE', status: 409 };
  await assert.rejects(f.provisioning.reinstateMember(admin, 'member'), denied);
  await f.query("INSERT INTO h2_invitations (invitation_id,subject,tenant_id,token_hash,token_secret,expires_at,accepted,delivered) VALUES ('revoked','member','tenant-one','revoked-hash','',0,0,1)");
  await assert.rejects(f.provisioning.reinstateMember(admin, 'member'), denied);
  await f.provisioning.reinstateMember(admin, 'peer');
  assert.deepEqual((await f.provisioning.listRemovedMembers(await f.context())).map(m => m.userId), ['member']);
});

test('#511 both invitation paths refuse removed emails without creating or delivering another invitation', async t => {
  const f = await fixture(t);
  const invite = (key, body) => f.request('/api/host/tenants/tenant-one/invitations', {
    method: 'POST', headers: { ...f.operator, 'idempotency-key': key }, body });
  await failure(f.call('/api/invitations', member), 409, 'MEMBERSHIP_EXISTS');
  await failure(invite('active', member), 409, 'MEMBERSHIP_EXISTS');
  const pending = { ...member, email: 'pending@example.test' };
  assert.equal((await invite('pending', pending)).status, 201);
  assert.equal((await invite('pending', pending)).status, 201);
  await failure(invite('duplicate', pending), 409, 'MEMBERSHIP_EXISTS');
  await failure(f.call('/api/invitations', pending), 409, 'MEMBERSHIP_EXISTS');
  await f.remove();
  const users = () => f.query("SELECT resource_id FROM h1_resources WHERE kind = 'user' ORDER BY resource_id");
  const before = await users(), input = { ...member, email: member.email.toUpperCase() };
  await failure(f.call('/api/invitations', input), 409, 'MEMBERSHIP_REMOVED');
  await failure(invite('removed', input), 409, 'MEMBERSHIP_REMOVED');
  assert.deepEqual(await users(), before);
  assert.equal((await f.query('SELECT * FROM h2_invitations')).length, 1);
  assert.equal(f.mail.messages.length, 1);
});

test('#511 removed listing reports holds, transfer moves only ownership and reinstatement leaves it moved', async t => {
  const f = await fixture(t);
  const principals = () => f.query("SELECT resource_id, kind, body, version FROM h1_resources WHERE kind IN ('user','group','folder') ORDER BY tenant_id, kind, resource_id");
  const before = await principals();
  assert.deepEqual((await f.call(removed)).body, []);
  await f.remove();
  const held = { userId: 'member', namespaceId: 'one', name: member.name, role: 'author', ownedAssetCount: 1, grantCount: 1, groupCount: 1 };
  assert.deepEqual((await f.call('/api/namespaces/one/users/removed')).body, [held]);
  assert.deepEqual((await f.call(removed, undefined, 'foreign')).body, []);
  const actor = await f.context();
  assert.deepEqual(await f.call(transfer, { toUserId: 'peer' }), { status: 200, body: { moved: 1 } });
  const revision = actor.authorizationRevision + 1;
  assert.equal((await f.context()).authorizationRevision, revision);
  await checkLog(f.db, scope, 'admin', 'member', 'membership.assets-transferred', revision, { fromUserId: 'member', toUserId: 'peer', moved: 1 });
  assert.deepEqual(await principals(), before);
  assert.deepEqual((await f.call(removed)).body, [{ ...held, ownedAssetCount: 0 }]);
  assert.deepEqual((await f.query("SELECT owner_id, version FROM h1_resources WHERE resource_id = 'private'")).map(r => [r.owner_id, r.version]), [['peer', 5]]);
  assert.deepEqual((await f.query("SELECT owner_id, target_id FROM h1_links WHERE resource_id = 'private'")).map(r => [r.owner_id, r.target_id]), [['peer', 'peer']]);
  const peer = await f.context('peer');
  for (const id of ['shared', 'group-only']) {
    await assert.rejects(f.metadata.assetTransaction(peer, false, a => a.folder(id)), { code: 'RESOURCE_NOT_FOUND' });
  }
  assert.deepEqual(await f.call(reinstate, {}), { status: 200, body: { reinstated: true } });
  assert.deepEqual((await f.call(removed)).body, []);
  assert.deepEqual(await f.metadata.list(await f.context('member'), 'source'), []);
  assert.equal((await f.metadata.list(await f.context('peer'), 'source'))[0].id, 'private');
  assert.deepEqual(await principals(), before);
});

test('#511 holds include members with zero counts and isolate identical owner IDs in other tenants', async t => {
  const f = await fixture(t);
  const other = { tenantId: 'tenant-two', namespaceId: 'two' };
  await f.db.transaction(async c => {
    await insertResource(c, other, { kind: 'user', id: 'member' }, { name: 'Other', role: 'reader' });
    await insertResource(c, other, { kind: 'source', ownerId: 'member', id: 'private' }, source);
    await insertResource(c, other, { kind: 'folder', id: 'shared' }, folder('member'));
    await insertResource(c, other, { kind: 'group', id: 'group' }, { name: 'Other', userIds: ['member'] });
  });
  await f.remove();
  await f.provisioning.removeMember(scope.tenantId, 'peer');
  const list = await f.provisioning.listRemovedMembers(await f.context());
  assert.deepEqual(list.map(m => [m.userId, m.ownedAssetCount, m.grantCount, m.groupCount]),
    [['member', 1, 1, 1], ['peer', 0, 0, 0]]);
  assert.deepEqual(await f.provisioning.transferMemberAssets(await f.context(), 'member', 'admin'), { moved: 1 });
  for (const table of ['h1_resources', 'h1_links']) {
    assert.equal((await f.query(`SELECT owner_id FROM ${table} WHERE tenant_id = 'tenant-two' AND resource_id = 'private'`))[0].owner_id, 'member');
  }
});

test('#511 invalid membership transitions and cross-tenant selectors fail without changing the holds', async t => {
  const f = await fixture(t);
  await f.provisioning.inviteTenantMember(await f.context(), { ...member, email: 'pending@example.test' });
  const pending = (await f.query("SELECT user_id FROM h2_memberships WHERE status = 'invited'"))[0].user_id;
  for (const id of ['member', pending]) {
    await failure(f.call(`/api/users/${id}/reinstate`, {}), 409, 'MEMBERSHIP_NOT_REMOVED');
  }
  await f.remove();
  await failure(f.call('/api/users/unknown/reinstate', {}), 404, 'RESOURCE_NOT_FOUND');
  await failure(f.call(reinstate, {}, 'foreign'), 404, 'RESOURCE_NOT_FOUND');
  await failure(f.call('/api/namespaces/one/users/removed', undefined, 'foreign'), 404, 'RESOURCE_NOT_FOUND');
  await failure(f.call('/api/users/unknown/transfer-assets', { toUserId: 'admin' }), 404, 'RESOURCE_NOT_FOUND');
  await failure(f.call(transfer, { toUserId: 'other' }), 404, 'RESOURCE_NOT_FOUND'); // user resource, no membership
  await failure(f.call(transfer, { toUserId: 'admin' }, 'foreign'), 404, 'RESOURCE_NOT_FOUND');
  await failure(f.call(transfer, { toUserId: 'member' }), 400, 'METADATA_INVALID');
  await failure(f.call(transfer, { toUserId: pending }), 409, 'TRANSFER_TARGET_NOT_ACTIVE');
  await failure(f.call('/api/users/peer/transfer-assets', { toUserId: 'member' }), 409, 'TRANSFER_TARGET_NOT_ACTIVE');
  await failure(f.call(transfer, { toUserId: 'peer', tenantId: 'tenant-two' }), 403, 'FORGED_PRINCIPAL');
  await failure(f.call(reinstate, { userId: 'peer' }), 403, 'FORGED_PRINCIPAL');
  assert.equal((await f.call(removed)).body[0].ownedAssetCount, 1);
});

test('#511 HTTP and provisioning both require current tenant admin admission', async t => {
  const f = await fixture(t), stale = await f.context();
  await f.remove();
  for (const [path, body] of [[reinstate, {}], [transfer, { toUserId: 'peer' }], [removed]]) {
    await failure(f.call(path, body, 'peer'), 403, 'SECURITY_ADMIN_REQUIRED');
  }
  const peer = await f.context('peer'), admin = await f.context();
  await f.provisioning.transition('suspend', scope.tenantId, 'suspend', 1);
  const operations = [
    ctx => f.provisioning.reinstateMember(ctx, 'member'),
    ctx => f.provisioning.transferMemberAssets(ctx, 'member', 'peer'),
    ctx => f.provisioning.listRemovedMembers(ctx),
  ];
  for (const run of operations) await assert.rejects(run(admin), { code: 'TENANT_UNAVAILABLE', status: 403 });
  await f.provisioning.transition('resume', scope.tenantId, 'resume', 2);
  for (const run of operations) {
    await assert.rejects(run(peer), { code: 'SECURITY_ADMIN_REQUIRED', status: 403 });
    await assert.rejects(run(stale), { code: 'AUTHORIZATION_REVISED', status: 403 });
  }
});

test('#511 active owner transfer preserves encrypted uploads, dependent bindings and owner-scoped storage accounting', async t => {
  const f = await fixture(t), actor = await f.context(), author = await f.context('member');
  const sources = new HostedSources(f.metadata, f.env.OPENSIGHT_AUTH_ENCRYPTION_KEY, []);
  const { id } = await sources.upload(author, upload());
  const original = await sources.payload(author, await sources.get(author, id));
  const generation = randomUUID(), recipe = { kind: 'prepared-dataset', id: 'recipe', ownerId: 'member' };
  await f.db.transaction(async c => {
    await insertResource(c, scope, recipe, {
      resource: { resourceType: 'dataset', dataSetId: recipe.id, name: 'Recipe', physicalTableMap: {}, importMode: 'DIRECT_QUERY',
        opensightPrep: { version: 1, input: id, steps: [] } },
      execution: { mode: 'STORED', intervalMinutes: null },
      materialization: { generation, columns, bytes: 123, sha256: '0'.repeat(64), rowCount: 3, lastRefreshedAt: new Date().toISOString(),
        state: 'current', error: null, failedAt: null, stamp: 'prior' },
    });
    await insertResource(c, scope, { kind: 'analysis', id: 'dependent' }, {
      definition: { AnalysisId: 'dependent', Definition: { DataSetIdentifierDeclarations: [{ Identifier: 'input', DataSetArn: 'portable' }] } },
      datasets: [recipe], folderId: null, grants: [grant('member')],
    });
  });
  assert.deepEqual(await f.provisioning.transferMemberAssets(actor, 'member', 'admin'), { moved: 5 });
  const fresh = await f.context();
  assert.deepEqual(await sources.payload(fresh, await sources.get(fresh, id)), original);
  const moved = { ...recipe, ownerId: 'admin' };
  const prepared = await f.metadata.get(fresh, moved);
  assert.equal(prepared.version, 2);
  assert.equal(prepared.body.materialization, undefined);
  assert.equal((await f.query('SELECT bytes FROM h1_retained_generations WHERE owner_id = ? AND generation = ?', ['member', generation]))[0].bytes, 123);
  const analysis = await f.metadata.get(fresh, { kind: 'analysis', id: 'dependent' });
  assert.deepEqual(analysis.body.datasets, [moved]);
  assert.deepEqual(analysis.body.grants, [grant('member')]);
  assert.deepEqual(await f.query("SELECT * FROM h1_links WHERE owner_id = 'member' OR target_owner = 'member'"), []);
  assert.deepEqual(await f.query('PRAGMA foreign_key_check'), []);
});

test('#511 a collision or failed audit rolls back resources, links, membership, revision and events', async t => {
  const f = await fixture(t);
  await f.remove();
  const admin = await f.context();
  await f.db.transaction(c => insertResource(c, scope, { kind: 'source', id: 'private', ownerId: 'peer' }, source));
  await assert.rejects(f.provisioning.transferMemberAssets(admin, 'member', 'peer'), { code: 'METADATA_CONFLICT' });
  await f.query("CREATE TRIGGER reject_change BEFORE INSERT ON h8_audit BEGIN SELECT RAISE(ABORT, 'audit offline'); END");
  await assert.rejects(f.provisioning.transferMemberAssets(admin, 'member', 'admin'), /audit offline/);
  await assert.rejects(f.provisioning.reinstateMember(admin, 'member'), /audit offline/);
  assert.equal((await f.provisioning.listRemovedMembers(admin))[0].ownedAssetCount, 1);
  assert.equal((await f.query("SELECT version FROM h1_resources WHERE owner_id = 'member'"))[0].version, 4);
  assert.equal((await f.query("SELECT target_id FROM h1_links WHERE owner_id = 'member'"))[0].target_id, 'member');
  assert.deepEqual(await f.query("SELECT * FROM h1_outbox WHERE event_type IN ('membership.reinstated','membership.assets-transferred')"), []);
});

test('#511 gateway admits only the designated member paths and methods', () => {
  for (const [path, method] of [[removed, 'GET'], [reinstate, 'POST'], [transfer, 'POST']]) {
    assert.equal(adaptGatewayRequest(event('/api' + path, method), runtimeEnv()).path, path);
    assert.throws(() => adaptGatewayRequest(event('/api' + path, method === 'GET' ? 'POST' : 'GET'), runtimeEnv()));
  }
  assert.throws(() => adaptGatewayRequest(event('/api/api/users/member', 'DELETE'), runtimeEnv()));
});
