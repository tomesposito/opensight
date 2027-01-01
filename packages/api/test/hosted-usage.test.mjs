import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { h8Fixture, serveH8 } from './h8-helpers.mjs';
import { HostedUsage, initializeUsage, entitlementConfig, resourceBytes } from '../dist/hosted-usage.js';
import { TenantMetadata } from '../dist/metadata.js';
import { HostedSources } from '../dist/hosted-sources.js';
import { HostedData } from '../dist/hosted-data.js';
import { TenantBudgets } from '../dist/budgets.js';
import { budgetConfig } from './budget-helpers.mjs';
import { endpoints, registration, upload } from './source-helpers.mjs';
import { JobStore } from '../dist/job-store.js';
import { JobRunner } from '../dist/job-runner.js';
import { executor, report, refresh } from './job-helpers.mjs';
import { StubMailTransport } from '../dist/mail.js';
import { drainHostedServer } from '../dist/hosted-server.js';
const limits = { apiCalls: 5, storageBytes: 100000, computeAttempts: 2 };
export const usageEnvironment = { OPENSIGHT_REFERENCE: 'single-node', OPENSIGHT_REFERENCE_LOCATION: 'local', OPENSIGHT_ENTITLEMENTS: JSON.stringify({ defaults: limits, tenants: {} }) };
async function setup(t, overrides = {}) {
  const f = await h8Fixture(t); await initializeUsage(f.db);
  const config = { defaults: { ...limits, ...overrides }, tenants: {} };
  let now = Date.UTC(2026, 9, 3);
  const usage = new HostedUsage(f.db, config, () => now), metadata = new TenantMetadata(f.db, f.db, usage);
  const login = (ns = 'one') => metadata.authenticate(null, async () => ({ namespaceId: ns, userId: 'admin' }));
  return { ...f, config, usage, metadata, login, setTime: iso => { now = Date.parse(iso); }, advance: () => { now += 86400000; } };
}

test('H8 competing tenants have atomic durable monthly limits, exact events, restart and UTC month reset', async t => {
  const f = await setup(t), one = await f.login(), two = await f.login('two'), started = performance.now();
  const run = c => f.usage.consume(f.metadata, c, 'apiCalls');
  const results = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => run(i % 2 ? one : two)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 10);
  assert.equal(results.filter(r => r.status === 'rejected' && r.reason.code === 'USAGE_LIMIT_EXCEEDED').length, 30);
  const events = await f.db.transaction(c => c.query('SELECT * FROM h8_usage_events'));
  assert.equal(events.length, 40); assert.ok(events.every(e => e.amount === 1 && e.unit === 'call'));
  assert.equal(new Set(events.map(e => e.event_id)).size, 40);
  await assert.rejects(run({ ...one, tenantId: two.tenantId }), { code: 'TENANT_CONTEXT_REQUIRED' });
  await assert.rejects(new HostedUsage(f.db, f.config, f.usage.clock).consume(f.metadata, one, 'apiCalls'), { code: 'USAGE_LIMIT_EXCEEDED' });
  f.advance(); await assert.rejects(run(one), { code: 'USAGE_LIMIT_EXCEEDED', status: 429 });
  while (new Date(f.usage.clock()).getUTCMonth() === 9) f.advance();
  assert.equal(new Date(f.usage.clock()).toISOString(), '2026-11-01T00:00:00.000Z');
  await run(one);
  t.diagnostic(`H8 load: 40 concurrent submissions, 10 admitted, 30 denied; elapsed ${Math.round(performance.now() - started)} ms`);
});

