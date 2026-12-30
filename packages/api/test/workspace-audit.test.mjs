import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';
import { auditSource } from '../../mcp-server/scripts/generate.mjs';
import { workspaceAuditAction, recordWorkspaceAction } from '../dist/workspace-audit.js';
import { AUDIT_REDACTED, appendOperatorAudit, assertAuditReady, readOperatorAudit, readWorkspaceAudit } from '../dist/operator-audit.js';
import { h8Fixture, serveH8 } from './h8-helpers.mjs';
import { createHostedApiServer, drainHostedServer } from '../dist/hosted-server.js';
import { insertResource } from '../dist/metadata-resources.js';

test('#330 audit operation inventory covers every OpenAPI method and uses safe route names', () => {
  const spec = load(readFileSync(new URL('../../../docs/api/openapi-v1.yaml', import.meta.url), 'utf8'));
  assert.equal(readFileSync(new URL('../src/v1-audit-operations.ts', import.meta.url), 'utf8'), auditSource(spec));
  for (const [path, item] of Object.entries(spec.paths)) for (const [verb, operation] of Object.entries(item)) {
    if (!operation.operationId || operation.operationId === 'list_workspace_action_history') continue;
    const action = workspaceAuditAction(verb.toUpperCase(), `/api/v1${path.replaceAll(/\{[^}]+\}/g, 'synthetic')}`);
    assert.equal(action.operationId, operation.operationId);
  }
  assert.deepEqual(workspaceAuditAction('POST', '/api/v1/datasets/sales/query'), {
    action: 'run_dataset_query', operationId: 'run_dataset_query', subject: 'sales',
  });
  assert.equal(workspaceAuditAction('PATCH', '/api/v1/datasets/sales').action, 'PATCH /api/v1/datasets/{id}');
  assert.deepEqual(workspaceAuditAction('POST', '/api/v1/prep-templates/template/publish'), {
    action: 'POST /api/v1/prep-templates/{id}/publish', subject: 'template',
  });
  assert.deepEqual(workspaceAuditAction('POST', '/api/v1/metrics/promote-calc'), { action: 'POST /api/v1/metrics/promote-calc' });
  assert.equal(workspaceAuditAction('GET', '/api/v1/unknown/secret-text').action, 'GET /api/v1/{unmatched}');
  assert.equal(workspaceAuditAction('GET', '/api/v1/workspace/action-history'), undefined);
  assert.equal(workspaceAuditAction('GET', '/api/session'), undefined);
});

test('#330 authenticated namespace denials before v1 dispatch retain the member identity and final status', async t => {
  const f = await h8Fixture(t), s = await serveH8(t, f);
  const denied = await s.request('/api/namespaces/two/v1/analyses/private', { headers: { authorization: 'one' } });
  assert.equal(denied.status, 404);
  await drainHostedServer(s.server);
  const [entry] = (await readWorkspaceAudit(f.db, 'tenant-one')).items;
  assert.equal(entry.action, 'describe_analysis'); assert.equal(entry.subject, 'private');
  assert.equal(entry.actor, 'admin'); assert.equal(entry.detail.status, 404);
});

test('#330 recording preserves a delegating member at the full metadata identifier bound', async t => {
  const f = await h8Fixture(t), userId = 'u'.repeat(512);
  await f.db.transaction(async c => {
    await insertResource(c, { tenantId: 'tenant-one', namespaceId: 'one' }, { kind: 'user', id: userId }, { name: 'Member', role: 'administrator' });
    await c.query("UPDATE h2_memberships SET user_id = ? WHERE namespace_id = 'one'", [userId]);
  });
  const s = await serveH8(t, f, { security: { authenticate: async () => ({ namespaceId: 'one', userId }) } });
  const result = await s.request('/api/v1/analyses');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  await drainHostedServer(s.server);
  assert.equal((await readWorkspaceAudit(f.db, 'tenant-one')).items[0].actor, userId);
});

