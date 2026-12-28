import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement, StrictMode } from 'react';
import { create } from 'react-test-renderer';
import { AccessProvider } from '../build/test/access.js';
import { createApiClient } from '../build/test/api-client.js';
import { Application } from '../build/test/Application.js';
import { AppNavigation } from '../build/test/AppNavigation.js';
import { CreateDatasetDialog } from '../build/test/CreateDatasetDialog.js';

const author = { role: 'author', id: 'writer', name: 'Writer', tenantId: 'one', namespaceId: 'group' };
const source = id => ({ id, connectorId: 'snowflake', available: true, columns: [] });
const datasets = { datasets: [], persistence: 'durable' };
const calls = ['/api/prep-datasets', '/api/prep-sources'];

async function mount(t, api, hash = '#/data/sources') {
  const previous = globalThis.window, oldAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const location = { hash };
  globalThis.window = Object.assign(new EventTarget(), {
    location, history: { pushState(_state, _title, value) { location.hash = value; } },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  const element = (session, client) => createElement(StrictMode, null,
    createElement(AccessProvider, { access: { mode: 'hosted', session } }, createElement(Application, { api: client, fixtures: [] })));
  let ui;
  await act(() => { ui = create(element(author, api)); });
  t.after(async () => {
    await act(() => ui.unmount());
    globalThis.window = previous; globalThis.IS_REACT_ACT_ENVIRONMENT = oldAct;
  });
  return {
    get root() { return ui.root; },
    text: () => JSON.stringify(ui.toJSON()),
    click: label => act(() => ui.root.findAllByType('button').find(node => node.children.join('') === label).props.onClick()),
    update: (session, client = api) => act(() => ui.update(element(session, client))),
    navigate: page => act(() => ui.root.findByType(AppNavigation).props.navigate({ page })),
  };
}

test('Data opens both reads together and shares pending and completed results with creation', async t => {
  const requests = [], finish = {};
  const api = createApiClient('/', (path, options) => {
    requests.push(path);
    assert.equal(options.method, 'GET');
    return new Promise(resolve => { finish[path] = body => resolve(Response.json(body)); });
  });
  const ui = await mount(t, api);
  assert.deepEqual(requests, calls);
  await ui.click('Create data source');
  await act(() => ui.root.findByProps({ 'aria-label': 'Snowflake' }).props.onChange());
  await ui.click('Next');
  const field = ui.root.findByProps({ name: 'account' });
  await act(() => finish[calls[1]]([source('orders')]));
  assert.doesNotMatch(ui.text(), /orders/);
  await act(() => finish[calls[0]](datasets));
  assert.equal(ui.root.findByProps({ name: 'account' }), field);
  await ui.click('Cancel');
  await ui.click('Create dataset');
  assert.ok(ui.root.findByProps({ 'aria-label': 'Select orders' }));
  assert.deepEqual(requests, calls);
  await act(() => ui.root.findByType(CreateDatasetDialog).props.onCreated());
  assert.deepEqual(requests, [...calls, ...calls]);
  assert.equal(ui.root.findAllByProps({ 'aria-label': 'Select orders' }).length, 0);
  await act(() => { finish[calls[0]](datasets); finish[calls[1]]([source('updated')]); });
  assert.ok(ui.root.findByProps({ 'aria-label': 'Select updated' }));
  await ui.click('Cancel');
  await ui.click('Reload data');
  assert.deepEqual(requests, [...calls, ...calls, ...calls]);
});

test('failed discovery aborts the other read and one retry updates both views without stale rows', async t => {
  const requests = [];
  const api = createApiClient('/', (path, options) => new Promise(resolve => {
    requests.push({ path, signal: options.signal, reply: (body, status = 200) => resolve(Response.json(body, { status })) });
  }));
  const ui = await mount(t, api, '#/data/new');
  assert.deepEqual(requests.map(r => r.path), calls);
  await act(() => requests[0].reply({ message: 'Unavailable' }, 503));
  assert.ok(requests[1].signal.aborted);
  assert.match(ui.text(), /Could not load data sources/);
  await ui.click('Retry');
  assert.deepEqual(requests.map(r => r.path), [...calls, ...calls]);
  await act(() => { requests[2].reply(datasets); requests[3].reply([source('current')]); });
  await act(() => requests[1].reply([source('obsolete')]));
  assert.ok(ui.root.findByProps({ 'aria-label': 'Select current' }));
  assert.doesNotMatch(ui.text(), /obsolete|Could not load/);
});

test('invalid source summaries fail closed without a second discovery request', async t => {
  const requests = [];
  const api = createApiClient('/', async path => {
    requests.push(path);
    return Response.json(path === calls[0] ? datasets : null);
  });
  const ui = await mount(t, api);
  assert.match(ui.text(), /Could not load data/);
  assert.deepEqual(requests, calls);
});

test('navigation, client and access changes discard old results and abort previous scopes', async t => {
  const pending = [];
  const api = {
    listPrepDatasets: async () => datasets,
    listPrepSourceSummaries: signal => new Promise(resolve => pending.push({ signal, resolve })),
    listPrepSources: assert.fail, browseConnection: assert.fail,
  };
  const ui = await mount(t, api);
  await act(() => pending.at(-1).resolve([source('first')]));
  await ui.click('Create data source');
  await act(() => ui.root.findByProps({ 'aria-label': 'Snowflake' }).props.onChange());
  await ui.click('Next');
  await ui.click('New connection');
  const account = ui.root.findByProps({ name: 'account' });
  await ui.update({ ...author });
  assert.equal(ui.root.findByProps({ name: 'account' }), account);
  assert.equal(pending.length, 1);
  const next = { ...author, tenantId: 'two' };
  await ui.update(next);
  assert.equal(ui.root.findAllByProps({ name: 'account' }).length, 0);
  assert.doesNotMatch(ui.text(), /Select first|"first"/);
  const changed = { ...next, role: 'author_ai' };
  await ui.update(changed);
  await ui.update(changed, { ...api });
  assert.equal(pending.length, 4);
  assert.ok(pending.slice(0, 3).every(request => request.signal.aborted));
  await act(() => pending[3].resolve([source('fresh')]));
  await act(() => pending[1].resolve([source('old_tenant')]));
  assert.match(ui.text(), /fresh/);
  assert.doesNotMatch(ui.text(), /old_tenant/);
  await ui.navigate('my-folders');
  await ui.navigate('data-sources');
  assert.equal(pending.length, 5);
  assert.doesNotMatch(ui.text(), /fresh/);
  await ui.update({ ...author, role: 'reader' });
  assert.ok(pending[4].signal.aborted);
  assert.equal(pending.length, 5);
  assert.match(ui.text(), /SECURITY_BUILD_REQUIRED/);
});
