import test from 'node:test';
import assert from 'node:assert/strict';
import { readWorkspaceAudit } from '../dist/operator-audit.js';
import { sessionFixture, request } from './embed-session-helpers.mjs';
import { readerMember } from './embed-content-helpers.mjs';

async function history(f, tenantId = f.tenant.tenantId) {
  const { items } = await readWorkspaceAudit(f.db, tenantId);
  return items.filter(entry => entry.action.startsWith('embed.session.'));
}

test('#517 issuance appears in workspace history with the issuer, viewer and target identifiers only', async t => {
  const f = await sessionFixture(t), reader = await readerMember(f);
  const issued = await f.issue(request({ UserArn: f.arn('user', reader.identity.userId),
    SessionTags: [{ Key: 'region', Value: 'private-claim' }] }));
  const entries = await history(f);
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.equal(entry.action, 'embed.session.issued');
  assert.equal(entry.tenantId, f.tenant.tenantId);
  assert.equal(entry.actor, f.identity.userId);
  assert.equal(entry.subject, issued.sessionId);
  assert.deepEqual(entry.detail, { namespaceId: f.identity.namespaceId, issuerId: f.identity.userId,
    userId: reader.identity.userId, anonymous: false, experienceKind: 'dashboard', dashboardId: 'dashboard' });
});

test('#517 standalone schema setup supports audit and projects only the relevant asset IDs', async t => {
  const f = await sessionFixture(t);
  await f.db.transaction(async c => {
    await c.query('DROP TABLE h8_audit');
    await c.query('DROP TABLE h8_audit_schema');
  });
  await f.sessions.initialize();
  const cases = [
    [{ DashboardVisual: { InitialDashboardVisualId: { DashboardId: 'sales', SheetId: 'sheet', VisualId: 'total' } } },
      { experienceKind: 'visual', dashboardId: 'sales', visualId: 'total' }],
    [{ QSearchBar: { InitialTopicId: 'orders' } }, { experienceKind: 'q', datasetId: 'orders' }],
    [{ QuickSightConsole: { InitialPath: '/start/analyses/report' } }, { experienceKind: 'console', analysisId: 'report' }],
    [{ FullApp: { InitialPath: '/dashboards/sales' } }, { experienceKind: 'full-app', dashboardId: 'sales' }],
    [{ FullApp: { InitialPath: '/analyses/author/report' } }, { experienceKind: 'full-app', analysisId: 'report' }],
    [{ FullApp: { InitialPath: '/data' } }, { experienceKind: 'full-app' }],
  ];
  for (const [ExperienceConfiguration, target] of cases) {
    const anonymous = target.experienceKind === 'visual';
    const issued = await f.issue({ ExperienceConfiguration, ...(anonymous ? { Namespace: 'virtual',
      AuthorizedResourceArns: [f.arn('dashboard', 'sales'), f.arn('dashboard', 'unrelated')] } : {}) }, anonymous);
    const entry = (await history(f)).find(e => e.subject === issued.sessionId);
    assert.deepEqual(entry.detail, { namespaceId: f.identity.namespaceId, issuerId: f.identity.userId,
      userId: f.identity.userId, anonymous, ...target });
  }
});

test('#517 racing renewals leave only the winning replacement and link it to the old session', async t => {
  const f = await sessionFixture(t), context = await f.context(), original = await f.issue();
  const renew = () => f.sessions.renew(context, original.sessionId);
  const attempts = await Promise.allSettled([renew(), renew()]);
  const winners = attempts.filter(result => result.status === 'fulfilled');
  assert.equal(winners.length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'EMBED_SESSION_REVOKED');
  const replacement = winners[0].value, entries = await history(f);
  assert.equal(entries.length, 3);
  const issued = entries.filter(e => e.action === 'embed.session.issued');
  assert.deepEqual(issued.map(e => e.subject).sort(), [original.sessionId, replacement.sessionId].sort());
  const renewed = entries.find(e => e.action === 'embed.session.renewed');
  assert.equal(renewed.subject, original.sessionId);
  assert.equal(renewed.actor, context.userId);
  assert.deepEqual(renewed.detail, { ...issued[0].detail, replacementSessionId: replacement.sessionId });
});

test('#517 revocation identifies the acting administrator separately from the original issuer', async t => {
  const f = await sessionFixture(t), reader = await readerMember(f), admin = await f.context();
  const issued = await f.sessions.issue(await reader.context(), request());
  await f.sessions.revoke(admin, issued.sessionId);
  await f.sessions.revoke(admin, issued.sessionId);
  const entries = await history(f);
  assert.equal(entries.length, 2);
  const revoked = entries.find(e => e.action === 'embed.session.revoked');
  assert.equal(revoked.actor, admin.userId);
  assert.equal(revoked.subject, issued.sessionId);
  assert.deepEqual(revoked.detail, { namespaceId: admin.namespaceId, issuerId: reader.identity.userId,
    userId: reader.identity.userId, anonymous: false, experienceKind: 'dashboard', dashboardId: 'dashboard' });
});
