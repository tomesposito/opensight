import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { TenantBudgets, validateBudgets } from '../dist/budgets.js';
import { migrateBudgets, readBudgets } from '../dist/budget-store.js';
import { sourceFixture } from './source-helpers.mjs';
import { budgetConfig } from './budget-helpers.mjs';
const deferred = () => { let resolve; return { promise: new Promise(r => { resolve = r; }), resolve }; };
const turn = () => new Promise(r => setImmediate(r));
const gate = (f, config = budgetConfig) => new TenantBudgets(config, c => f.metadata.assertContext(c));

test('#504 each work scope records its own wait and starts its execution clock at admission', async t => {
  const f = await sourceFixture(t), context = await f.login(), budgets = gate(f), hold = deferred();
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  const run = () => budgets.run(context, false, async () => {}, async () => {
    const scope = budgets.current(context);
    await hold.promise;
    return { wait: scope.queueMs, started: scope.started };
  });
  const first = run(), queued = run();
  now += 37.6;
  hold.resolve();
  assert.deepEqual(await first, { wait: 0, started: 100 });
  assert.deepEqual(await queued, { wait: 38, started: now });
  assert.deepEqual(await run(), { wait: 0, started: now });
});

test('H4 queue bounds reject before callbacks; copied or absent tenant contexts cannot allocate', async t => {
  const f = await sourceFixture(t), a = await f.login(), b = await f.login('two'), g = gate(f), hold = deferred(); let io = 0;
  const run = c => g.run(c, false, async () => {}, async () => { io++; await hold.promise; });
  const first = run(a); await turn();
  const queued = Array.from({ length: 4 }, () => run(a));
  assert.throws(() => run(a), { code: 'TENANT_BUDGET_EXCEEDED' });
  for (const c of [undefined, { ...a }, { ...a, tenantId: b.tenantId }]) assert.throws(() => run(c), { code: 'TENANT_CONTEXT_REQUIRED' });
  assert.deepEqual(g.limits('constructor'), budgetConfig.defaults);
  assert.equal(io, 1); assert.deepEqual(g.node(), { running: 1, queued: 4 });
  await g.run(b, false, async () => {}, async () => { io++; });
  assert.equal(io, 2); hold.resolve(); await Promise.all([first, ...queued]);
  assert.equal(g.snapshot(a.tenantId).peakQueued, 4); assert.equal(g.snapshot(a.tenantId).peakRunning, 1);
  assert.deepEqual(g.node(), { running: 0, queued: 0 });
});
test('H4 node queue bounds, reserved refresh capacity and per-tenant round-robin', async t => {
  const f = await sourceFixture(t), a = await f.login(), b = await f.login('two');
  const config = structuredClone(budgetConfig); config.node.running = 2; config.node.queued = 2; config.defaults.queued = 2;
  const g = gate(f, config), hold = deferred(), order = [];
  const first = g.run(a, false, async () => {}, async () => { await hold.promise; });
  const a2 = g.run(a, false, async () => {}, async () => { order.push('a'); });
  const b1 = g.run(b, false, async () => {}, async () => { order.push('b'); });
  assert.throws(() => g.run(b, false, async () => {}, async () => {}), { code: 'NODE_ADMISSION_REFUSED' });
  hold.resolve(); await Promise.all([first, a2, b1]);
  const hold2 = deferred(), active = g.run(a, false, async () => {}, () => hold2.promise);
  await g.run(b, true, async () => {}, async () => { order.push('refresh'); });
  hold2.resolve(); await active; assert.ok(order.includes('refresh'));
});
test('H4 fake timers: queued expiry, queued abort, running cancellation retains slot until cleanup', async t => {
  const f = await sourceFixture(t), a = await f.login(), g = gate(f), hold = deferred();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = g.run(a, false, async () => {}, async () => { await hold.promise; return 'partial'; });
  await turn();
  const queued = g.run(a, false, async () => {}, async () => assert.fail('expired job ran'));
  const expired = assert.rejects(queued, { code: 'QUEUE_WAIT_EXCEEDED' });
  t.mock.timers.tick(30000); await expired;
  assert.equal(g.node().running, 1);
  const cancelled = assert.rejects(first, { code: 'EXECUTION_CANCELLED' }); hold.resolve(); await cancelled;
  const controller = new AbortController(), hold2 = deferred();
  const next = g.run(a, false, async () => {}, () => hold2.promise);
  const aborted = g.run(a, false, async () => {}, async () => assert.fail(), controller.signal);
  const rejected = assert.rejects(aborted, { code: 'EXECUTION_CANCELLED' }); controller.abort(); await rejected;
  hold2.resolve(); await next;
  assert.deepEqual(g.node(), { running: 0, queued: 0 });
});
test('H4 budgets reject unknown fields, invalid ceilings, unresolved tenant policy and unfrozen writes; restart is identical', async t => {
  const f = await sourceFixture(t);
  for (const change of [c => c.defaults.running = 100, c => c.node.refreshSlots = c.node.running, c => c.defaults.extra = 1, c => c.defaults.executionMs = 0]) {
    const config = structuredClone(budgetConfig); change(config); assert.throws(() => validateBudgets(config), { code: 'BUDGET_CONFIG_INVALID' });
  }
  await assert.rejects(readBudgets(f.db), { code: 'BUDGET_MIGRATION_REQUIRED' });
  await assert.rejects(migrateBudgets(f.db, budgetConfig), { code: 'BUDGET_MAINTENANCE_REQUIRED' });
  await assert.rejects(migrateBudgets(f.db, { ...budgetConfig, tenants: { missing: budgetConfig.defaults } }, 'frozen'), { code: 'BUDGET_TENANT_UNRESOLVED' });
  await f.db.transaction(c => c.query("UPDATE h1_tenants SET limit_policy = 'unresolved' WHERE tenant_id = 'tenant-one'"));
  await assert.rejects(migrateBudgets(f.db, budgetConfig, 'frozen'), { code: 'BUDGET_POLICY_REPAIR_REQUIRED' });
  await f.db.transaction(c => c.query('UPDATE h1_tenants SET limit_policy = NULL'));
  await migrateBudgets(f.db, budgetConfig, 'frozen'); const before = await readBudgets(f.db); await f.restart();
  assert.deepEqual(await readBudgets(f.db), before);
  const old = await f.login(); const g = gate(f, before); const hold = deferred();
  const result = g.run(old, false, async () => {}, () => hold.promise), reject = assert.rejects(result, { code: 'EXECUTION_CANCELLED' });
  await turn(); g.close(); hold.resolve(); await reject;
  await f.restart(); const next = gate(f, await readBudgets(f.db));
  assert.throws(() => next.run(old, false, async () => {}, async () => {}), { code: 'TENANT_CONTEXT_REQUIRED' });
  assert.deepEqual(next.node(), { running: 0, queued: 0 });
});

