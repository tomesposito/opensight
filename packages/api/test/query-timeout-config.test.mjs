import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { UploadStaging } from '@opensight/query-engine';
import { join } from 'node:path';
import { readOperatorAudit } from '../dist/operator-audit.js';
import { TenantQueryTimeouts } from '../dist/query-timeout-config.js';
import { SecurityService } from '../dist/security.js';
import { startApi } from './automation-helpers.mjs';
import { budgetConfig } from './budget-helpers.mjs';
import { organizationApi, registry } from './organization-helpers.mjs';

const admin = { namespaceId: 'default', userId: 'admin' };
const securityFor = storePath => SecurityService.load({ storePath, initialState: registry(), authenticate: () => admin }, [], '');
function setEnv(t, key, value) {
  const previous = process.env[key];
  const set = ms => {
    if (ms === undefined) delete process.env[key];
    else process.env[key] = ms;
  };
  t.after(() => set(previous));
  set(value);
}
const setMaximum = (t, value) => setEnv(t, 'OPENSIGHT_QUERY_TIMEOUT_MAX_MS', value);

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

const path = '/api/query-timeout/config';
const update = (api, queryTimeoutMs, revision, user) => api(path, 'PUT', { queryTimeoutMs }, user, { 'If-Match': '"' + revision + '"' });
const initial = { configuredMs: null, defaultMs: 30000, deploymentMaximumMs: 120000, effectiveMs: 30000, revision: 0 };

test('#506 GET and PUT show the configured timeout and the correct tenant budget before and after reset', async t => {
  setEnv(t, 'OPENSIGHT_NODE_LIMITS', JSON.stringify(budgetConfig.node));
  setEnv(t, 'OPENSIGHT_TENANT_LIMIT_DEFAULTS', JSON.stringify(budgetConfig.defaults));
  setEnv(t, 'OPENSIGHT_TENANT_LIMIT_OVERRIDES', JSON.stringify({ tenant: { ...budgetConfig.defaults, executionMs: 7500 } }));
  const { api } = await organizationApi(t);
  const current = await api(path);
  const base = { ...initial, defaultMs: 10000, effectiveMs: 10000 };
  assert.deepEqual(current.body, base);
  assert.equal(current.headers.get('etag'), '"0"');
  const saved = await update(api, 45000, 0);
  assert.equal(saved.status, 200);
  assert.equal(saved.headers.get('etag'), '"1"');
  assert.deepEqual(saved.body, { ...base, configuredMs: 45000, effectiveMs: 45000, revision: 1 });
  assert.deepEqual((await api(path)).body, saved.body);
  assert.deepEqual((await api(path, 'GET', undefined, 'tenant-admin')).body, { ...initial, defaultMs: 7500, effectiveMs: 7500 });
  assert.equal((await update(api, 120000, 0, 'tenant-admin')).body.effectiveMs, 120000);
  const cleared = await update(api, null, 1);
  assert.equal(cleared.headers.get('etag'), '"2"');
  assert.deepEqual(cleared.body, { ...base, revision: 2 });
  assert.deepEqual((await api(path)).body, cleared.body);
  assert.equal((await api(path, 'GET', undefined, 'tenant-admin')).body.configuredMs, 120000);
});

test('#506 rejects malformed values, selectors, and unquoted or stale revisions without changing the setting', async t => {
  const { api } = await organizationApi(t);
  const valid = { queryTimeoutMs: 1000 };
  for (const raw of [null, true, [], {}, { ...valid, tenantId: 'tenant' }, ...[999, 1000.5, '5000', true, [], {}, Number.MAX_SAFE_INTEGER + 1].map(queryTimeoutMs => ({ queryTimeoutMs }))]) {
    const result = await api(path, 'PUT', raw, undefined, { 'If-Match': '"0"' });
    assert.equal(result.status, 422);
    assert.equal(result.body.errorCode, 'QUERY_TIMEOUT_INVALID');
  }
  const tooLong = await update(api, 120001, 0);
  assert.equal(tooLong.status, 422);
  assert.equal(tooLong.body.errorCode, 'QUERY_TIMEOUT_EXCEEDS_MAXIMUM');
  assert.equal((await api(path + '?tenant=tenant')).status, 400);
  const missing = await api(path, 'PUT', valid);
  assert.equal(missing.status, 428);
  assert.equal(missing.body.errorCode, 'QUERY_TIMEOUT_REVISION_REQUIRED');
  for (const tag of ['*', '0', 'W/"0"', '"01"', '"9007199254740992"']) {
    assert.equal((await api(path, 'PUT', valid, undefined, { 'If-Match': tag })).status, 400);
  }
  assert.equal((await update(api, 1000, 1)).status, 412);
  assert.deepEqual((await api(path)).body, initial);
  const writes = await Promise.all([update(api, 1000, 0), update(api, 1001, 0)]);
  assert.deepEqual(writes.map(r => r.status).sort(), [200, 412]);
  assert.equal(writes.find(r => r.status === 412).body.errorCode, 'QUERY_TIMEOUT_CONFIG_REVISION_CONFLICT');
  assert.deepEqual((await api(path)).body, writes.find(r => r.status === 200).body);
});