test('225 monthly API/query quotas exhaust across days and concurrent instances, retain daily ledgers and reset next month', async t => {
  const f = await setup(t, { apiCalls: 3, computeAttempts: 3 }), context = await f.login(), other = await f.login('two');
  let now = Date.UTC(2026, 9, 1);
  const usage = new HostedUsage(f.db, f.config, () => now), restarted = new HostedUsage(f.db, f.config, () => now);
  for (const metric of ['apiCalls', 'computeAttempts']) {
    now = Date.UTC(2026, 9, 1);
    await usage.consume(f.metadata, context, metric);
    now = Date.UTC(2026, 9, 31, 23, 59, 59);
    const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => (i % 2 ? usage : restarted).consume(f.metadata, context, metric)));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 2);
    assert.equal(results.filter(r => r.status === 'rejected' && r.reason.code === 'USAGE_LIMIT_EXCEEDED' && r.reason.status === 429).length, 10);
    await assert.rejects(usage.consume(f.metadata, context, metric), { code: 'USAGE_LIMIT_EXCEEDED', status: 429 });
    await usage.consume(f.metadata, other, metric);
    assert.match(await usage.metrics(), new RegExp(`opensight_usage_admitted\\{tenant="tenant-one",metric="${metric}",period="2026-10-31"\\} 2`));
    now = Date.UTC(2026, 10, 1);
    await restarted.consume(f.metadata, context, metric);
    const rows = await f.db.transaction(c => c.query('SELECT period, admitted, denied FROM h8_usage WHERE tenant_id = ? AND namespace_id = ? AND metric = ? ORDER BY period', [context.tenantId, context.namespaceId, metric]));
    assert.deepEqual(rows.map(row => ({ ...row })), [
      { period: '2026-10-01', admitted: 1, denied: 0 },
      { period: '2026-10-31', admitted: 2, denied: 11 },
      { period: '2026-11-01', admitted: 1, denied: 0 },
    ]);
    const events = await f.db.transaction(c => c.query('SELECT created_at, unit, amount, outcome FROM h8_usage_events WHERE tenant_id = ? AND namespace_id = ? AND metric = ? ORDER BY created_at, outcome', [context.tenantId, context.namespaceId, metric]));
    const event = (created_at, outcome) => ({ created_at, unit: metric === 'apiCalls' ? 'call' : 'attempt', amount: 1, outcome });
    assert.deepEqual(events.map(row => ({ ...row })), [event('2026-10-01T00:00:00.000Z', 'admitted'),
      ...Array.from({ length: 2 }, () => event('2026-10-31T23:59:59.000Z', 'admitted')),
      ...Array.from({ length: 11 }, () => event('2026-10-31T23:59:59.000Z', 'denied')),
      event('2026-11-01T00:00:00.000Z', 'admitted')]);
  }
  const rollup = await usage.rollupMonthlyUsage(context, '2026-10');
  assert.deepEqual([rollup.apiCallsAdmitted, rollup.apiCallsDenied, rollup.computeAttemptsAdmitted, rollup.computeAttemptsDenied], [3, 11, 3, 11]);
});

test('225 monthly admission fails closed on corrupt earlier-day counters and unsafe sums without recording anything', async t => {
  const f = await setup(t), context = await f.login();
  // SQLite refuses to decode unsafe BIGINTs as numbers; text preserves corrupt fixtures for comparison.
  const snapshot = () => f.db.transaction(async c => ({ rows: await c.query('SELECT tenant_id, namespace_id, period, metric, CAST(admitted AS TEXT) AS admitted, CAST(denied AS TEXT) AS denied FROM h8_usage ORDER BY period, metric'), events: await c.query('SELECT * FROM h8_usage_events ORDER BY event_id') }));
  for (const metric of ['apiCalls', 'computeAttempts']) {
    for (const counter of ['admitted', 'denied']) for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, 'corrupt', '']) {
      await f.db.transaction(c => c.query('INSERT INTO h8_usage VALUES (?,?,?,?,?,?)', [context.tenantId, context.namespaceId, '2026-10-02', metric, counter === 'admitted' ? value : 0, counter === 'denied' ? value : 0]));
      const before = await snapshot();
      await assert.rejects(f.usage.consume(f.metadata, context, metric), { code: 'ENTITLEMENT_UNRESOLVED', status: 503 });
      assert.deepEqual(await snapshot(), before);
      await f.db.transaction(c => c.query('DELETE FROM h8_usage'));
    }
    await f.db.transaction(async c => {
      await c.query('INSERT INTO h8_usage VALUES (?,?,?,?,?,0)', [context.tenantId, context.namespaceId, '2026-10-01', metric, Number.MAX_SAFE_INTEGER]);
      await c.query('INSERT INTO h8_usage VALUES (?,?,?,?,1,0)', [context.tenantId, context.namespaceId, '2026-10-02', metric]);
    });
    const before = await snapshot();
    await assert.rejects(f.usage.consume(f.metadata, context, metric), { code: 'ENTITLEMENT_UNRESOLVED', status: 503 });
    assert.deepEqual(await snapshot(), before);
    await f.db.transaction(c => c.query('DELETE FROM h8_usage'));
    await f.db.transaction(c => c.query('INSERT INTO h8_usage VALUES (?,?,?,?,?,?)', [context.tenantId, context.namespaceId, '2026-10-03', metric, limits[metric], Number.MAX_SAFE_INTEGER]));
    const beforeDenial = await snapshot();
    await assert.rejects(f.usage.consume(f.metadata, context, metric), { code: 'ENTITLEMENT_UNRESOLVED', status: 503 });
    assert.deepEqual(await snapshot(), beforeDenial);
    await f.db.transaction(c => c.query('DELETE FROM h8_usage'));
  }
});

