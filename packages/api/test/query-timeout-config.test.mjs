import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readOperatorAudit } from '../dist/operator-audit.js';
import { TenantQueryTimeouts } from '../dist/query-timeout-config.js';
import { SecurityService } from '../dist/security.js';
import { registry } from './organization-helpers.mjs';

const admin = { namespaceId: 'default', userId: 'admin' };
const securityFor = storePath => SecurityService.load({ storePath, initialState: registry(), authenticate: () => admin }, [], '');
function setMaximum(t, value) {
  const previous = process.env.OPENSIGHT_QUERY_TIMEOUT_MAX_MS;
  const set = ms => {
    if (ms === undefined) delete process.env.OPENSIGHT_QUERY_TIMEOUT_MAX_MS;
    else process.env.OPENSIGHT_QUERY_TIMEOUT_MAX_MS = ms;
  };
  t.after(() => set(previous));
  set(value);
}

test('#506 deployment maximum is validated at open and defaults to two minutes', async t => {
  const security = await securityFor();
  setMaximum(t, undefined);
  const store = await TenantQueryTimeouts.open(security);
  t.after(() => store.db.close());
  for (const raw of ['', '0', '-1', '1.5', '1e4', '9007199254740992', '50ms']) {
    process.env.OPENSIGHT_QUERY_TIMEOUT_MAX_MS = raw;
    await assert.rejects(TenantQueryTimeouts.open(security), { code: 'QUERY_TIMEOUT_MAXIMUM_INVALID' });
  }
  assert.equal(store.deploymentMaximumMs, 120000);
});

test('#506 the committed timeout follows the renderer scope, survives reopen and respects a reduced maximum', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opensight-timeout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'security.json');
  setMaximum(t, '120000');
  const store = await TenantQueryTimeouts.open(await securityFor(path), path);
  const saved = await store.replace(admin, { queryTimeoutMs: 45000 }, '"0"');
  const scope = store.scope('default');
  assert.ok(scope && scope !== 'default');
  assert.equal(store.configuredMs(scope), 45000);
  assert.equal(store.effectiveMs('default', 30000), 45000);
  assert.equal(store.effectiveMs('tenant', 30000), 30000);
  const [entry] = await readOperatorAudit(store.db);
  assert.equal(entry.tenantId, scope);
  assert.equal(entry.actor, admin.userId);
  assert.deepEqual(entry.detail, { queryTimeoutMs: 45000, revision: 1 });
  await store.db.close();

  process.env.OPENSIGHT_QUERY_TIMEOUT_MAX_MS = '20000';
  const reopened = await TenantQueryTimeouts.open(await securityFor(path), path);
  t.after(() => reopened.db.close());
  assert.deepEqual(await reopened.read(admin), saved);
  assert.equal(reopened.configuredMs(scope), 45000);
  assert.equal(reopened.effectiveMs('default', 12000), 20000);
  assert.equal(reopened.effectiveMs('tenant', 30000), 20000);
  await reopened.replace(admin, { queryTimeoutMs: null }, '"1"');
  assert.equal(reopened.configuredMs(scope), undefined);
  assert.equal(reopened.effectiveMs('default', 12000), 12000);
  assert.equal((await readOperatorAudit(reopened.db)).length, 2);
});

test('#506 audit failure rolls back the setting, revision and synchronous view', async t => {
  const store = await TenantQueryTimeouts.open(await securityFor());
  t.after(() => store.db.close());
  const saved = await store.replace(admin, { queryTimeoutMs: 1000 }, '"0"');
  await store.db.transaction(c => c.query("CREATE TRIGGER fail_audit BEFORE INSERT ON h8_audit BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END"));
  await assert.rejects(store.replace(admin, { queryTimeoutMs: null }, '"1"'), /audit unavailable/);
  assert.deepEqual(await store.read(admin), saved);
  assert.equal(store.configuredMs(store.scope('default')), 1000);
  assert.equal((await readOperatorAudit(store.db)).length, 1);
});
