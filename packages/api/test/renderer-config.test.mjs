import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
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