test('225 monthly admission isolates the UTC month and metric, and zero limits deny across months', async t => {
  const f = await setup(t), context = await f.login();
  for (const metric of ['apiCalls', 'computeAttempts']) {
    for (const day of ['2026-09-30', '2026-11-01']) await f.db.transaction(c => c.query('INSERT INTO h8_usage VALUES (?,?,?,?,?,0)', [context.tenantId, context.namespaceId, day, metric, -1]));
    await f.usage.consume(f.metadata, context, metric);
    await f.db.transaction(c => c.query('UPDATE h8_usage SET admitted = ? WHERE metric = ?', [limits[metric], metric]));
  }
  const zero = new HostedUsage(f.db, { defaults: { ...limits, apiCalls: 0, computeAttempts: 0 }, tenants: {} }, () => Date.UTC(2026, 11, 1));
  for (const metric of ['apiCalls', 'computeAttempts']) {
    await assert.rejects(zero.consume(f.metadata, context, metric), { code: 'USAGE_LIMIT_EXCEEDED', status: 429 });
  }
  const rows = await f.db.transaction(c => c.query("SELECT admitted, denied FROM h8_usage WHERE period = '2026-12-01' ORDER BY metric"));
  assert.deepEqual(rows.map(row => ({ ...row })), [{ admitted: 0, denied: 1 }, { admitted: 0, denied: 1 }]);
});

test('H8 storage gates encrypted sources/uploads and embedded metadata transactionally', async t => {
  const f = await setup(t, { storageBytes: 500 }), context = await f.login();
  const sources = new HostedSources(f.metadata, f.env.OPENSIGHT_AUTH_ENCRYPTION_KEY, endpoints);
  const before = await f.db.transaction(c => resourceBytes(c, context));
  await assert.rejects(sources.create(context, 'oversize', registration()), { code: 'USAGE_LIMIT_EXCEEDED' });
  await assert.rejects(sources.upload(context, upload()), { code: 'USAGE_LIMIT_EXCEEDED' });
  assert.equal(await f.db.transaction(c => resourceBytes(c, context)), before);
  assert.equal((await f.metadata.list(context, 'secret')).length, 0);
  await f.metadata.put(context, { kind: 'group', id: 'small' }, { name: 'small', userIds: [] });
  const stored = await f.db.transaction(c => c.query("SELECT event_type FROM h1_outbox WHERE event_type LIKE 'usage.storage.bytes:%'"));
  assert.equal(stored.length, 1);
  assert.equal(Number(stored[0].event_type.split(':')[1]), await f.db.transaction(c => resourceBytes(c, context)));
  // Tightening a policy still permits shrinking/removal; growth rolls back.
  const tighter = new HostedUsage(f.db, { defaults: { ...limits, storageBytes: 0 }, tenants: {} });
  const metadata = new TenantMetadata(f.db, f.db, tighter), fresh = await metadata.authenticate(null, async () => ({ namespaceId: 'one', userId: 'admin' }));
  await metadata.remove(fresh, { kind: 'group', id: 'small' }, 1);
});

