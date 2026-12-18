import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RENDERER_LICENSE_NOTICE } from '@opensight/embedding-sdk/renderer';
import { organizationApi } from './organization-helpers.mjs';

const path = '/api/renderer/config';
const external = { renderer: 'external', acknowledgedNotice: RENDERER_LICENSE_NOTICE };
const builtin = { renderer: 'echarts' };
const initial = { revision: 0, config: { renderer: 'echarts', attestation: null } };
const update = (api, config, revision, user) => api(path, 'PUT', config, user, { 'If-Match': '"' + revision + '"' });

test('renderer config strictly validates the replacement, acknowledgement and revision header', async t => {
  const { api } = await organizationApi(t);
  const current = await api(path);
  assert.deepEqual(current.body, initial);
  assert.equal(current.headers.get('etag'), '"0"');
  for (const [input, code] of [
    [{}, 'RENDERER_CONFIG_INVALID'], [{ renderer: 'other' }, 'RENDERER_CONFIG_INVALID'],
    [{ ...builtin, tenantId: 'tenant' }, 'RENDERER_CONFIG_INVALID'],
    [{ ...external, attestedBy: 'someone' }, 'RENDERER_CONFIG_INVALID'],
    [{ ...external, attestedAt: new Date().toISOString() }, 'RENDERER_CONFIG_INVALID'],
    [{ ...builtin, acknowledgedNotice: RENDERER_LICENSE_NOTICE }, 'RENDERER_CONFIG_INVALID'],
    [{ renderer: 'native', acknowledgedNotice: RENDERER_LICENSE_NOTICE }, 'RENDERER_CONFIG_INVALID'],
    ...[undefined, true, false, '', 'old notice'].map(acknowledgedNotice => [{ renderer: 'external', acknowledgedNotice }, 'RENDERER_ATTESTATION_REQUIRED']),
  ]) {
    const result = await update(api, input, 0);
    assert.equal(result.status, 422);
    assert.equal(result.body.errorCode, code);
  }
  assert.equal((await api(path, 'PUT', builtin)).body.errorCode, 'RENDERER_REVISION_REQUIRED');
  for (const tag of ['*', '0', 'W/"0"', '"01"', '"9007199254740992"']) {
    assert.equal((await api(path, 'PUT', builtin, undefined, { 'If-Match': tag })).status, 400);
  }
  assert.deepEqual((await api(path)).body, initial);
});

test('native replaces an external preference without attestation and reaches viewer sessions', async t => {
  const { api } = await organizationApi(t);
  assert.equal((await update(api, external, 0)).status, 200);
  const saved = await update(api, { renderer: 'native' }, 1);
  assert.equal(saved.status, 200);
  assert.equal(saved.headers.get('etag'), '"2"');
  assert.deepEqual(saved.body, { revision: 2, config: { renderer: 'native', attestation: null } });
  const conflict = await update(api, builtin, 1);
  assert.equal(conflict.status, 412);
  assert.equal(conflict.body.errorCode, 'RENDERER_CONFIG_REVISION_CONFLICT');
  assert.deepEqual((await api(path)).body, saved.body);
  assert.equal((await api('/api/session', 'GET', undefined, 'default-alice')).body.renderer, 'native');
  assert.equal((await api('/api/session', 'GET', undefined, 'tenant-alice')).body.renderer, 'echarts');
  const { items } = (await api('/api/v1/workspace/action-history')).body;
  assert.equal(items.length, 2);
  assert.deepEqual(items.find(i => i.action === 'renderer.config.changed').detail, { renderer: 'native', revision: 2 });
});

test('only a registered namespace administrator can read or replace its renderer setting', async t => {
  const { api } = await organizationApi(t);
  for (const verb of ['GET', 'PUT']) {
    const input = verb === 'GET' ? undefined : external;
    const blocked = await api(path, verb, input, 'default-alice');
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.errorCode, 'SECURITY_ADMIN_REQUIRED');
    assert.equal((await api(path, verb, input, '')).status, 401);
    assert.equal((await api('/api/namespaces/tenant/renderer/config', verb, input)).status, 404);
  }
  const writes = await Promise.all([update(api, external, 0), update(api, external, 0)]);
  assert.deepEqual(writes.map(r => r.status).sort(), [200, 412]);
  assert.equal(writes.find(r => r.status === 412).body.errorCode, 'RENDERER_CONFIG_REVISION_CONFLICT');
  assert.deepEqual((await api(path, 'GET', undefined, 'tenant-admin')).body, initial);
});

test('choice and server-attributed acknowledgement survive reopening the security registry', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opensight-renderer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const security = { storePath: join(dir, 'security.json') };
  const { api } = await organizationApi(t, { security });
  const saved = await update(api, external, 0);
  assert.equal(saved.headers.get('etag'), '"1"');
  const { attestedAt } = saved.body.config.attestation;
  assert.equal(new Date(attestedAt).toISOString(), attestedAt);
  assert.deepEqual(saved.body.config.attestation, { attestedBy: 'admin', attestedAt, notice: RENDERER_LICENSE_NOTICE });
  const reopened = await organizationApi(t, { security });
  assert.deepEqual((await reopened.api(path)).body, saved.body);
  assert.deepEqual((await update(reopened.api, builtin, 1)).body, { ...initial, revision: 2 });
});