test('#330 hosted v1 success and failure are recorded once with member identity and no body or credentials', async t => {
  const f = await h8Fixture(t), s = await serveH8(t, f);
  const headers = { authorization: 'one' };
  const success = await s.request('/api/v1/analyses', { headers });
  assert.equal(success.status, 200);
  const denied = await s.request('/api/v1/analyses', { method: 'POST', headers,
    body: { analysisId: 'secret-body', name: 'secret-body', definition: { ownerId: 'forged-secret' }, datasetBindings: {} } });
  assert.equal(denied.status, 422, JSON.stringify(denied));
  assert.equal(denied.body.errorCode, 'SECURITY_REJECTED');
  await drainHostedServer(s.server);
  const entries = (await readOperatorAudit(f.db, { limit: 200 })).filter(e => e.action === 'list_analyses' || e.action === 'create_analysis');
  assert.equal(entries.length, 2);
  for (const e of entries) {
    assert.equal(e.actor, 'admin'); assert.equal(e.tenantId, 'tenant-one'); assert.equal(e.subject, null);
    const status = e.action === 'list_analyses' ? 200 : 422;
    assert.deepEqual(e.detail, { operationId: e.action, method: status === 200 ? 'GET' : 'POST', outcome: status === 200 ? 'success' : 'denied', status });
  }
  assert.doesNotMatch(JSON.stringify(entries), /secret-body|forged-secret|authorization|definition|datasetBindings/);
});

test('#330 audit migration is required at startup; later append failures are diagnosed without throwing', async t => {
  const f = await h8Fixture(t);
  await assertAuditReady(f.db);
  await f.db.transaction(c => c.query('DROP TABLE h8_audit'));
  await assert.rejects(assertAuditReady(f.db), { code: 'AUDIT_SCHEMA_NOT_MIGRATED' });
  await assert.rejects(createHostedApiServer({ membershipDatabase: f.db, tenantDatabase: f.db, env: f.env,
    security: { authenticate: async () => undefined } }), { code: 'AUDIT_SCHEMA_NOT_MIGRATED' });
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args));
  await recordWorkspaceAction(f.db, { tenantId: 'tenant-one', userId: 'admin' },
    workspaceAuditAction('GET', '/api/v1/analyses'), 'GET', 200);
  assert.deepEqual(logs, [['WORKSPACE_AUDIT_APPEND_FAILED', 'AUDIT_SCHEMA_NOT_MIGRATED']]);
});

test('#330 workspace audit bounds, stable paging and tenant isolation include other members but exclude NULL tenants', async t => {
  const f = await h8Fixture(t), now = Date.UTC(2026, 10, 24);
  await f.db.transaction(async c => {
    for (let i = 0; i < 205; i++) await appendOperatorAudit(c, { action: 'list_datasets', actor: i % 2 ? 'member' : 'admin', tenantId: 'tenant-one' }, now + Math.floor(i / 2));
    await appendOperatorAudit(c, { action: 'other-tenant', tenantId: 'tenant-two' }, now + 1000);
    await appendOperatorAudit(c, { action: 'operator-only' }, now + 2000);
  });
  assert.equal((await readWorkspaceAudit(f.db, 'tenant-one')).items.length, 50);
  const first = await readWorkspaceAudit(f.db, 'tenant-one', { limit: 200 });
  assert.equal(first.items.length, 200); assert.ok(first.nextCursor);
  const rest = await readWorkspaceAudit(f.db, 'tenant-one', { limit: 200, cursor: first.nextCursor });
  assert.equal(rest.items.length, 5); assert.equal(rest.nextCursor, null);
  const all = [...first.items, ...rest.items];
  assert.equal(new Set(all.map(e => e.eventId)).size, 205);
  assert.ok(all.every(e => e.tenantId === 'tenant-one'));
  assert.deepEqual(new Set(all.map(e => e.actor)), new Set(['admin', 'member']));
  assert.deepEqual(all, [...all].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.eventId.localeCompare(a.eventId)));
  assert.equal((await readWorkspaceAudit(f.db, 'tenant-one', { limit: 1 })).items.length, 1);
  for (const limit of [0, -1, 201, 1.5, NaN, Infinity]) await assert.rejects(readWorkspaceAudit(f.db, 'tenant-one', { limit }), { code: 'INVALID_PAGINATION' });
  for (const tenant of ['', undefined, null]) await assert.rejects(readWorkspaceAudit(f.db, tenant), { code: 'METADATA_INVALID' });
  for (const cursor of ['', 'not-json', Buffer.from(JSON.stringify({ tenantId: 'tenant-two' })).toString('base64url')])
    await assert.rejects(readWorkspaceAudit(f.db, 'tenant-one', { cursor }), { code: 'INVALID_PAGINATION' });
  // A cursor from another workspace is only a position, never authority.
  assert.ok((await readWorkspaceAudit(f.db, 'tenant-two', { cursor: first.nextCursor })).items.every(e => e.tenantId === 'tenant-two'));
});