test('H8 compute denies scheduled refresh/report and manual refresh before executor or source I/O', async t => {
  const f = await setup(t, { computeAttempts: 0 }), context = await f.login();
  const e = executor(); let executions = 0; e.execute = async () => { executions++; return {}; };
  const store = new JobStore(f.db, f.metadata, () => new Date(f.usage.clock())), runner = new JobRunner(store, e, new StubMailTransport());
  for (const [id, spec] of [['refresh', refresh], ['report', { ...report, recipients: ['admin'] }]]) {
    await store.put(context, id, spec, 0, async () => {}); await store.enqueue(context, id, async () => {});
  }
  await runner.tick();
  assert.equal(executions, 0);
  const rows = await f.db.transaction(c => c.query('SELECT state,error_code FROM h7_occurrences'));
  assert.equal(rows.length, 2); assert.ok(rows.every(r => r.state === 'failed' && r.error_code === 'USAGE_LIMIT_EXCEEDED'));
  const sources = new HostedSources(f.metadata, f.env.OPENSIGHT_AUTH_ENCRYPTION_KEY, endpoints);
  await sources.create(context, 'source', registration());
  const fresh = await f.login(), budgets = new TenantBudgets(budgetConfig, c => f.metadata.assertContext(c));
  t.after(() => budgets.close());
  const data = new HostedData(sources, async () => { executions++; throw Error('must not open'); }, budgets);
  await assert.rejects(data.refresh(fresh, 'source'), { code: 'USAGE_LIMIT_EXCEEDED' });
  assert.equal(executions, 0);
  const events = await f.db.transaction(c => c.query("SELECT * FROM h8_usage_events WHERE metric = 'computeAttempts'"));
  assert.equal(events.length, 3); assert.ok(events.every(e => e.outcome === 'denied' && e.unit === 'attempt'));
});

test('H8 absent/malformed entitlements fail closed, with no foreign context or HTTP bypass', async t => {
  for (const raw of [undefined, '{}', '{"defaults":null}', JSON.stringify({ defaults: { ...limits, apiCalls: -1 }, tenants: {} })]) assert.throws(() => entitlementConfig(raw), { code: 'ENTITLEMENT_UNRESOLVED' });
  const f = await setup(t), context = await f.login();
  await assert.rejects(new HostedUsage(f.db, { defaults: null, tenants: {} }).consume(f.metadata, context, 'apiCalls'), { code: 'ENTITLEMENT_UNRESOLVED' });
  Object.assign(f.env, usageEnvironment, { OPENSIGHT_ENTITLEMENTS: JSON.stringify({ defaults: { ...limits, apiCalls: 1 }, tenants: {} }) });
  const { request, operator, server } = await serveH8(t, f);
  assert.equal((await request('/api/session', { headers: { authorization: 'one' } })).status, 200);
  assert.equal((await request('/api/session', { headers: { authorization: 'one' } })).body.errorCode, 'USAGE_LIMIT_EXCEEDED');
  assert.equal((await request('/api/session', { headers: { authorization: 'two' } })).status, 200);
  assert.equal((await request('/api/namespaces/two/session', { headers: { authorization: 'one' } })).body.errorCode, 'RESOURCE_NOT_FOUND');
  assert.equal((await request('/metrics', { headers: { authorization: 'one' } })).body.errorCode, 'OPERATOR_REQUIRED');
  const metrics = await request('/metrics', { headers: operator });
  assert.match(metrics.body, /opensight_usage_admitted.*tenant-one.* 1/); assert.match(metrics.body, /opensight_usage_denied.*tenant-one.* 1/);
  await drainHostedServer(server);
});