test('H4 migration interruption rolls back configuration and policy cutover; shutdown drains before restart', async t => {
  const f = await sourceFixture(t); await migrateBudgets(f.db, budgetConfig, 'frozen');
  const before = await readBudgets(f.db), next = structuredClone(budgetConfig); next.defaults.queued = 1;
  const interrupted = { transaction: work => f.db.transaction(c => work({ query: async (sql, values) => {
    const result = await c.query(sql, values); if (sql.startsWith('UPDATE h4_budget_config')) throw new Error('synthetic interruption'); return result;
  } })) };
  await assert.rejects(migrateBudgets(interrupted, next, 'frozen'), /synthetic interruption/);
  assert.deepEqual(await readBudgets(f.db), before);
  const a = await f.login(), g = gate(f), hold = deferred();
  const work = g.run(a, false, async () => {}, () => hold.promise); await turn();
  const failed = assert.rejects(work, { code: 'EXECUTION_CANCELLED' }); let drained = false;
  const shutdown = g.shutdown().then(() => { drained = true; }); await turn(); assert.equal(drained, false);
  hold.resolve(); await failed; await shutdown; assert.equal(drained, true);
  assert.throws(() => g.run(a, false, async () => {}, async () => {}), { code: 'NODE_ADMISSION_REFUSED' });
});

