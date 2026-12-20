import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { create } from 'react-test-renderer';
import { AccessProvider } from '../build/test/access.js';
import { ApiError, createApiClient } from '../build/test/api-client.js';
import { QueryTimeoutSettings } from '../build/test/QueryTimeoutSettings.js';

const session = { id: 'admin', namespaceId: 'default', role: 'administrator', name: 'Admin' };
const admin = { mode: 'hosted', session };
const initial = { revision: 0, configuredMs: null, defaultMs: 30000, effectiveMs: 30000, deploymentMaximumMs: 120000 };
const custom = { ...initial, revision: 1, configuredMs: 45000, effectiveMs: 45000 };

async function mount(t, client, access = admin) {
  const before = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let view;
  await act(async () => { view = create(createElement(AccessProvider, { access }, createElement(QueryTimeoutSettings, { client }))); });
  t.after(async () => { await act(() => view.unmount()); globalThis.IS_REACT_ACT_ENVIRONMENT = before; });
  return {
    text: () => JSON.stringify(view.toJSON()),
    inputs: () => view.root.findAllByType('input'),
    buttons: () => view.root.findAllByType('button'),
    change: value => act(() => view.root.findByType('input').props.onChange({ target: { value } })),
    submit: () => act(async () => view.root.findByType('form').props.onSubmit({ preventDefault() {} })),
    reset: () => act(async () => view.root.findByProps({ children: 'Use default' }).props.onClick()),
  };
}

test('#506 admin timeout settings read the default and maximum, save whole seconds as ms and reset with a new ETag', async t => {
  const calls = [];
  const client = createApiClient('/', async (url, init) => {
    calls.push({ url, init });
    return Response.json([initial, custom, { ...initial, revision: 2 }][calls.length - 1]);
  });
  const view = await mount(t, client);
  assert.match(view.text(), /Your queries stop after 30 seconds/);
  assert.match(view.text(), /uses the deployment default/);
  assert.match(view.text(), /maximum is 120 seconds/);
  assert.equal(view.inputs()[0].props.max, 120);
  assert.equal(view.buttons()[1].props.disabled, true);
  for (const value of ['0', '1.5', '121', '']) {
    await view.change(value);
    assert.equal(view.buttons()[0].props.disabled, true);
    await view.submit();
  }
  assert.equal(calls.length, 1);
  await view.change('45');
  await view.submit();
  assert.match(view.text(), /Your queries stop after 45 seconds/);
  assert.match(view.text(), /administrator set this timeout/);
  assert.match(view.text(), /default is 30 seconds/);
  await view.reset();
  assert.deepEqual(calls.map(c => c.url), Array(3).fill('/api/query-timeout/config'));
  assert.deepEqual(calls.map(c => c.init.method), ['GET', 'PUT', 'PUT']);
  assert.deepEqual(calls.slice(1).map(c => JSON.parse(c.init.body)), [{ queryTimeoutMs: 45000 }, { queryTimeoutMs: null }]);
  assert.deepEqual(calls.slice(1).map(c => new Headers(c.init.headers).get('If-Match')), ['"0"', '"1"']);
  assert.equal(view.inputs()[0].props.value, '30');
  assert.match(view.text(), /uses the deployment default/);
});

test('#506 a lower maximum and a concurrent change are explained in plain language and conflicts refresh the form', async t => {
  let reads = 0, writes = 0;
  const view = await mount(t, {
    async getQueryTimeoutSettings() { return ++reads === 1 ? initial : custom; },
    async saveQueryTimeoutSettings() {
      if (++writes === 1) throw new ApiError('raw error', 422, 'QUERY_TIMEOUT_EXCEEDS_MAXIMUM');
      throw new ApiError('raw error', 412, 'QUERY_TIMEOUT_CONFIG_REVISION_CONFLICT');
    },
  });
  await view.change('60');
  await view.submit();
  assert.match(view.text(), /above the deployment maximum/);
  await view.submit();
  assert.equal(reads, 2);
  assert.match(view.text(), /Another administrator changed/);
  assert.doesNotMatch(view.text(), /raw error|QUERY_TIMEOUT_/);
  assert.equal(view.inputs()[0].props.value, '45');
});

test('#506 fractional limits and an older setting above the maximum remain visible without rounding', async t => {
  const view = await mount(t, { async getQueryTimeoutSettings() {
    return { ...custom, deploymentMaximumMs: 15500, effectiveMs: 15500 };
  } });
  assert.match(view.text(), /stop after 15.5 seconds/);
  assert.match(view.text(), /set the timeout to 45 seconds/);
  assert.match(view.text(), /maximum is 15.5 seconds/);
  assert.equal(view.inputs()[0].props.max, 15);
  assert.equal(view.buttons()[0].props.disabled, true);
  assert.equal(view.buttons()[1].props.disabled, false);
});

test('#506 deployment-managed settings have no controls on an unavailable read or write', async t => {
  const unavailable = async () => { throw new ApiError('Unavailable', 409, 'QUERY_TIMEOUT_UNAVAILABLE'); };
  for (const onSave of [false, true]) {
    await t.test(onSave ? 'write' : 'read', async t => {
      const view = await mount(t, { getQueryTimeoutSettings: onSave ? async () => custom : unavailable, saveQueryTimeoutSettings: unavailable });
      if (onSave) await view.reset();
      assert.match(view.text(), /deployment manages your query timeout/);
      assert.deepEqual(view.inputs(), []);
      assert.deepEqual(view.buttons(), []);
    });
  }
});

test('#506 non-admin, demo, local and embedded sessions never request the setting', async t => {
  let requests = 0;
  for (const access of [{ ...admin, session: { ...session, role: 'author' } }, { ...admin, mode: 'local' }, { ...admin, mode: 'demo' }, { ...admin, embed: {} }]) {
    await t.test(access.mode + '-' + access.session.role, async t => {
      const view = await mount(t, { async getQueryTimeoutSettings() { requests++; return initial; } }, access);
      assert.equal(view.text(), 'null');
    });
  }
  assert.equal(requests, 0);
});
