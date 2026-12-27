import test from 'node:test';
import assert from 'node:assert/strict';
import { startApi } from './automation-helpers.mjs';
import { organizationApi } from './organization-helpers.mjs';
import { authFixture } from './hosted-helpers.mjs';
import { serving } from './v1-helpers.mjs';

const path = '/api/admin/help';

test('#555 admin guidance is scoped to the authenticated administrator', async t => {
  const { api } = await organizationApi(t);
  const ok = await api('/api/namespaces/default/admin/help');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.length, 1);
  assert.match(ok.body[0].steps[0], /Sign-in user ID/);
  assert.match(ok.body[0].image, /^iVBOR/);
  for (const [request, expected] of [
    [api(path, 'GET', undefined, 'default-alice'), 403],
    [api(path, 'GET', undefined, 'default-bob'), 403],
    [api(path, 'GET', undefined, ''), 401],
    [api(path, 'POST', {}), 405],
    [api(path + '?role=admin'), 400],
    [api('/api/namespaces/default/admin/help', 'GET', undefined, 'tenant-admin'), 404],
  ]) {
    const denied = await request;
    assert.equal(denied.status, expected);
    assert.equal(denied.body.image, undefined);
    assert.equal(denied.body.title, undefined);
  }
  const { request } = await startApi(t);
  assert.equal((await request(path)).status, 503);
});

test('#555 hosted guidance requires a current session and uses email invitations', async t => {
  const f = await authFixture(t), session = await f.login();
  const call = await serving(t, f);
  assert.equal((await call(path)).status, 401);
  const result = await call(path, { token: session.token });
  assert.equal(result.status, 200);
  assert.match(result.body[0].steps[0], /Email address/);
  assert.match(result.body[1].steps[1], /Dashboard access/);
  assert.match(result.body[0].image, /^iVBOR/);
});