test('H4 a larger admitted memory reservation keeps its fair turn while smaller jobs drain', async t => {
  const f = await sourceFixture(t), a = await f.login(), b = await f.login('two'), config = structuredClone(budgetConfig);
  config.defaults.running = 2; config.tenants[b.tenantId] = { ...config.defaults, running: 1, workingBytes: config.node.workingBytes };
  const g = gate(f, config), h1 = deferred(), h2 = deferred(), hb = deferred(); const order = [];
  const one = g.run(a, false, async () => {}, () => h1.promise), two = g.run(a, false, async () => {}, () => h2.promise);
  const large = g.run(b, false, async () => {}, async () => { order.push('b'); await hb.promise; });
  const small = g.run(a, false, async () => {}, async () => { order.push('a'); });
  h1.resolve(); await one; await turn(); assert.deepEqual(order, []); assert.equal(g.node().running, 1);
  h2.resolve(); await two; await turn(); assert.deepEqual(order, ['b']);
  hb.resolve(); await large; await small; assert.deepEqual(order, ['b', 'a']);
});

test('#506 query cancellation uses the tenant timeout in either direction and leaves other work unchanged', async t => {
  const f = await sourceFixture(t), a = await f.login(), b = await f.login('two');
  const overrides = new Map([[a.tenantId, 1000]]);
  const budgets = new TenantBudgets(budgetConfig, c => f.metadata.assertContext(c), id => overrides.get(id));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const expiresAt = async (context, expected, refresh = false) => {
    let scope;
    const pending = budgets.run(context, refresh, async () => {}, async () => {
      scope = budgets.current(context);
      await new Promise(resolve => scope.signal.addEventListener('abort', resolve, { once: true }));
    });
    const cancelled = assert.rejects(pending, { code: 'EXECUTION_CANCELLED' });
    await turn();
    assert.deepEqual(scope.limits, { ...budgetConfig.defaults, executionMs: expected });
    t.mock.timers.tick(expected - 1);
    assert.equal(scope.signal.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(scope.signal.aborted, true);
    await cancelled;
  };
  await expiresAt(a, 1000);
  await expiresAt(b, budgetConfig.defaults.executionMs);
  overrides.set(a.tenantId, 45000);
  await expiresAt(a, 45000);
  overrides.set(a.tenantId, 2_147_483_648);
  await expiresAt(a, 2_147_483_648);
  await expiresAt(a, budgetConfig.defaults.executionMs, true);
  overrides.delete(a.tenantId);
  await expiresAt(a, budgetConfig.defaults.executionMs);
  assert.deepEqual(budgets.config, budgetConfig);
  assert.deepEqual(budgets.node(), { running: 0, queued: 0 });
});

test('#506 queued work reads the timeout at admission and synchronous checks use that same snapshot', async t => {
  const f = await sourceFixture(t), context = await f.login(), hold = deferred();
  let ms = 45000, now = 0;
  const budgets = new TenantBudgets(budgetConfig, c => f.metadata.assertContext(c), () => ms);
  t.mock.method(performance, 'now', () => now);
  const first = budgets.run(context, false, async () => {}, async () => {
    await hold.promise;
    assert.equal(budgets.current(context).limits.executionMs, 45000);
  });
  const queued = budgets.run(context, false, async () => {}, async () => {
    const scope = budgets.current(context);
    assert.equal(scope.limits.executionMs, 1000);
    now += 1000;
    scope.check();
    assert.fail('work continued after its timeout');
  });
  const cancelled = assert.rejects(queued, { code: 'EXECUTION_CANCELLED' });
  ms = 1000;
  hold.resolve();
  await Promise.all([first, cancelled]);
});