test('#330 member HTTP history is tenant-scoped, paginated, read-only and leaves operator auth unchanged', async t => {
  const f = await h8Fixture(t);
  await f.db.transaction(async c => {
    await appendOperatorAudit(c, { actor: 'admin', action: 'describe_dataset', tenantId: 'tenant-one', subject: 'sales',
      detail: { token: 'never-stored', nested: { password: 'never-stored' }, status: 200 } }, 1000);
    await appendOperatorAudit(c, { actor: 'reader', action: 'list_datasets', tenantId: 'tenant-one' }, 2000);
    await appendOperatorAudit(c, { actor: 'admin', action: 'foreign', tenantId: 'tenant-two' }, 3000);
    await appendOperatorAudit(c, { action: 'operator-only' }, 4000);
    // Reading history requires membership, not author/admin capabilities.
    await c.query("UPDATE h1_resources SET body = ? WHERE namespace_id = 'one' AND kind = 'user' AND resource_id = 'admin'", [JSON.stringify({ name: 'Reader', role: 'reader' })]);
  });
  const s = await serveH8(t, f), path = '/api/v1/workspace/action-history', headers = { authorization: 'one' };
  assert.equal((await s.request(path)).status, 401);
  const first = await s.request(path, { headers: { ...headers, Limit: '1' } });
  assert.equal(first.status, 200); assert.equal(first.body.items[0].actor, 'reader'); assert.ok(first.body.nextCursor);
  const second = await s.request(path, { headers: { ...headers, Limit: '1', Cursor: first.body.nextCursor } });
  assert.equal(second.status, 200); assert.equal(second.body.nextCursor, null);
  assert.equal(second.body.items[0].actor, 'admin'); assert.equal(second.body.items[0].tenantId, 'tenant-one');
  assert.deepEqual(second.body.items[0].detail, { token: AUDIT_REDACTED, nested: { password: AUDIT_REDACTED }, status: 200 });
  const history = await s.request(path, { headers });
  assert.equal(history.body.items.length, 2); assert.ok(history.body.items.every(e => e.tenantId === 'tenant-one'));
  assert.ok((await s.request(path, { headers: { authorization: 'two' } })).body.items.every(e => e.tenantId === 'tenant-two'));
  for (const value of ['0', '201', '1.5', 'bad']) {
    const invalid = await s.request(path, { headers: { ...headers, Limit: value } });
    assert.equal(invalid.status, 400); assert.equal(invalid.body.errorCode, 'INVALID_PAGINATION');
  }
  assert.equal((await s.request(path, { headers: { ...headers, Cursor: 'bad' } })).status, 400);
  assert.equal((await s.request(`${path}?tenantId=tenant-two`, { headers })).status, 400);
  assert.equal((await s.request(path, { headers: { ...headers, 'x-tenant-id': 'tenant-two' } })).body.errorCode, 'FORGED_PRINCIPAL');
  assert.equal((await s.request('/api/namespaces/two/v1/workspace/action-history', { headers })).status, 404);
  const operator = await s.request('/api/host/audit', { headers });
  assert.equal(operator.status, 403); assert.equal(operator.body.errorCode, 'OPERATOR_REQUIRED');
  assert.equal((await s.request('/api/host/audit', { headers: s.operator })).body.entries.length, 4);
  assert.equal((await readOperatorAudit(f.db, { limit: 200 })).length, 4, 'history reads never audit themselves');
  const denied = await s.request('/api/v1/analyses', { headers, method: 'POST', body: { analysisId: 'denied', name: 'Denied', definition: { dataSetIdentifierDeclarations: [], sheets: [], calculatedFields: [], filterGroups: [] }, datasetBindings: {} } });
  assert.equal(denied.status, 403);
  await drainHostedServer(s.server);
  const entry = (await readWorkspaceAudit(f.db, 'tenant-one')).items[0];
  assert.equal(entry.action, 'create_analysis'); assert.equal(entry.actor, 'admin'); assert.equal(entry.detail.status, 403);
});