test('#506 only administrators can manage their own namespace and a replacement starts unset', async t => {
  const { api } = await organizationApi(t);
  await update(api, 45000, 0, 'tenant-admin');
  for (const method of ['GET', 'PUT']) {
    const body = method === 'PUT' ? { queryTimeoutMs: 1000 } : undefined;
    const denied = await api(path, method, body, 'default-alice');
    assert.equal(denied.status, 403);
    assert.equal(denied.body.errorCode, 'SECURITY_ADMIN_REQUIRED');
    assert.equal((await api(path, method, body, '')).status, 401);
    assert.equal((await api('/api/namespaces/tenant/query-timeout/config', method, body, 'default-admin', { 'If-Match': '"1"' })).status, 404);
  }
  assert.deepEqual((await api(path)).body, initial);
  assert.equal((await api(path, 'GET', undefined, 'tenant-admin')).body.configuredMs, 45000);
  for (const resource of ['groups/team', 'users/alice', 'users/bob', 'namespaces/tenant']) {
    assert.equal((await api('/api/' + resource, 'DELETE', undefined, 'tenant-admin')).status, 200);
  }
  assert.equal((await api('/api/namespaces/tenant', 'PUT', { name: 'Replacement' })).status, 200);
  assert.deepEqual((await api(path, 'GET', undefined, 'tenant-admin')).body, initial);
});

test('#506 a lower deployment maximum remains visible alongside the original stored and default values', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opensight-timeout-api-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const security = { storePath: join(dir, 'security.json') };
  const { api } = await organizationApi(t, { security });
  await update(api, 45000, 0);
  setMaximum(t, '15500');
  const reopened = await organizationApi(t, { security });
  const bounded = { ...initial, effectiveMs: 15500, deploymentMaximumMs: 15500 };
  assert.deepEqual((await reopened.api(path)).body, { ...bounded, configuredMs: 45000, revision: 1 });
  assert.deepEqual((await update(reopened.api, null, 1)).body, { ...bounded, revision: 2 });
  assert.equal((await update(reopened.api, 15501, 2)).body.errorCode, 'QUERY_TIMEOUT_EXCEEDS_MAXIMUM');
});

test('#506 the API fails closed without an authenticated self-hosted store', async t => {
  const { request } = await startApi(t);
  setEnv(t, 'OPENSIGHT_MODE', 'hosted');
  const { api } = await organizationApi(t);
  for (const method of ['GET', 'PUT']) {
    const local = await request(path, method);
    assert.equal(local.status, 409);
    assert.equal((await local.json()).errorCode, 'QUERY_TIMEOUT_UNAVAILABLE');
    const hosted = await api(path, method);
    assert.equal(hosted.status, 409);
    assert.equal(hosted.body.errorCode, 'QUERY_TIMEOUT_UNAVAILABLE');
  }
});

test('#506 a saved timeout applies to an author query immediately, with no late result after expiry', async t => {
  const { api } = await organizationApi(t);
  const author = (route, method, body) => api(route, method, body, 'default-alice');
  const uploaded = await author('/api/uploads', 'POST', { config: { format: 'csv' }, base64: Buffer.from('amount\n2\n3\n').toString('base64') });
  assert.equal(uploaded.status, 201);
  const dataset = '/api/datasets/amounts';
  assert.equal((await author(dataset + '/prep', 'PUT', { name: 'Amounts', pipeline: { version: 1, input: uploaded.body.id, steps: [] } })).status, 201);
  const query = () => author(dataset + '/query', 'POST', { dimensions: [], measures: [{ fieldId: 'total', columnName: 'amount', aggregation: 'SUM' }], filters: [] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const stream = UploadStaging.prototype.streamPrep;
  t.mock.method(UploadStaging.prototype, 'streamPrep', async function (...args) {
    await stream.apply(this, args);
    now += 1500;
  });
  assert.deepEqual((await query()).body.rows, [{ total: 5 }]);
  assert.equal((await update(api, 1000, 0)).status, 200);
  const cancelled = await query();
  assert.equal(cancelled.status, 409);
  assert.equal(cancelled.body.errorCode, 'EXECUTION_CANCELLED');
  assert.equal(cancelled.body.rows, undefined);
  assert.equal((await update(api, null, 1)).status, 200);
  assert.deepEqual((await query()).body.rows, [{ total: 5 }]);
});

test('#506 a sales query can run past its budget default only with a longer saved timeout', async t => {
  const { api } = await organizationApi(t);
  const query = () => api('/api/datasets/sales/query', 'POST', {
    dimensions: [], measures: [{ fieldId: 'total', columnName: 'revenue', aggregation: 'SUM' }], filters: [],
  }, 'default-alice');
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const { DuckDBConnection } = await import('@duckdb/node-api');
  const read = DuckDBConnection.prototype.runAndReadAll;
  t.mock.method(DuckDBConnection.prototype, 'runAndReadAll', async function (...args) {
    const result = await read.apply(this, args);
    if (args[0].includes('read_csv')) now += 35000;
    return result;
  });
  assert.equal((await query()).body.errorCode, 'EXECUTION_CANCELLED');
  assert.equal((await update(api, 45000, 0)).body.effectiveMs, 45000);
  assert.equal((await query()).status, 200);
});
