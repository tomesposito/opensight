import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { serving } from './v1-helpers.mjs';
import { event, runtimeEnv } from './runtime-helpers.mjs';
import { adaptGatewayRequest } from '../dist/runtime-ingress.js';
import { authFixture, decode32 } from './hosted-helpers.mjs';
import { digest, totp } from '../dist/auth-crypto.js';
import { insertResource } from '../dist/metadata-resources.js';
import { TenantMetadata } from '../dist/metadata.js';
import { JobStore } from '../dist/job-store.js';
import { report } from './job-helpers.mjs';
import { MetricCatalog } from '../dist/metric-model.js';
import { PrepTemplateCatalog } from '../dist/prep-template-model.js';
import { appendOperatorAudit, readWorkspaceAudit } from '../dist/operator-audit.js';

const denied = { code: 'AUTHENTICATION_FAILED', status: 401, message: 'AUTHENTICATION_FAILED', detail: undefined };
const email = 'other@example.test', alias = 'second@example.test';
const query = (f, sql, params) => f.db.transaction(c => c.query(sql, params));
const mailed = f => f.mail.messages.at(-1).html.match(/#invite=([\w-]+)/)[1];
async function workspace(f, name, email) {
  const tenant = await f.provisioning.provision(name, { name, displayName: name, administrator: { email, name } });
  return { ...tenant, invitation: mailed(f) };
}
async function enroll(f, name, address) {
  const tenant = await workspace(f, name, address), password = randomBytes(24).toString('base64');
  const { secret } = await f.auth.enroll(tenant.invitation, password, 'local');
  const code = (offset = 0) => totp(decode32(secret), Math.floor(f.clock() / 30000) + offset);
  await f.auth.accept(tenant.invitation, password, code(), 'local'); f.advance();
  const login = async (id = tenant.tenantId) => {
    const session = await f.auth.login(address, password, code(), id, 'local'); f.advance();
    return session;
  };
  return { ...tenant, password, code, login };
}
async function pair(t) {
  const f = await authFixture(t), other = await enroll(f, 'Other', email);
  const [person] = await query(f, 'SELECT * FROM h2_identities WHERE email = ?', [f.email]);
  const [duplicate] = await query(f, 'SELECT * FROM h2_identities WHERE email = ?', [email]);
  await query(f, 'INSERT INTO h2_identity_aliases VALUES (?,?)', [alias, duplicate.subject]);
  return { ...f, person, other, duplicate };
}
const state = f => f.db.transaction(async c => {
  const snapshot = {};
  for (const table of ['h2_identities', 'h2_identity_aliases', 'h2_identity_merges', 'h2_invitations', 'h2_memberships',
    'h2_login_selections', 'h2_sessions', 'h2_refresh_tokens', 'h2_mcp_grants', 'h2_mcp_tokens', 'h1_resources', 'h1_links', 'h1_revisions', 'h1_outbox', 'h8_audit',
    'h7_jobs', 'h7_occurrences', 'h7_deliveries']) {
    snapshot[table] = await c.query('SELECT * FROM ' + table);
  }
  return snapshot;
});

async function scheduledReport(f, token) {
  const metadata = new TenantMetadata(f.db, f.db);
  const store = new JobStore(f.db, metadata, () => new Date(f.clock()));
  const context = await metadata.authenticate(token, value => f.auth.verify(value));
  await store.put(context, 'weekly', { ...report, recipients: [context.userId] }, 0, async () => {});
  const run = await store.enqueue(context, 'weekly');
  const time = new Date(f.clock()).toISOString();
  await query(f, "UPDATE h7_occurrences SET state = 'succeeded', finished_at = ? WHERE occurrence_id = ?", [time, run.id]);
  await query(f, `INSERT INTO h7_deliveries (tenant_id,namespace_id,delivery_id,job_id,occurrence_id,recipient_id,state,next_attempt,sent_at)
    VALUES (?,?,'sent','weekly',?,?,'sent',?,?)`, [context.tenantId, context.namespaceId, run.id, context.userId, time, time]);
  await store.enqueue(context, 'weekly');
  return context.userId;
}

test('#514 re-pointing a membership preserves its local schedule, queued run and delivery history', async t => {
  const f = await pair(t), current = await f.login(), old = await f.other.login();
  await scheduledReport(f, old.token);
  const before = await state(f);
  await f.auth.linkIdentity(current.token, email, f.other.password, f.other.code(), 'local');
  const after = await state(f);
  for (const table of ['h7_jobs', 'h7_occurrences', 'h7_deliveries']) assert.deepEqual(after[table], before[table]);
  assert.deepEqual(after.h2_identities, before.h2_identities.filter(row => row.subject === f.person.subject));
  assert.equal(after.h2_memberships.length, 2);
  assert.ok(after.h2_memberships.every(row => row.subject === f.person.subject));
});

test('#514 a shared workspace keeps job history without running schedules as the surviving local user', async t => {
  const f = await pair(t);
  await f.provisioning.inviteMember('also-here', f.tenant.tenantId, { name: 'Author', role: 'author', email });
  await f.auth.accept(mailed(f), f.other.password, f.other.code(), 'local'); f.advance();
  const old = await f.other.login(f.tenant.tenantId), current = await f.login();
  const from = await scheduledReport(f, old.token), to = (await f.auth.verify(current.token)).userId;
  const local = [f.tenant.tenantId, f.tenant.namespaceId];
  // A separate owner's pending report has two recipients. Only the retired
  // recipient loses delivery. A manual run they started also loses authority.
  await query(f, `INSERT INTO h7_jobs (tenant_id, namespace_id, job_id, owner_id, version, spec)
    VALUES (?,?,'team',?,1,?)`, [...local, to, JSON.stringify({ ...report, recipients: [from, to] })]);
  for (const [id, actor, status] of [['manual', from, 'queued'], ['team', to, 'delivering']]) {
    await query(f, `INSERT INTO h7_occurrences (tenant_id, namespace_id, occurrence_id, job_id, owner_id, initiated_by,
      job_version, due, spec, revisions, state, created_at) VALUES (?,?,?,'team',?,?,1,?,'{}','{}',?,'then')`,
    [...local, id, to, actor, id, status]);
  }
  for (const recipient of [from, to]) {
    await query(f, `INSERT INTO h7_deliveries (tenant_id, namespace_id, delivery_id, job_id, occurrence_id, recipient_id,
      state, next_attempt, message) VALUES (?,?,?,'team','team',?,'pending','now','cached')`, [...local, recipient, recipient]);
  }
  const before = await state(f);
  await f.auth.linkIdentity(current.token, email, f.other.password, f.other.code(), 'local');
  const after = await state(f);
  const weekly = rows => rows.filter(r => r.job_id === 'weekly');
  assert.deepEqual(weekly(after.h7_jobs).map(j => [j.owner_id, j.stopped, j.next_run]), [[to, 1, null]]);
  assert.deepEqual(weekly(after.h7_deliveries), weekly(before.h7_deliveries));
  assert.deepEqual(after.h7_jobs.find(j => j.job_id === 'team'), before.h7_jobs.find(j => j.job_id === 'team'));
  const delivery = user => after.h7_deliveries.find(row => row.delivery_id === user);
  assert.equal(delivery(from).state, 'cancelled');
  assert.equal(delivery(from).message, null);
  assert.equal(delivery(to).state, 'pending');
  assert.equal(after.h7_occurrences.find(row => row.occurrence_id === 'manual').state, 'cancelled');
  assert.equal(after.h7_occurrences.find(row => row.occurrence_id === 'team').state, 'delivering');
  const completed = rows => rows.filter(r => r.state === 'succeeded');
  assert.deepEqual(completed(after.h7_occurrences), completed(before.h7_occurrences));
  assert.deepEqual(weekly(after.h7_occurrences).map(r => r.state).sort(), ['cancelled', 'succeeded']);
  assert.ok(weekly(after.h7_occurrences).every(r => r.owner_id === from && r.initiated_by === from));
  assert.ok(!after.h2_memberships.some(m => m.user_id === from));
  // History cannot be replayed as a substitute for a live membership.
  for (const sql of ["UPDATE h7_occurrences SET state = 'queued'", "UPDATE h7_deliveries SET state = 'pending'"]) {
    await assert.rejects(query(f, sql), { code: 'METADATA_REFERENCE_INVALID' });
  }
  assert.deepEqual(await query(f, 'PRAGMA foreign_key_check'), []);
});

test('#514 link by alias moves memberships, preserves invitations and destroys only the retired authority', async t => {
  const f = await pair(t), { auth, other, person, duplicate } = f;
  const another = await workspace(f, 'Another', f.email);
  await auth.accept(another.invitation, f.password, f.code(), 'local'); f.advance();
  const pending = await workspace(f, 'Pending', email);
  await query(f, 'UPDATE h2_invitations SET invited_email = NULL WHERE tenant_id = ?', [pending.tenantId]);
  const current = await f.login(), kept = await auth.login(f.email, f.password, f.code(), another.tenantId, 'local');
  const old = await other.login();
  await query(f, "INSERT INTO h2_login_selections (selection_id,subject,expires_at) VALUES ('prior',?,?)", [duplicate.subject, old.expiresAt]);
  await query(f, "INSERT INTO h2_mcp_clients VALUES ('client','Test','[]','read',0)");
  await query(f, "INSERT INTO h2_mcp_grants VALUES ('grant',?,?,'client','{}','read',0,?,0)", [other.tenantId, duplicate.subject, old.expiresAt]);
  await query(f, "INSERT INTO h2_mcp_tokens VALUES ('opaque',?,'grant','refresh','{}',?,0)", [other.tenantId, old.expiresAt]);
  const before = await state(f);
  const result = await auth.linkIdentity(current.token, alias.toUpperCase(), other.password, other.code(), 'local');
  const after = await state(f);
  assert.deepEqual(result, { merged: true, mergeId: result.mergeId });
  assert.equal(typeof result.mergeId, 'string');
  assert.deepEqual(after.h2_identities, before.h2_identities.filter(r => r.subject === person.subject));
  assert.deepEqual(after.h2_identity_aliases.map(r => r.alias_email).sort(), [email, alias].sort());
  assert.ok(after.h2_identity_aliases.every(r => r.subject === person.subject));
  assert.deepEqual(after.h2_memberships.map(r => ({ ...r })).sort(byTenant),
    before.h2_memberships.map(r => ({ ...r, subject: person.subject })).sort(byTenant));
  function byTenant(a, b) { return a.tenant_id.localeCompare(b.tenant_id); }
  assert.deepEqual(after.h2_invitations.map(r => ({ ...r })),
    before.h2_invitations.map(r => ({ ...r, subject: person.subject, invited_email: r.invited_email ?? email })));
  for (const table of ['h2_login_selections', 'h2_mcp_grants', 'h2_mcp_tokens']) assert.deepEqual(after[table], []);
  assert.deepEqual(after.h2_sessions, before.h2_sessions.filter(r => r.subject === person.subject));
  assert.deepEqual(after.h2_refresh_tokens, before.h2_refresh_tokens.filter(r => r.token_hash !== digest(old.refreshToken)));
  await assert.rejects(auth.verify(old.token), denied);
  await assert.rejects(auth.restore(old.refreshToken), denied);
  await auth.verify(current.token); await auth.verify(kept.token);
  await assert.rejects(auth.login(email, other.password, other.code(), other.tenantId, 'local'), denied);
  for (const address of [f.email, email, alias]) {
    const picker = await auth.login(address, f.password, f.code(), undefined, 'local'); f.advance();
    assert.equal(picker.email, f.email);
    assert.deepEqual(picker.workspaces.map(w => w.tenantId).sort(), [f.tenant.tenantId, another.tenantId, other.tenantId].sort());
    const selected = await auth.completeLogin(picker.selectionToken, other.tenantId, 'local');
    assert.equal((await auth.verify(selected.token)).namespaceId, other.namespaceId);
  }
  await auth.accept(pending.invitation, f.password, f.code(), 'local');
  assert.equal((await query(f, 'SELECT status FROM h2_memberships WHERE tenant_id = ?', [pending.tenantId]))[0].status, 'active');
});

test('#514 failed proofs have one generic outcome without changing either identity or its authority', async t => {
  const f = await pair(t), current = await f.login(), { auth, other } = f;
  const replay = other.code(); await other.login();
  const attempt = (address, password, code) => auth.linkIdentity(current.token, address, password, code, 'local');
  const bad = async promise => { await assert.rejects(promise, denied); assert.deepEqual(await state(f), before); };
  let before = await state(f);
  for (const token of ['', 'mcp_a_' + 'x'.repeat(43), current.refreshToken]) {
    await bad(auth.linkIdentity(token, email, other.password, other.code(), 'local'));
  }
  await bad(attempt('unknown@example.test', other.password, other.code()));
  await bad(attempt(f.email, f.password, f.code()));
  await bad(attempt(email, f.password, other.code()));
  await bad(attempt(email, 'short', other.code()));
  await bad(attempt(email, other.password, undefined));
  await bad(attempt(email, other.password, 'invalid'));
  const next = other.code(1);
  const wrong = ['000000', '000001', '000002', '000003'].find(value => ![other.code(), replay, next].includes(value));
  await bad(attempt(email, other.password, wrong));
  await bad(attempt(email, other.password, replay));
  await query(f, "UPDATE h2_identities SET status = 'enrolling' WHERE email = ?", [email]);
  before = await state(f); await bad(attempt(email, other.password, other.code()));
  await query(f, "UPDATE h2_identities SET status = 'active', password_hash = NULL WHERE email = ?", [email]);
  before = await state(f); await bad(attempt(email, other.password, other.code()));
});

test('#514 same-workspace collision moves ownership, preserves the local profile, past actors and live session', async t => {
  const f = await pair(t), { auth, tenant, other, person, duplicate } = f;
  await f.provisioning.inviteMember('also-here', tenant.tenantId, { name: 'Different name', role: 'author', email });
  await auth.accept(mailed(f), other.password, other.code(), 'local'); f.advance();
  const old = await other.login(tenant.tenantId), elsewhere = await other.login(), current = await f.login();
  const local = await auth.verify(current.token), retired = await auth.verify(old.token);
  const fromUserId = retired.userId, toUserId = local.userId, { tenantId, namespaceId } = tenant;
  const asset = { kind: 'source', ownerId: fromUserId, id: 'owned' };
  await f.db.transaction(async c => {
    await insertResource(c, tenant, asset, { binding: {} });
    await appendOperatorAudit(c, { action: 'source.created', actor: fromUserId, tenantId, subject: asset.id });
  });
  const before = await state(f);
  const result = await auth.linkIdentity(current.token, email, other.password, other.code(), 'local');
  const after = await state(f);
  const users = s => s.h1_resources.filter(r => r.kind === 'user' && r.tenant_id === tenantId);
  assert.deepEqual(users(after), users(before).filter(r => r.resource_id === toUserId));
  assert.equal(users(after).length, 1);
  const owned = after.h1_resources.filter(r => r.resource_id === asset.id);
  assert.deepEqual(owned.map(r => [r.tenant_id, r.namespace_id, r.owner_id]), [[tenantId, namespaceId, toUserId]]);
  const revision = s => s.h1_revisions.find(r => r.tenant_id === tenantId).authorization;
  assert.equal(revision(after), revision(before) + 1);
  assert.deepEqual(after.h2_memberships.filter(r => r.tenant_id === tenantId), before.h2_memberships.filter(r => r.subject === person.subject));
  assert.ok(!after.h2_memberships.some(r => r.subject === duplicate.subject));
  assert.deepEqual(await auth.verify(current.token), local);
  await assert.rejects(auth.verify(old.token), denied); await assert.rejects(auth.verify(elsewhere.token), denied);
  await assert.rejects(auth.restore(old.refreshToken), denied);
  assert.equal((await auth.restore(current.refreshToken)).tenantId, tenantId);
  assert.deepEqual(after.h8_audit.slice(0, before.h8_audit.length), before.h8_audit);
  assert.deepEqual(after.h1_outbox.slice(before.h1_outbox.length).map(r => [r.event_type, r.tenant_id]), [['membership.assets-transferred', tenantId]]);
  const [audit] = after.h8_audit.filter(r => r.action === 'identity.merge-assets-transferred');
  assert.equal(audit.actor, toUserId); assert.equal(audit.subject, fromUserId);
  for (const viewer of [undefined, local]) {
    const { items } = await readWorkspaceAudit(f.db, tenantId, { viewer });
    assert.equal(items.find(r => r.action === 'source.created').actor, fromUserId);
    const event = items.find(r => r.eventId === audit.event_id);
    assert.equal(event.action, 'membership.assets-transferred');
    assert.deepEqual(event.detail, { fromUserId, toUserId, moved: 1 });
    for (const hidden of ['merge', other.tenantId, person.subject, duplicate.subject, result.mergeId]) assert.ok(!JSON.stringify(items).includes(hidden));
  }
});

test('#514 retiring a shared local user drops only their access and keeps past authors on editable work', async t => {
  const f = await pair(t), { auth, tenant, other } = f;
  await f.provisioning.inviteMember('shared', tenant.tenantId, { name: 'Author', role: 'author', email });
  await auth.accept(mailed(f), other.password, other.code(), 'local'); f.advance();
  const old = await other.login(tenant.tenantId), current = await f.login();
  const from = (await auth.verify(old.token)).userId, to = (await auth.verify(current.token)).userId;
  const user = id => ({ type: 'user', id }), group = { type: 'group', id: from };
  const dataset = { kind: 'dataset', id: 'sales' }, schema = { columns: [{ name: 'amount', type: 'DECIMAL' }] };
  const grant = principal => ({ principal, role: 'viewer' });
  await f.db.transaction(async c => {
    const put = (key, body) => insertResource(c, tenant, key, body);
    await put({ kind: 'group', id: from }, { name: 'Sales', userIds: [from] });
    await put({ kind: 'folder', id: 'shared' }, { name: 'Shared', grants: [grant(user(from)), grant(group)] });
    await put({ kind: 'folder', id: 'private' }, { name: 'Private', grants: [grant(user(from))] });
    await put(dataset, { definition: {}, sources: [] });
    await put({ kind: 'policy', id: 'access' }, { datasetId: 'sales', dataSetArn: 'sales', rowLevel: true,
      rowRules: [{ id: 'row', principals: [user(from)], predicate: { column: 'amount', operator: 'is-null' } }],
      protectedColumns: ['amount'], columnGrants: [{ id: 'col', column: 'amount', effect: 'allow', principals: [user(from), group] }] });
    await put({ kind: 'source', id: 'input', ownerId: from }, {
      binding: { version: 4, connectorId: 'file', state: 'active', columns: schema.columns,
        objectId: 'upload', expiresAt: new Date(f.clock() + 86400000).toISOString(), rowCount: 1 },
      policy: { rowLevel: true, rowRules: [{ id: 'row', principals: [user(from)], predicate: { column: 'amount', operator: 'is-null' } }] },
    });
    await put({ kind: 'prepared-dataset', id: 'recipe', ownerId: from }, { resource: {
      resourceType: 'dataset', dataSetId: 'recipe', name: 'Recipe', physicalTableMap: {}, importMode: 'DIRECT_QUERY',
      opensightPrep: { version: 1, input: 'input', steps: [] },
    } });
    const wireDefinition = { DataSetIdentifierDeclarations: [{ Identifier: 'sales', DataSetArn: 'sales' }] };
    await put({ kind: 'dashboard', id: 'report' }, {
      definition: { DashboardId: 'report', Definition: wireDefinition }, folderId: null,
      datasets: [{ kind: 'prepared-dataset', id: 'recipe', ownerId: from }],
      published: { id: 'report', sourceAnalysisId: 'a', sourceActive: true, latest: 1, versions: [{
        version: 1, sourceAnalysisId: 'a', name: 'Report', publishedAt: new Date(f.clock()).toISOString(), publishedBy: from,
        wireDefinition, definition: { dataSetIdentifierDeclarations: [{ identifier: 'sales' }] }, errors: [],
        bindingOwnerId: from, datasetBindings: { sales: { kind: 'prepared-dataset', id: 'recipe' } },
      }] },
      inputGrants: { 1: [{ principal: user(from), stamp: 'a'.repeat(64), inputs: [{ sourceId: 'input', columns: ['amount'], predicate: null }] }] },
    });
  });
  const metadata = new TenantMetadata(f.db, f.db);
  const context = token => metadata.authenticate(token, value => auth.verify(value));
  await metadata.assetTransaction(await context(old.token), true, catalog => {
    new MetricCatalog(catalog).create('total', dataset, { name: 'Total', expression: '{amount}', defaultAggregation: 'SUM',
      format: { style: 'number', decimalPlaces: 2 }, description: '', synonyms: [] }, schema);
    new PrepTemplateCatalog(catalog).propose('template', 'recipe', 'Sales');
  });
  const before = await state(f);
  await auth.linkIdentity(current.token, email, other.password, other.code(), 'local');
  const after = await state(f);
  const body = id => JSON.parse(after.h1_resources.find(r => r.resource_id === id && r.kind !== 'user').body);
  assert.deepEqual(body(from).userIds, []);
  assert.deepEqual(body('shared').grants, [grant(group)]);
  assert.deepEqual(body('private').grants, []);
  assert.equal(body('access').rowLevel, true);
  assert.deepEqual(body('access').rowRules, []);
  assert.deepEqual(body('access').protectedColumns, ['amount']);
  assert.deepEqual(body('access').columnGrants[0].principals, [group]);
  assert.deepEqual(body('input').policy, { rowLevel: true, rowRules: [] });
  assert.deepEqual(body('report').inputGrants, { 1: [] });
  assert.equal(body('report').published.versions[0].publishedBy, from);
  assert.equal(body('report').published.versions[0].bindingOwnerId, to);
  assert.ok(!after.h1_links.some(r => r.kind === 'dashboard' && r.target_kind === 'source'));
  assert.equal(body('template').owner, to);
  assert.equal(body('template').source.ownerId, to);
  assert.ok(!after.h1_links.some(r => r.target_kind === 'user' && r.target_id === from));
  for (const id of ['total', 'template']) {
    assert.deepEqual(body(id).audit, JSON.parse(before.h1_resources.find(r => r.resource_id === id).body).audit);
  }
  await metadata.assetTransaction(await context(current.token), true, catalog => {
    const metric = new MetricCatalog(catalog).publish('total', 1, schema);
    const template = new PrepTemplateCatalog(catalog).publish('template', 1);
    for (const record of [metric, template]) assert.deepEqual(record.body.audit.map(e => e.actor), [from, to]);
  });
});

test('#514 only a live session of the survivor can read the private link history', async t => {
  const f = await pair(t), { auth, person, other, duplicate } = f;
  const third = await enroll(f, 'Third', 'third@example.test');
  const outsider = await third.login(), old = await other.login(), current = await f.login();
  assert.deepEqual(await auth.listOwnMerges(current.token), []);
  const { mergeId } = await auth.linkIdentity(current.token, email, other.password, other.code(), 'local');
  const history = await query(f, 'SELECT * FROM h2_identity_merges');
  assert.deepEqual(history.map(r => ({ ...r })), [{ merge_id: mergeId, surviving_subject: person.subject,
    retired_subject: duplicate.subject, actor: person.subject, reason: null, created_at: f.clock() }]);
  const audits = await query(f, "SELECT * FROM h8_audit WHERE action = 'identity.merged'");
  assert.equal(audits.length, 1);
  assert.equal(audits[0].tenant_id, null);
  assert.equal(audits[0].subject, person.subject);
  assert.deepEqual(JSON.parse(audits[0].detail), { mergeId });
  assert.deepEqual(await auth.listOwnMerges(current.token), [{ mergeId, createdAt: f.clock(), actor: person.subject, reason: null }]);
  assert.deepEqual(await auth.listOwnMerges(outsider.token), []);
  for (const token of [old.token, current.refreshToken, 'mcp_a_' + 'a'.repeat(43)]) await assert.rejects(auth.listOwnMerges(token), denied);
  await auth.logout(current.token);
  await assert.rejects(auth.listOwnMerges(current.token), denied);
});

test('#514 hosted and invocation routes require a browser bearer and never reveal another workspace', async t => {
  const f = await pair(t), { token } = await f.login();
  const request = await serving(t, f, {}, { clock: f.clock, mailTransport: f.mail });
  const invoke = await serving(t, f, {}, { clock: f.clock, invocation: { signal: new AbortController().signal } });
  const link = '/api/auth/link', history = '/api/auth/merges';
  const input = { email, password: f.other.password, code: f.other.code() };
  const post = (body, bearer = token) => request(link, { method: 'POST', token: bearer, body });
  const wrong = await post({ ...input, password: f.password });
  assert.equal(wrong.status, 401); assert.equal(wrong.body.errorCode, denied.code);
  for (const response of [await post({ ...input, email: 'unknown@example.test' }), await post({ ...input, code: undefined }),
    await post(input, ''), await request(history), await request(history, { token: 'mcp_a_' + 'a'.repeat(43) })]) {
    assert.equal(response.status, 401);
    assert.deepEqual(response.body, wrong.body);
  }
  assert.equal((await post({ ...input, subject: f.person.subject })).status, 403);
  assert.equal((await request(link, { token })).status, 405);
  assert.equal((await request(history, { token, method: 'POST', body: {} })).status, 405);
  assert.deepEqual((await request(history, { token })).body, { merges: [] });
  const linked = await invoke(link, { token, method: 'POST', body: input });
  assert.equal(linked.status, 200);
  const { mergeId } = linked.body;
  assert.deepEqual(linked.body, { merged: true, mergeId });
  const stored = await invoke(history, { token });
  assert.equal(stored.status, 200);
  assert.deepEqual(stored.body, { merges: [{ mergeId, createdAt: f.clock(), reason: null, actor: f.person.subject }] });
  const users = await request('/api/users', { token });
  assert.equal(users.status, 200);
  assert.equal(users.body.length, 1);
  assert.deepEqual(Object.keys(users.body[0]).sort(), ['id', 'lastActivityAt', 'name', 'namespaceId', 'role']);
  assert.equal(users.body[0].namespaceId, f.tenant.namespaceId);
  const session = await request('/api/session', { token });
  for (const hidden of [f.other.tenantId, f.other.namespaceId, email, alias, f.duplicate.subject, mergeId]) {
    assert.ok(!JSON.stringify([session.body, users.body]).includes(hidden));
  }
  for (const suffix of ['users', 'invitations', 'auth/merges']) {
    const scoped = id => request('/api/namespaces/' + id + '/' + suffix, { token });
    const foreign = await scoped(f.other.namespaceId), absent = await scoped('missing');
    assert.ok([403, 404].includes(foreign.status));
    assert.equal(foreign.status, absent.status); assert.deepEqual(foreign.body, absent.body);
  }
  assert.notEqual((await request('/api/namespaces/' + f.tenant.namespaceId + '/auth/merges', { token })).status, 200);
});

test('#514 gateway admits only the two unscoped link and history methods', () => {
  for (const [path, method] of [['link', 'POST'], ['merges', 'GET']]) {
    const route = '/api/api/auth/' + path;
    const adapt = (uri, verb) => adaptGatewayRequest(event(uri, verb, verb === 'POST' ? {} : undefined), runtimeEnv());
    assert.equal(adapt(route, method).path, '/api/auth/' + path);
    assert.throws(() => adapt(route, method === 'GET' ? 'POST' : 'GET'));
    assert.throws(() => adapt('/api/api/namespaces/one/auth/' + path, method), { code: 'RESOURCE_NOT_FOUND' });
  }
});

test('#514 failed audit rolls back the entire merge, including TOTP, and concurrent retries can commit only once', async t => {
  const f = await pair(t), current = await f.login();
  await f.other.login();
  const code = f.other.code(), link = () => f.auth.linkIdentity(current.token, email, f.other.password, code, 'local');
  const before = await state(f);
  await query(f, `CREATE TRIGGER fail_audit BEFORE INSERT ON h8_audit WHEN NEW.action = 'identity.merged'
    BEGIN SELECT RAISE(ABORT, 'audit offline'); END`);
  await assert.rejects(link(), /audit offline/);
  assert.deepEqual(await state(f), before);
  await query(f, 'DROP TRIGGER fail_audit');
  const results = await Promise.allSettled([link(), link()]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, denied.code);
  assert.equal((await f.auth.listOwnMerges(current.token)).length, 1);
});

test('#514 a password alone suffices only without an enrolled authenticator, with caller and address budgets', async t => {
  const f = await pair(t), { auth, other } = f;
  const current = await f.login();
  await query(f, 'UPDATE h2_identities SET totp_secret = NULL WHERE email = ?', [email]);
  const link = address => auth.linkIdentity(current.token, address, other.password, undefined, 'local');
  const limited = { code: 'AUTH_RATE_LIMITED', status: 429 };
  for (let i = 0; i < 10; i++) await auth.limit('link-email:' + email, 'other-peer');
  await assert.rejects(link(alias), limited);
  await query(f, 'DELETE FROM h2_attempts');
  for (let i = 0; i < 10; i++) await auth.limit('link:' + f.person.subject, 'another-peer');
  await assert.rejects(link(email), limited);
  await query(f, 'DELETE FROM h2_attempts');
  assert.equal((await link(email)).merged, true);
});