test('213 HTTP: entitlements enforce tenant quotas with signup unset or off, while signup stays closed', async t => {
  for (const enabled of [undefined, 'false']) await t.test(enabled ?? 'unset', async t => {
    const f = await h8Fixture(t);
    if (enabled !== undefined) f.env.OPENSIGHT_SIGNUP_ENABLED = enabled;
    f.env.OPENSIGHT_ENTITLEMENTS = JSON.stringify({ defaults: { ...limits, apiCalls: 1 }, tenants: {} });
    const { request } = await serveH8(t, f);
    const headers = { authorization: 'one' };
    assert.equal((await request('/api/session', { headers })).status, 200);
    for (let n = 0; n < 2; n++) {
      const denied = await request('/api/session', { headers });
      assert.equal(denied.status, 429); assert.equal(denied.body.errorCode, 'USAGE_LIMIT_EXCEEDED');
    }
    assert.equal((await request('/api/session', { headers: { authorization: 'two' } })).status, 200);
    for (const path of ['/api/signup', '/api/signup/slug?slug=hello', '/api/signup/verify', '/api/signup/resend', '/api/signup/checkout']) {
      const slug = path.includes('/slug');
      const disabled = await request(path, { method: slug ? 'GET' : 'POST', headers: { origin: 'https://getopensight.org' }, body: slug ? undefined : {} });
      assert.equal(disabled.status, 404); assert.equal(disabled.body.errorCode, 'RESOURCE_NOT_FOUND');
    }
  });
});

test('213 HTTP: present but empty or malformed entitlements fail startup with signup off', async t => {
  for (const raw of ['', '{}']) {
    const f = await h8Fixture(t); f.env.OPENSIGHT_ENTITLEMENTS = raw;
    await assert.rejects(serveH8(t, f), { code: 'ENTITLEMENT_UNRESOLVED', status: 503 });
  }
});

test('213 HTTP: no entitlements, billing or signup leaves existing tenants unmetered', async t => {
  const f = await h8Fixture(t), { request } = await serveH8(t, f);
  for (let n = 0; n < 5; n++) for (const authorization of ['one', 'two']) {
    assert.equal((await request('/api/session', { headers: { authorization } })).status, 200);
  }
});


test('H8 admitted scheduled refresh is charged once, manual refresh is charged, corrupt accounting fails closed', async t => {
  const f = await setup(t), sources = new HostedSources(f.metadata, f.env.OPENSIGHT_AUTH_ENCRYPTION_KEY, endpoints);
  const c = await f.login(), source = await sources.upload(c, upload());
  const budgets = new TenantBudgets(budgetConfig, context => f.metadata.assertContext(context)); t.after(() => budgets.close());
  const data = new HostedData(sources, undefined, budgets);
  const { EmbedContent } = await import('../dist/embed-content.js');
  const { JobRenderer } = await import('../dist/job-renderer.js');
  const renderer = new JobRenderer(data, new EmbedContent(data));
  const store = new JobStore(f.db, f.metadata, () => new Date(f.usage.clock())), runner = new JobRunner(store, renderer, new StubMailTransport());
  const spec = { ...refresh, target: { kind: 'source', id: source.id } };
  await store.put(c, 'refresh-once', spec, 0, (context, job) => renderer.authorize(context, job));
  await store.enqueue(c, 'refresh-once'); await runner.tick();
  assert.equal((await store.history(c, 'refresh-once'))[0].state, 'succeeded');
  assert.equal((await f.db.transaction(c => c.query('SELECT admitted FROM h8_usage')))[0].admitted, 1);
  await data.refresh(await f.login(), source.id);
  await assert.rejects(data.refresh(await f.login(), source.id), { code: 'USAGE_LIMIT_EXCEEDED' });
  await f.db.transaction(c => c.query('UPDATE h8_usage SET admitted = -1'));
  await assert.rejects(f.usage.consume(f.metadata, await f.login(), 'computeAttempts'), { code: 'ENTITLEMENT_UNRESOLVED' });
  await f.db.transaction(c => c.query('DROP TABLE h8_usage'));
  await assert.rejects(f.usage.consume(f.metadata, await f.login(), 'apiCalls'), { code: 'ENTITLEMENT_UNRESOLVED' });
});

