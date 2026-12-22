import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { create } from 'react-test-renderer';
import { RENDERER_LICENSE_NOTICE } from '@opensight/embedding-sdk/renderer';
import { AccessProvider } from '../build/test/access.js';
import { ApiError, createApiClient } from '../build/test/api-client.js';
import { RendererSettings } from '../build/test/RendererSettings.js';

const session = { id: 'member', name: 'Member', namespaceId: 'default', role: 'administrator', renderer: 'echarts' };
const initial = { revision: 0, config: { renderer: 'echarts', attestation: null } };
const attestation = { attestedBy: 'member', attestedAt: '2026-01-01T00:00:00.000Z', notice: RENDERER_LICENSE_NOTICE };
const recorded = { revision: 1, config: { renderer: 'external', attestation } };

async function mount(t, access, client) {
  const before = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let view;
  await act(async () => { view = create(createElement(AccessProvider, { access }, createElement(RendererSettings, { client }))); });
  t.after(async () => { await act(() => view.unmount()); globalThis.IS_REACT_ACT_ENVIRONMENT = before; });
  return view;
}

test('renderer control requires self-hosted admin access and stays out of embeds', async t => {
  const calls = [];
  for (const [label, access] of [
    ['author', { mode: 'hosted', session: { ...session, role: 'author' } }],
    ['reader', { mode: 'hosted', session: { ...session, role: 'reader' } }],
    ['sample preview', { mode: 'demo', session }], ['local workspace', { mode: 'local', session }],
    ['hosted administrator', { mode: 'hosted', session: { ...session, tenantId: 'hosted' } }],
    ['embed', { mode: 'hosted', session, embed: {} }],
  ]) {
    await t.test(label, async t => {
      const view = await mount(t, access, { async getRendererSettings() { calls.push(access); return initial; } });
      assert.equal(view.root.findAllByType('select').length, 0);
      if (access.session.tenantId) assert.match(JSON.stringify(view.toJSON()), /self-hosted workspaces only/);
    });
  }
  assert.deepEqual(calls, []);
});

test('renderer form does not offer the external choice to a tenant that has not saved it (#467)', async t => {
  const view = await mount(t, { mode: 'hosted', session }, {
    async getRendererSettings() { return initial; },
    async saveRendererSettings() { throw new Error('must not save'); },
  });
  assert.deepEqual(view.root.findAllByType('option').map(option => option.props.value), ['echarts', 'native']);
  assert.ok(!JSON.stringify(view.toJSON()).includes('External renderer'));
  assert.ok(!JSON.stringify(view.toJSON()).includes(RENDERER_LICENSE_NOTICE));
  assert.equal(view.root.findAllByType('input').length, 0);
  assert.equal(view.root.findByType('button').props.disabled, true);
});

test('native SVG saves as a built-in preference without a license notice', async t => {
  const writes = [];
  const view = await mount(t, { mode: 'hosted', session }, {
    async getRendererSettings() { return initial; },
    async saveRendererSettings(update, revision) {
      writes.push({ update, revision });
      return { revision: 1, config: { renderer: 'native', attestation: null } };
    },
  });
  assert.deepEqual(view.root.findByProps({ value: 'native' }).children, ['Native SVG (built in)']);
  await act(() => view.root.findByType('select').props.onChange({ target: { value: 'native' } }));
  assert.equal(view.root.findByType('button').props.disabled, false);
  assert.ok(!JSON.stringify(view.toJSON()).includes(RENDERER_LICENSE_NOTICE));
  await act(async () => view.root.findByType('form').props.onSubmit({ preventDefault() {} }));
  assert.deepEqual(writes, [{ update: { renderer: 'native' }, revision: 0 }]);
  assert.equal(view.root.findByType('select').props.value, 'native');
  assert.equal(view.root.findByType('button').props.disabled, true);
});

test('saved external preference stays as the current value, displays the saved signer, switches back and reloads on conflict', async t => {
  let server = recorded;
  const writes = [];
  const view = await mount(t, { mode: 'hosted', session }, {
    async getRendererSettings() { return server; },
    async saveRendererSettings(update, revision) {
      writes.push({ update, revision });
      if (writes.length === 1) throw new ApiError('Conflict', 412, 'RENDERER_CONFIG_REVISION_CONFLICT');
      return server = { revision: 2, config: { renderer: 'echarts', attestation: null } };
    },
  });
  const choose = value => act(() => view.root.findByType('select').props.onChange({ target: { value } }));
  const submit = () => act(async () => view.root.findByType('form').props.onSubmit({ preventDefault() {} }));
  assert.equal(view.root.findByType('select').props.value, 'external');
  assert.deepEqual(view.root.findAllByType('option').map(option => option.props.value), ['echarts', 'native', 'external']);
  assert.ok(JSON.stringify(view.toJSON()).includes(RENDERER_LICENSE_NOTICE));
  assert.ok(JSON.stringify(view.toJSON()).includes(attestation.attestedBy));
  assert.equal(view.root.findByType('time').props.dateTime, attestation.attestedAt);
  await choose('echarts');
  await submit();
  assert.deepEqual(writes, [{ update: { renderer: 'echarts' }, revision: 1 }]);
  assert.match(view.root.findByProps({ role: 'alert' }).props.children, /Another administrator/);
  assert.equal(view.root.findByType('select').props.value, 'external');
  await choose('echarts');
  await submit();
  assert.deepEqual(writes[1], { update: { renderer: 'echarts' }, revision: 1 });
  assert.equal(view.root.findByType('select').props.value, 'echarts');
  assert.deepEqual(view.root.findAllByType('option').map(option => option.props.value), ['echarts', 'native']);
});

test('web client accepts a native session and drops an unknown renderer', async () => {
  for (const [renderer, expected] of [['native', 'native'], ['unknown', undefined]]) {
    const client = createApiClient('/', async () => Response.json({ ...session, renderer }));
    assert.equal((await client.getSession()).renderer, expected);
  }
});

test('web client reads the tenant choice from the session and uses a quoted revision for renderer writes', async () => {
  const calls = [];
  const client = createApiClient('/', async (url, init) => {
    calls.push({ url, init });
    return Response.json(url.endsWith('/session') ? { ...session, renderer: 'external' } : initial);
  });
  assert.equal((await client.getSession()).renderer, 'external');
  await client.getRendererSettings(); await client.saveRendererSettings({ renderer: 'echarts' }, 5);
  assert.equal(calls[1].url, '/api/renderer/config');
  assert.equal(calls[2].init.method, 'PUT');
  assert.equal(new Headers(calls[2].init.headers).get('if-match'), '"5"');
  assert.deepEqual(JSON.parse(calls[2].init.body), { renderer: 'echarts' });
});