test('#382 invitation addresses and assigned roles are redacted for non-admin workspace readers', async t => {
  const f = await h8Fixture(t);
  await f.db.transaction(async c => {
    await appendOperatorAudit(c, { actor: 'admin', action: 'membership.invited', tenantId: 'tenant-one', subject: 'invitee@example.test', detail: { operationId: 'op-1', userId: 'invited-user', role: 'author' } }, 1000);
    await appendOperatorAudit(c, { actor: 'admin', action: 'membership.invitation-revoked', tenantId: 'tenant-one', subject: 'invitee-subject', detail: { invitationId: 'inv-1' } }, 2000);
    await appendOperatorAudit(c, { actor: 'admin', action: 'list_datasets', tenantId: 'tenant-one', subject: 'sales', detail: { status: 200 } }, 3000);
    await appendOperatorAudit(c, { actor: 'admin', action: 'membership.invited', tenantId: 'tenant-two', subject: 'other@example.test', detail: { operationId: 'op-2', userId: 'other-user', role: 'reader' } }, 4000);
    // Onboarding writes the same invitation address as the subject of the
    // provisioning and activation events for the same operation.
    await appendOperatorAudit(c, { actor: 'admin', action: 'tenant.provisioned', tenantId: 'tenant-one', subject: 'invitee@example.test', detail: { operationId: 'op-1', name: 'Tenant', slug: 'tenant' } }, 500);
    await appendOperatorAudit(c, { actor: 'admin', action: 'tenant.activated', tenantId: 'tenant-one', subject: 'invitee@example.test', detail: { operationId: 'op-1' } }, 600);
    await insertResource(c, { tenantId: 'tenant-one', namespaceId: 'one' }, { kind: 'user', id: 'reader1' }, { name: 'Reader', role: 'reader' });
    await insertResource(c, { tenantId: 'tenant-one', namespaceId: 'one' }, { kind: 'user', id: 'goneadmin' }, { name: 'Removed', role: 'administrator' });
    await c.query("INSERT INTO h2_identities (subject,email,status) VALUES ('gone','gone@example.test','active')");
    await c.query("INSERT INTO h2_memberships (subject,tenant_id,namespace_id,user_id,status) VALUES ('gone','tenant-one','one','goneadmin','removed')");
    await insertResource(c, { tenantId: 'tenant-one', namespaceId: 'one' }, { kind: 'user', id: 'pendingadmin' }, { name: 'Pending', role: 'administrator' });
    await c.query("INSERT INTO h2_identities (subject,email,status) VALUES ('pending','pending@example.test','active')");
    await c.query("INSERT INTO h2_memberships (subject,tenant_id,namespace_id,user_id,status) VALUES ('pending','tenant-one','one','pendingadmin','invited')");
  });
  const expectSafe = items => {
    const invited = items.find(e => e.action === 'membership.invited');
    assert.equal(invited.subject, AUDIT_REDACTED); assert.equal(invited.detail.role, AUDIT_REDACTED);
    assert.equal(invited.detail.operationId, 'op-1'); assert.equal(invited.detail.userId, 'invited-user');
    assert.equal(invited.actor, 'admin'); assert.equal(invited.tenantId, 'tenant-one');
    const revoked = items.find(e => e.action === 'membership.invitation-revoked');
    assert.equal(revoked.subject, AUDIT_REDACTED); assert.deepEqual(revoked.detail, { invitationId: 'inv-1' });
    const plain = items.find(e => e.action === 'list_datasets');
    assert.equal(plain.subject, 'sales'); assert.deepEqual(plain.detail, { status: 200 });
    for (const action of ['tenant.provisioned', 'tenant.activated']) {
      const entry = items.find(e => e.action === action);
      assert.equal(entry.subject, AUDIT_REDACTED); assert.equal(entry.detail.operationId, 'op-1');
    }
    assert.ok(!JSON.stringify(items).includes('invitee@example.test'));
  };
  // No viewer information fails closed; a reader and a delegated reader (the same
  // verified member identity a connector acts for) get the member-safe projection.
  expectSafe((await readWorkspaceAudit(f.db, 'tenant-one')).items);
  expectSafe((await readWorkspaceAudit(f.db, 'tenant-one', { viewer: { namespaceId: 'one', userId: 'reader1' } })).items);
  expectSafe((await readWorkspaceAudit(f.db, 'tenant-one', { viewer: { namespaceId: 'one', userId: 'missing-user' } })).items);
  // A read-scoped delegation never inherits the delegating administrator's full
  // projection, and an administrator record without an active membership
  // (removed or still invited) does not qualify either.
  expectSafe((await readWorkspaceAudit(f.db, 'tenant-one', { viewer: { namespaceId: 'one', userId: 'admin', delegated: true } })).items);
  expectSafe((await readWorkspaceAudit(f.db, 'tenant-one', { viewer: { namespaceId: 'one', userId: 'goneadmin' } })).items);
  expectSafe((await readWorkspaceAudit(f.db, 'tenant-one', { viewer: { namespaceId: 'one', userId: 'pendingadmin' } })).items);
  // Administrators see their own invitation details. Only operators see
  // the deployment subject on a revocation (#514).
  const admin = (await readWorkspaceAudit(f.db, 'tenant-one', { viewer: { namespaceId: 'one', userId: 'admin' } })).items;
  assert.equal(admin.find(e => e.action === 'membership.invited').subject, 'invitee@example.test');
  assert.equal(admin.find(e => e.action === 'membership.invited').detail.role, 'author');
  assert.equal(admin.find(e => e.action === 'membership.invitation-revoked').subject, AUDIT_REDACTED);
  assert.equal(admin.find(e => e.action === 'tenant.provisioned').subject, 'invitee@example.test');
  // The operator read path is unchanged.
  const operator = await readOperatorAudit(f.db, { limit: 200 });
  assert.equal(operator.find(e => e.action === 'membership.invitation-revoked').subject, 'invitee-subject');
  assert.equal(operator.find(e => e.tenantId === 'tenant-one' && e.action === 'membership.invited').subject, 'invitee@example.test');
  // Sibling tenant: its administrator sees only its own tenant, in full; a viewer
  // from the other tenant's namespace gets no administrator view across the boundary.
  const sibling = await readWorkspaceAudit(f.db, 'tenant-two', { viewer: { namespaceId: 'two', userId: 'admin' } });
  assert.equal(sibling.items.length, 1); assert.equal(sibling.items[0].tenantId, 'tenant-two');
  assert.equal(sibling.items[0].subject, 'other@example.test'); assert.equal(sibling.items[0].detail.role, 'reader');
  const cross = await readWorkspaceAudit(f.db, 'tenant-two', { viewer: { namespaceId: 'one', userId: 'admin' } });
  assert.equal(cross.items.length, 1); assert.equal(cross.items[0].subject, AUDIT_REDACTED);
});