test('H8 verified embed requests share the tenant API limit; frame credentials cannot bypass it', async t => {
  const { sessionFixture } = await import('./embed-session-helpers.mjs');
  const { seedEmbedContent } = await import('./embed-content-helpers.mjs');
  const { serverEnvironment } = await import('./embed-http-helpers.mjs');
  const f = await sessionFixture(t); await seedEmbedContent(f); await initializeUsage(f.db);
  const issued = await f.issue(), redeemed = await f.redeem(issued);
  const h = { ...f, env: serverEnvironment(f, { ...usageEnvironment, OPENSIGHT_ENTITLEMENTS: JSON.stringify({ defaults: { ...limits, apiCalls: 0 }, tenants: {} }) }) };
  const { server, request } = await serveH8(t, h, { security: { authenticate: f.auth.authenticate } });
  assert.equal((await request(`/api/embed/sessions/${issued.sessionId}/status`, { headers: { authorization: `Embed ${redeemed.credential}` } })).body.errorCode, 'USAGE_LIMIT_EXCEEDED');
  assert.equal((await request(`/api/embed/sessions/${issued.sessionId}/content`, { headers: { authorization: `Embed ${redeemed.credential}` } })).body.errorCode, 'USAGE_LIMIT_EXCEEDED');
  const events = await f.db.transaction(c => c.query('SELECT tenant_id, metric, outcome FROM h8_usage_events'));
  assert.equal(events.length, 2); assert.ok(events.every(e => e.tenant_id === f.tenant.tenantId && e.metric === 'apiCalls' && e.outcome === 'denied'));
  await drainHostedServer(server);
});

test('#465 compute receipts serialize duplicates, isolate tenants and recheck authority and entitlement', async t => {
  const f = await setup(t, { computeAttempts: 1 }), one = await f.login(), two = await f.login('two');
  const restarted = new HostedUsage(f.db, f.config, f.usage.clock);
  const spend = (usage, context, id) => usage.consume(f.metadata, context, 'computeAttempts', id);
  await Promise.all([spend(f.usage, one, 'same'), spend(restarted, one, 'same'), spend(f.usage, two, 'same')]);
  await initializeUsage(f.db);
  await spend(restarted, one, 'same');
  for (const usage of [f.usage, restarted]) {
    await assert.rejects(spend(usage, one, 'over'), { code: 'USAGE_LIMIT_EXCEEDED', status: 429 });
  }
  await assert.rejects(spend(new HostedUsage(f.db, { defaults: null, tenants: {} }), one, 'same'), { code: 'ENTITLEMENT_UNRESOLVED', status: 503 });
  await f.db.transaction(c => c.query("UPDATE h1_tenants SET state = 'suspended' WHERE tenant_id = 'tenant-one'"));
  await assert.rejects(spend(f.usage, one, 'same'), { code: 'TENANT_UNAVAILABLE' });
  for (const table of ['h8_compute_receipts', 'h8_usage_events']) {
    const rows = await f.db.transaction(c => c.query(`SELECT tenant_id, outcome FROM ${table} ORDER BY tenant_id, outcome`));
    assert.deepEqual(rows.map(r => [r.tenant_id, r.outcome]), [['tenant-one', 'admitted'], ['tenant-one', 'denied'], ['tenant-two', 'admitted']]);
  }
});

test('#465 a failed receipt write rolls back both the ledger and usage event', async t => {
  const f = await setup(t), context = await f.login();
  await f.db.transaction(c => c.query("CREATE TRIGGER fail_compute BEFORE INSERT ON h8_compute_receipts BEGIN SELECT RAISE(ABORT, 'unavailable'); END"));
  await assert.rejects(f.usage.consume(f.metadata, context, 'computeAttempts', 'rollback'), { code: 'ENTITLEMENT_UNRESOLVED' });
  for (const table of ['h8_compute_receipts', 'h8_usage', 'h8_usage_events']) {
    assert.deepEqual(await f.db.transaction(c => c.query(`SELECT * FROM ${table}`)), []);
  }
});

