import test from 'node:test';
import assert from 'node:assert/strict';
import { readWorkspaceAudit } from '../dist/operator-audit.js';
import { digest } from '../dist/auth-crypto.js';
import { sessionFixture, request } from './embed-session-helpers.mjs';
import { readerMember } from './embed-content-helpers.mjs';
import { httpStack } from './embed-http-helpers.mjs';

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

test('#517 only redeemed sessions expire in history, once across credential and asset checks', async t => {
  const f = await sessionFixture(t), pending = await f.issue();
  const issued = await f.issue(request({ SessionLifetimeInMinutes: 15 })), active = await f.redeem(issued);
  f.advance(900001);
  await assert.rejects(f.redeem(pending), { code: 'EMBED_BOOTSTRAP_EXPIRED' });
  await assert.rejects(f.sessions.asset(pending.sessionId, 'logo'), { code: 'EMBED_BOOTSTRAP_EXPIRED' });
  await assert.rejects(f.sessions.verify(issued.sessionId, 'wrong'), { code: 'INVALID_EMBED_TOKEN' });
  const expired = async () => (await history(f)).filter(e => e.action === 'embed.session.expired');
  assert.deepEqual(await expired(), []);
  const verify = () => assert.rejects(f.sessions.verify(issued.sessionId, active.credential), { code: 'EMBED_SESSION_EXPIRED', status: 401 });
  await Promise.all([verify(), verify()]);
  assert.equal((await expired()).length, 1);
  await verify();
  await assert.rejects(f.sessions.asset(issued.sessionId, 'logo'), { code: 'EMBED_SESSION_EXPIRED' });
  const entries = await expired();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].subject, issued.sessionId);
  assert.equal(entries[0].createdAt, new Date(f.clock()).toISOString());
  assert.deepEqual(entries[0].detail, { namespaceId: f.identity.namespaceId, issuerId: f.identity.userId,
    userId: f.identity.userId, anonymous: false, experienceKind: 'dashboard', dashboardId: 'dashboard' });
});

test('#517 first expiry observation can be an asset check or a rolled-back bookmark write', async t => {
  const f = await sessionFixture(t);
  const first = await f.issue(), second = await f.issue(), third = await f.issue({ ExperienceConfiguration: { FullApp: { InitialPath: '/data' } } });
  const active = await f.redeem(first);
  await f.redeem(second);
  await f.redeem(third);
  const expired = { code: 'EMBED_SESSION_EXPIRED', status: 401 };
  await assert.rejects(f.sessions.writeBookmarks(first.sessionId, active.credential, async () => { f.advance(36000000); }), expired);
  await assert.rejects(f.sessions.asset(second.sessionId, 'logo'), expired);
  await assert.rejects(f.sessions.authorizeRendererAsset(third.sessionId, f.sessions.rendererAssetScope(third.sessionId)), expired);
  const events = (await history(f)).filter(e => e.action === 'embed.session.expired');
  assert.deepEqual(events.map(e => e.subject).sort(), [first.sessionId, second.sessionId, third.sessionId].sort());
});

test('#517 workspace history isolates the full lifecycle and never stores session secrets', async t => {
  const f = await sessionFixture(t), { call } = await httpStack(t, f);
  const other = await f.provisioning.provision('second-workspace', { name: 'Other', displayName: 'Other',
    administrator: { email: 'other@example.test', name: 'Other administrator' } });
  const context = await f.context();
  const secrets = [f.key.secret.toString('base64'), digest(f.key.secret), 'private-claim'];
  async function redeem(issued) {
    const active = await f.redeem(issued), bootstrap = new URL(issued.EmbedUrl).hash.slice('#bootstrap='.length);
    const [row] = await f.db.transaction(c => c.query('SELECT bootstrap_hash, credential_hash FROM h6_sessions WHERE session_id = ?', [issued.sessionId]));
    secrets.push(active.credential, digest(active.credential), row.credential_hash, bootstrap, digest(bootstrap),
      row.bootstrap_hash, ...bootstrap.split('.').slice(2));
    return active;
  }
  const original = await f.issue(request({ SessionLifetimeInMinutes: 15, SessionTags: [{ Key: 'region', Value: 'private-claim' }] }));
  const active = await redeem(original);
  f.advance(900001);
  await assert.rejects(f.sessions.verify(original.sessionId, active.credential), { code: 'EMBED_SESSION_EXPIRED' });
  const replacement = await f.sessions.renew(context, original.sessionId);
  await redeem(replacement);
  await f.sessions.revoke(context, replacement.sessionId);

  const response = await call('/api/v1/workspace/action-history', 'GET', undefined, 'Bearer ' + (await f.login()).token);
  assert.equal(response.status, 200);
  const entries = response.body.items.filter(e => e.action.startsWith('embed.session.'));
  assert.deepEqual(entries.map(e => e.action).sort(), ['embed.session.expired', 'embed.session.issued',
    'embed.session.issued', 'embed.session.renewed', 'embed.session.revoked']);
  assert.ok(entries.every(e => e.tenantId === context.tenantId && e.detail.dashboardId === 'dashboard'));
  assert.deepEqual(await history(f, other.tenantId), []);
  const stored = await f.db.transaction(c => c.query("SELECT * FROM h8_audit WHERE action LIKE 'embed.session.%'"));
  assert.equal(stored.length, entries.length);
  const dump = JSON.stringify(stored);
  for (const row of stored) assert.doesNotMatch(row.detail, /"\w*(bootstrap|credential|fingerprint|secret|token|hash|SessionTags)\w*"\s*:|\[redacted\]/i);
  for (const secret of secrets) assert.ok(!dump.includes(secret), 'secret material reached the audit log');
});

test('#517 audit failures roll back mutations but expiry stays a sanitized, retryable 401', async t => {
  const f = await sessionFixture(t), context = await f.context(), issued = await f.issue(), active = await f.redeem(issued);
  const execute = sql => f.db.transaction(c => c.query(sql));
  await execute(`CREATE TRIGGER fail_audit BEFORE INSERT ON h8_audit
    WHEN NEW.action IN ('embed.session.renewed', 'embed.session.revoked', 'embed.session.expired')
    BEGIN SELECT RAISE(ABORT, 'private storage error'); END`);
  await assert.rejects(f.sessions.renew(context, issued.sessionId), /private storage error/);
  await assert.rejects(f.sessions.revoke(context, issued.sessionId), /private storage error/);
  await execute(`CREATE TRIGGER fail_issue BEFORE INSERT ON h8_audit
    WHEN NEW.action = 'embed.session.issued' BEGIN SELECT RAISE(ABORT, 'private storage error'); END`);
  await assert.rejects(f.issue(), /private storage error/);
  assert.deepEqual((await execute('SELECT session_id FROM h6_sessions')).map(row => row.session_id), [issued.sessionId]);
  const verify = () => f.sessions.verify(issued.sessionId, active.credential);
  await verify();
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args));
  f.advance(36000000);
  await assert.rejects(verify(), { code: 'EMBED_SESSION_EXPIRED', status: 401 });
  assert.deepEqual(logs, [['WORKSPACE_AUDIT_APPEND_FAILED', 'AUDIT_APPEND_FAILED']]);
  assert.deepEqual((await history(f)).map(e => e.action), ['embed.session.issued']);
  await execute('DROP TRIGGER fail_audit');
  await assert.rejects(verify(), { code: 'EMBED_SESSION_EXPIRED', status: 401 });
  assert.deepEqual((await history(f)).map(e => e.action), ['embed.session.expired', 'embed.session.issued']);
});