test('#382 member HTTP history redacts invitation data for readers but not tenant administrators', async t => {
  const f = await h8Fixture(t);
  await f.db.transaction(async c => {
    await appendOperatorAudit(c, { actor: 'admin', action: 'membership.invited', tenantId: 'tenant-one', subject: 'invitee@example.test', detail: { operationId: 'op-1', userId: 'invited-user', role: 'author' } }, 1000);
  });
  const s = await serveH8(t, f), path = '/api/v1/workspace/action-history', headers = { authorization: 'one' };
  const adminView = await s.request(path, { headers });
  assert.equal(adminView.status, 200);
  assert.equal(adminView.body.items[0].subject, 'invitee@example.test');
  assert.equal(adminView.body.items[0].detail.role, 'author');
  await f.db.transaction(c => c.query("UPDATE h1_resources SET body = ? WHERE namespace_id = 'one' AND kind = 'user' AND resource_id = 'admin'", [JSON.stringify({ name: 'Reader', role: 'reader' })]));
  const readerView = await s.request(path, { headers });
  assert.equal(readerView.status, 200);
  assert.equal(readerView.body.items[0].action, 'membership.invited');
  assert.equal(readerView.body.items[0].actor, 'admin');
  assert.equal(readerView.body.items[0].subject, AUDIT_REDACTED);
  assert.equal(readerView.body.items[0].detail.role, AUDIT_REDACTED);
  assert.ok(!JSON.stringify(readerView.body).includes('invitee@example.test'));
});

test('#330 a runtime audit failure preserves the action response and history fails with a named migration error', async t => {
  const f = await h8Fixture(t), s = await serveH8(t, f);
  await f.db.transaction(c => c.query('DROP TABLE h8_audit'));
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args));
  assert.equal((await s.request('/api/v1/analyses', { headers: { authorization: 'one' } })).status, 200);
  const history = await s.request('/api/v1/workspace/action-history', { headers: { authorization: 'one' } });
  assert.equal(history.status, 503); assert.equal(history.body.errorCode, 'AUDIT_SCHEMA_NOT_MIGRATED');
  await drainHostedServer(s.server);
  assert.deepEqual(logs, [['WORKSPACE_AUDIT_APPEND_FAILED', 'AUDIT_SCHEMA_NOT_MIGRATED']]);
});