test('#465 HostedUsage admits the last ordinary query once before midnight, holds the monthly limit and resets at UTC month end', async t => {
  const f = await setup(t), sources = new HostedSources(f.metadata, f.env.OPENSIGHT_AUTH_ENCRYPTION_KEY, endpoints);
  const source = await sources.upload(await f.login(), upload()), context = await f.login();
  const budgets = new TenantBudgets(budgetConfig, c => f.metadata.assertContext(c)); t.after(() => budgets.close());
  const data = new HostedData(sources, undefined, budgets);
  const query = { dimensions: [], measures: [{ fieldId: 'total', columnName: 'amount', aggregation: 'SUM' }], filters: [] };
  const ordinary = async id => {
    const request = await f.login();
    data.begin(request, undefined, undefined, undefined, id);
    const result = await data.execute(request, source.id, 'query', { query });
    assert.deepEqual(result.rows, [{ total: 60 }]);
  };
  const overview = () => f.usage.operatorOverview(context.tenantId, new Date(f.usage.clock()).toISOString().slice(0, 7));
  f.setTime('2026-10-01T00:00:00Z');
  await data.refresh(context, source.id);
  f.setTime('2026-10-15T23:59:59.999Z');
  await ordinary('last'); await ordinary('last');
  assert.equal((await overview()).queries, 2);
  f.setTime('2026-10-16T00:00:00Z');
  await ordinary('last');
  const denied = { code: 'USAGE_LIMIT_EXCEEDED', status: 429 };
  await assert.rejects(ordinary('next'), denied);
  await assert.rejects(ordinary('next'), denied);
  assert.equal((await overview()).queries, 2);
  f.setTime('2026-10-31T23:59:59.999Z');
  await assert.rejects(data.refresh(context, source.id), denied);
  f.setTime('2026-11-01T00:00:00Z');
  assert.equal((await overview()).queries, 0);
  await assert.rejects(ordinary('next'), denied);
  await ordinary('new-month');
  assert.equal((await overview()).queries, 1);
  const attempts = await f.db.transaction(c => c.query("SELECT period, admitted, denied FROM h8_usage WHERE metric = 'computeAttempts' ORDER BY period"));
  assert.deepEqual(attempts.map(r => [r.period, r.admitted, r.denied]), [
    ['2026-10-01', 1, 0], ['2026-10-15', 1, 0], ['2026-10-16', 0, 1], ['2026-10-31', 0, 1], ['2026-11-01', 1, 0],
  ]);
  assert.equal((await f.db.transaction(c => c.query("SELECT * FROM h8_usage_events WHERE metric = 'computeAttempts'"))).length, 5);
});

test('#465 independent previews and outputs each spend once and exhaustion stops source I/O', async t => {
  const f = await setup(t), sources = new HostedSources(f.metadata, f.env.OPENSIGHT_AUTH_ENCRYPTION_KEY, endpoints);
  const source = await sources.upload(await f.login(), upload()), context = await f.login();
  const budgets = new TenantBudgets(budgetConfig, c => f.metadata.assertContext(c)); t.after(() => budgets.close());
  const data = new HostedData(sources, undefined, budgets), payload = t.mock.method(sources, 'payload');
  for (const path of ['preview', 'output']) await data.execute(context, source.id, path, {});
  await assert.rejects(data.execute(context, source.id, 'preview', {}), { code: 'USAGE_LIMIT_EXCEEDED', status: 429 });
  assert.equal(payload.mock.callCount(), 2);
  assert.equal((await f.usage.operatorOverview(context.tenantId, '2026-10')).queries, 2);
});