test('workspace action history retains the exact notice, actor and timestamp after clearing the live setting', async t => {
  const { api } = await organizationApi(t);
  const history = '/api/v1/workspace/action-history';
  const { body: saved } = await update(api, external, 0);
  await update(api, builtin, 0); // stale revision
  await update(api, { renderer: 'external' }, 1); // missing acknowledgement
  await update(api, builtin, 1);
  const { items } = (await api(history, 'GET', undefined, 'default-alice')).body;
  assert.equal(items.length, 2);
  const attested = items.find(i => i.action === 'renderer.license.attested');
  assert.equal(attested.actor, saved.config.attestation.attestedBy);
  assert.equal(attested.createdAt, saved.config.attestation.attestedAt);
  assert.deepEqual(attested.detail, { revision: 1, renderer: 'external', notice: RENDERER_LICENSE_NOTICE });
  assert.deepEqual((await api(history, 'GET', undefined, 'tenant-admin')).body.items, []);
});

test('app sessions expose only the authenticated tenant renderer choice to its viewers', async t => {
  const { api } = await organizationApi(t);
  await update(api, external, 0);
  const viewer = (await api('/api/session', 'GET', undefined, 'default-alice')).body;
  assert.equal(viewer.renderer, 'external');
  assert.doesNotMatch(JSON.stringify(viewer), /attestedBy|attestedAt|acknowledgedNotice|OEM license/);
  assert.equal((await api('/api/session', 'GET', undefined, 'tenant-alice')).body.renderer, 'echarts');
});

test('a failed audit append rolls back the renderer update and the same revision can be retried', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opensight-renderer-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storePath = join(dir, 'security.json');
  const { api } = await organizationApi(t, { security: { storePath } });
  const db = new DatabaseSync(storePath + '.renderer.sqlite');
  t.after(() => db.close());
  db.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON h8_audit BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END");
  assert.equal((await update(api, external, 0)).status, 500);
  assert.deepEqual((await api(path)).body, initial);
  assert.deepEqual((await api('/api/v1/workspace/action-history')).body.items, []);
  db.exec('DROP TRIGGER fail_audit');
  assert.equal((await update(api, external, 0)).status, 200);
});

test('a stored attestation the admin reader rejects no longer selects the external renderer for viewers', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opensight-renderer-stale-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storePath = join(dir, 'security.json');
  const { api } = await organizationApi(t, { security: { storePath } });
  assert.equal((await update(api, external, 0)).status, 200);
  assert.equal((await api('/api/session', 'GET', undefined, 'default-alice')).body.renderer, 'external');
  const db = new DatabaseSync(storePath + '.renderer.sqlite');
  t.after(() => db.close());
  // A stale record, e.g. restored after the license notice changed: the
  // attestation no longer matches the current notice and needs renewal.
  db.exec("UPDATE renderer_config SET notice = 'A superseded notice.'");
  assert.equal((await api('/api/session', 'GET', undefined, 'default-alice')).body.renderer, 'echarts');
  const rejected = await api(path);
  assert.equal(rejected.status, 500);
  assert.equal(rejected.body.errorCode, 'RENDERER_CONFIG_INVALID');
  // Same for a garbled attribution on an otherwise current notice.
  db.prepare('UPDATE renderer_config SET notice = ?, attested_at = ?').run(RENDERER_LICENSE_NOTICE, '');
  assert.equal((await api('/api/session', 'GET', undefined, 'default-alice')).body.renderer, 'echarts');
  assert.equal((await api(path)).status, 500);
  // Renewal stays possible: a replacement against the stored revision
  // re-attests under the current notice instead of hitting the strict read.
  const renewed = await update(api, external, 1);
  assert.equal(renewed.status, 200);
  assert.equal(renewed.body.revision, 2);
  assert.equal(renewed.body.config.attestation.notice, RENDERER_LICENSE_NOTICE);
  assert.equal((await api('/api/session', 'GET', undefined, 'default-alice')).body.renderer, 'external');
});

test('recreating a namespace starts with a fresh renderer preference and action history', async t => {
  const { api } = await organizationApi(t);
  assert.equal((await update(api, external, 0, 'tenant-admin')).status, 200);
  for (const resource of ['groups/team', 'users/alice', 'users/bob', 'namespaces/tenant']) {
    assert.equal((await api('/api/' + resource, 'DELETE', undefined, 'tenant-admin')).status, 200);
  }
  assert.equal((await api('/api/namespaces/tenant', 'PUT', { name: 'Replacement' })).status, 200);
  assert.deepEqual((await api(path, 'GET', undefined, 'tenant-admin')).body, initial);
  assert.deepEqual((await api('/api/v1/workspace/action-history', 'GET', undefined, 'tenant-admin')).body.items, []);
});