test('#571 resourceBytes aggregates opaque bodies in SQL and matches the legacy scan exactly', async t => {
  const f = await setup(t), context = await f.login();
  const benchBody = JSON.stringify({ note: 'é'.repeat(5000), outcomes: ['✓'.repeat(1000)] });
  const preparedBody = JSON.stringify({ materialization: { bytes: 1000, generation: 'gen-current' }, storedReservationBytes: 50 });
  // Baselines first: the deltas below are observed totals, not just algebra.
  const [baseLegacy, baseDialect] = await f.db.transaction(async c => [await resourceBytes(c, context), await resourceBytes(c, context, 'sqlite')]);
  assert.equal(baseDialect, baseLegacy);
  await f.db.transaction(async c => {
    for (let i = 0; i < 25; i++) await c.query('INSERT INTO h1_resources VALUES (?,?,?,?,?,?,1)', [context.tenantId, context.namespaceId, 'benchmark-run', 'admin', `run-${i}`, benchBody]);
    await c.query('INSERT INTO h1_resources VALUES (?,?,?,?,?,?,1)', [context.tenantId, context.namespaceId, 'prepared-dataset', 'admin', 'ds1', preparedBody]);
    await c.query('INSERT INTO h1_retained_generations VALUES (?,?,?,?,?,?)', [context.tenantId, context.namespaceId, 'admin', 'ds1', 'gen-current', 700]);
    await c.query('INSERT INTO h1_retained_generations VALUES (?,?,?,?,?,?)', [context.tenantId, context.namespaceId, 'admin', 'ds1', 'gen-stale', 300]);
  });
  // The current generation (700) is excluded; the stale one (300) counts.
  const expectedDelta = 25 * Buffer.byteLength(benchBody, 'utf8') + Buffer.byteLength(preparedBody, 'utf8') + 1000 + 50 + 300;
  const [legacy, dialect, viaUsage] = await f.db.transaction(async c => [await resourceBytes(c, context), await resourceBytes(c, context, 'sqlite'), await f.usage.storageBytes(c, context)]);
  assert.equal(legacy - baseLegacy, expectedDelta);
  assert.equal(dialect - baseDialect, expectedDelta);
  assert.equal(dialect, legacy);
  assert.equal(viaUsage, legacy);
  assert.ok(expectedDelta > 25 * benchBody.length, 'multi-byte UTF-8 bodies must count bytes, not characters');
  // Recording connection: the dialect path is a single statement (one snapshot,
  // as the legacy path guarantees), and the rows it returns carry a body only
  // for prepared-dataset rows — opaque bodies never leave the database.
  const seen = [], returned = [];
  await f.db.transaction(async c => {
    const recording = { query: async (sql, values) => { seen.push(sql); const rows = await c.query(sql, values); returned.push(...rows); return rows; } };
    assert.equal(await resourceBytes(recording, context, 'sqlite'), legacy);
  });
  assert.equal(seen.length, 1);
  assert.ok(seen[0].includes('length(CAST(body AS BLOB))') && seen[0].includes("kind <> 'prepared-dataset'"));
  assert.ok(returned.every(row => row.body === null || row.kind === 'prepared-dataset'), 'no opaque body may be returned');
  assert.equal(returned.filter(row => row.body !== null).length, 1);
  // HostedUsage.storageBytes must forward the dialect: run it over a recording
  // connection and require the SQL aggregate, not the legacy body scan.
  const viaSeen = [];
  await f.db.transaction(async c => {
    const recording = { query: async (sql, values) => { viaSeen.push(sql); return c.query(sql, values); } };
    assert.equal(await f.usage.storageBytes(recording, context), legacy);
  });
  assert.ok(viaSeen.some(sql => sql.includes('length(CAST(body AS BLOB))')), 'storageBytes must forward the tenant dialect');
  // Postgres SQL selection and string-valued BIGINT results, via a stub
  // connection (the live-Postgres suite covers the real driver separately).
  const stubRows = [
    { owner_id: null, resource_id: null, kind: 'opaque-bytes', body: null, generation: null, bytes: '123' },
    { owner_id: 'admin', resource_id: 'ds1', kind: 'prepared-dataset', body: preparedBody, generation: null, bytes: null },
    { owner_id: 'admin', resource_id: 'ds1', kind: 'retained-generation', body: null, generation: 'gen-current', bytes: 700 },
    { owner_id: 'admin', resource_id: 'ds1', kind: 'retained-generation', body: null, generation: 'gen-stale', bytes: '300' },
  ];
  const stubSeen = [];
  const stub = { query: async sql => { stubSeen.push(sql); return stubRows; } };
  assert.equal(await resourceBytes(stub, context, 'postgres'), 123 + Buffer.byteLength(preparedBody, 'utf8') + 1000 + 50 + 300);
  assert.equal(stubSeen.length, 1);
  assert.ok(stubSeen[0].includes('octet_length(body)'));
});
