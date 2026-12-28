import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { create } from 'react-test-renderer';
import { AccessProvider } from '../build/test/access.js';
import { CreateDatasetDialog, creationConnectors } from '../build/test/CreateDatasetDialog.js';
import { connectors } from '@opensight/query-engine/browser';
import { parseRoute, routeHash } from '../build/test/app-navigation.js';
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const raw = { id: 'upload-1', connectorId: 'file', available: true, columns: [] };
const client = { listPrepDatasets: async () => ({ datasets: [] }), listPrepSources: async () => [raw], uploadFile: async () => ({ id: 'upload-2', rowCount: 1, columns: [] }), validateConnector: async () => { throw new Error('Do not pretend validation creates a connection'); } };
const button = (ui, label) => ui.root.findAllByType('button').find(node => node.children.join('') === label);
const click = (ui, label) => act(() => button(ui, label).props.onClick());
const change = (node, value) => act(() => node.props.onChange({ target: { value } }));
async function mount(t, props = {}, access = { mode: 'local' }) {
  let ui;
  await act(() => { ui = create(createElement(AccessProvider, { access }, createElement(CreateDatasetDialog, { onClose() {}, onPrep() {}, ...props }))); });
  t.after(() => act(() => ui.unmount()));
  return { get root() { return ui.root; }, text: () => JSON.stringify(ui.toJSON()) };
}
test('source selection searches real sources, excludes datasets, and enters prep only with available selection', async t => {
  const selected = [];
  const denied = { ...raw, id: 'denied', available: false, errorCode: 'ACCESS_DENIED' };
  const ui = await mount(t, { client: { ...client, listPrepSources: async () => [raw, denied, { ...raw, id: 'prepared', ref: { dataset: 'prepared' } }] }, onPrep: source => selected.push(source) });
  assert.equal(button(ui, 'Select').props.disabled, true);
  assert.equal(ui.root.findAllByProps({ type: 'radio' }).length, 2);
  assert.equal(ui.root.findByProps({ 'aria-label': 'Select denied' }).props.disabled, true);
  await act(() => ui.root.findByProps({ 'aria-label': 'Select upload-1' }).props.onChange());
  await click(ui, 'Select'); assert.deepEqual(selected, ['upload-1']);
  await change(ui.root.findByProps({ type: 'search' }), 'absent');
  assert.equal(button(ui, 'Select').props.disabled, true); assert.match(ui.text(), /No data sources match/);
  await click(ui, 'Select'); assert.equal(selected.length, 1);
});
test('empty, loading, and failed source states cannot submit invented sources', async t => {
  const empty = await mount(t); assert.match(empty.text(), /No data sources yet/); assert.equal(button(empty, 'Select').props.disabled, true);
  const failed = await mount(t, { client: { ...client, listPrepSources: async () => { throw new Error('SOURCE_DENIED'); } } });
  assert.match(failed.text(), /SOURCE_DENIED/); assert.equal(button(failed, 'Select').props.disabled, true);
  const loading = await mount(t, { client: { ...client, listPrepSources: () => new Promise(() => {}) } });
  assert.equal(loading.root.findByProps({ className: 'source-picker-skeleton' }).props.role, 'status');
  assert.equal(button(loading, 'Select').props.disabled, true);
});
test('source loading renders the shimmer skeleton instead of a bare paragraph (issue #108 polish)', async t => {
  const ui = await mount(t, { client: { ...client, listPrepSources: () => new Promise(() => {}) } });
  const skeleton = ui.root.findByProps({ className: 'source-picker-skeleton' });
  assert.equal(skeleton.props.role, 'status');
  assert.equal(skeleton.props['aria-label'], 'Loading data sources');
  assert.match(ui.text(), /Loading data sources/);
  const shapes = skeleton.findAllByProps({ className: 'skeleton-shape skeleton-row' });
  assert.equal(shapes.length, 6);
  assert.deepEqual(ui.root.findAllByType('p').filter(node => node.props.role === 'status').map(node => node.children.join('')), []);
});
test('source picker skeleton reserves the loaded table height in CSS', async t => {
  const { readFile } = await import('node:fs/promises');
  const css = await readFile(new URL('../src/style.css', import.meta.url), 'utf8');
  assert.match(css, /\.source-picker-skeleton\s*\{[^}]*min-height:\s*206px/);
  assert.match(css, /\.source-picker-skeleton\s+\.skeleton-rows\s*\{[^}]*min-height:\s*206px/);
  assert.match(css, /\.source-picker-skeleton\s+\.skeleton-row\s*\{[^}]*height:\s*26px/);
});
test('connector grid shows offline artwork, follows the registry and omits unavailable AWS services', async t => {
  const expected = connectors.filter(item => item.id === 'file' || item.implementation === 'query');
  assert.deepEqual(creationConnectors, expected);
  const ui = await mount(t, { start: 'source' });
  assert.deepEqual(ui.root.findAllByProps({ type: 'radio' }).map(node => node.props['aria-label']), creationConnectors.map(item => item.name));
  const icons = ui.root.findAllByType('svg').filter(icon => icon.props['data-connector-icon']);
  assert.deepEqual(icons.map(icon => icon.props['data-connector-icon']), expected.map(c => c.id));
  assert.ok(icons.every(icon => icon.props['aria-hidden'] === 'true' && icon.props.focusable === 'false'));
  assert.ok(ui.root.findAllByType('image').every(item => item.props.href.startsWith('data:image/png;base64,')));
  assert.equal(ui.root.findByProps({ 'aria-label': 'MySQL' }).props.disabled, false);
  assert.match(ui.text(), /operator-configured connection/); assert.match(ui.text(), /Athena/); assert.match(ui.text(), /Snowflake/); assert.doesNotMatch(ui.root.findAllByType('strong').map(node => node.children.join('')).join(' '), /auto-discovery|S3/);
  assert.equal(button(ui, 'Next').props.disabled, true);
  for (const [term, names] of [['aurora', ['MySQL', 'PostgreSQL']], ['RDS', ['MySQL', 'PostgreSQL', 'MariaDB']], ['serverless', ['Redshift (manual)']]]) {
    await change(ui.root.findByProps({ type: 'search' }), term);
    assert.deepEqual(ui.root.findAllByProps({ type: 'radio' }).map(node => node.props['aria-label']), names);
  }
  await change(ui.root.findByProps({ type: 'search' }), 'post'); assert.equal(ui.root.findAllByProps({ type: 'radio' }).length, 1);
  await act(() => ui.root.findByProps({ 'aria-label': 'PostgreSQL' }).props.onChange()); await click(ui, 'Next');
  assert.match(ui.text(), /Connect to PostgreSQL/); assert.match(ui.text(), /hosted workspace with author access/);
  assert.equal(button(ui, 'Select'), undefined);
});
test('cancel and Escape close dialogs; back returns to source selection', async t => {
  let closed = 0;
  const ui = await mount(t, { onClose: () => closed++ });
  await click(ui, 'Create data source'); await click(ui, 'Back'); assert.match(ui.text(), /Choose a data source to create a dataset/);
  await click(ui, 'Cancel');
  await act(() => ui.root.findByType('dialog').props.onCancel({ preventDefault() {} })); assert.equal(closed, 2);
});
test('upload file and connector Next reach the validated upload form and navigate with returned source ID', async t => {
  const sent = [], prepared = [];
  const ui = await mount(t, { client: { ...client, uploadFile: async body => { sent.push(body); return { id: 'staged-file', rowCount: 1, columns: [] }; } }, onPrep: id => prepared.push(id) });
  await click(ui, 'Upload file');
  await act(() => ui.root.findByProps({ type: 'file' }).props.onChange({ target: { files: [new File(['amount\n12'], 'orders.csv')] } }));
  await act(async () => { ui.root.findByType('form').props.onSubmit({ preventDefault() {} }); await new Promise(resolve => setTimeout(resolve, 10)); });
  assert.deepEqual(sent.map(item => ({ ...item, config: { ...item.config } })), [{ config: { format: 'csv' }, base64: btoa('amount\n12') }]); assert.deepEqual(prepared, ['staged-file']);
  await click(ui, 'Back'); await act(() => ui.root.findByProps({ 'aria-label': 'Upload a file' }).props.onChange()); await click(ui, 'Next');
  assert.ok(ui.root.findByProps({ type: 'file' }));
});
test('upload failures retain form and never enter prep; static upload controls stay disabled', async t => {
  let prepared = false;
  const ui = await mount(t, { start: 'file', client: { ...client, uploadFile: async () => { throw new Error('UPLOAD_INVALID'); } }, onPrep: () => { prepared = true; } });
  await act(() => ui.root.findByProps({ type: 'file' }).props.onChange({ target: { files: [new File(['bad'], 'orders.csv')] } }));
  await act(async () => { ui.root.findByType('form').props.onSubmit({ preventDefault() {} }); await new Promise(resolve => setTimeout(resolve, 10)); });
  assert.match(ui.text(), /UPLOAD_INVALID/); assert.equal(prepared, false);
  const offline = await mount(t, { start: 'file' }); assert.equal(offline.root.findByProps({ type: 'file' }).props.disabled, true);
});
for (const [connectorId, name] of [['postgresql', 'PostgreSQL'], ['mysql', 'MySQL'], ['mariadb', 'MariaDB'], ['redshift-manual', 'Redshift (manual)'], ['athena', 'Athena'], ['snowflake', 'Snowflake']]) test(`${name} uses only matching available hosted raw sources`, async t => {
  const prepared = [], pg = { ...raw, id: 'postgres-table', connectorId };
  const props = { start: 'source', client: { ...client, listPrepSources: async () => [pg, { ...pg, connectorId: 'file', id: 'different-connector' }, { ...pg, id: 'blocked', available: false }, { ...pg, id: 'prepared', ref: { dataset: 'prepared' } }] }, onPrep: id => prepared.push(id) };
  const ui = await mount(t, props, { mode: 'hosted', session: { role: 'author' } });
  await act(() => ui.root.findByProps({ 'aria-label': name }).props.onChange()); await click(ui, 'Next');
  if (connectorId === 'athena' || connectorId === 'snowflake') {
    assert.match(ui.text(), /incur charges/); assert.equal(ui.root.findAllByType('input').length, 0);
  }
  const select = ui.root.findByProps({ 'aria-label': `Configured ${name} source` }); assert.equal(select.findAllByType('option').length, 2);
  await change(select, pg.id); await click(ui, 'Select'); assert.deepEqual(prepared, [pg.id]);
  const local = await mount(t, props); await act(() => local.root.findByProps({ 'aria-label': name }).props.onChange()); await click(local, 'Next');
  assert.equal(local.root.findAllByProps({ 'aria-label': `Configured ${name} source` }).length, 0);
  assert.equal(button(local, 'Select'), undefined);
});
test('creation and source routes survive reload and malformed source URLs fail closed', () => {
  for (const route of [{ page: 'data', createDataset: true }, { page: 'data-prep', sourceId: 'upload-1' }, { page: 'data-prep', sourceId: 'table/region' }]) assert.deepEqual(parseRoute(routeHash(route)), route);
  for (const hash of ['#/data/preparation/source/%ZZ', '#/data/preparation/source/%00', '#/data/preparation/source/']) assert.equal(parseRoute(hash), undefined);
});

const author = { mode: 'hosted', session: { role: 'author', id: 'owner' } };
async function setup(t, name, props, access = author) {
  const ui = await mount(t, { start: 'source', ...props }, access);
  await act(() => ui.root.findByProps({ 'aria-label': name }).props.onChange());
  await click(ui, 'Next');
  return ui;
}
function formSubmission(ui, checked = true) {
  const fields = { sourceName: 'orders', account: 'example-sample', database: 'initial', warehouse: 'warehouse', role: 'reader',
    tokenType: 'OAUTH', token: 'synthetic', workGroup: 'work', catalog: 'catalog', outputLocation: 's3://sample/results/', region: 'test',
    accessKeyId: 'synthetic', secretAccessKey: 'synthetic', sessionToken: '', username: 'owner', password: ' spaced ', host: 'db.example.com' };
  const controls = Object.fromEntries(Object.entries(fields).map(([field, value]) => [field, { value }]));
  controls.consent = { checked };
  const reset = () => Object.values(controls).forEach(c => { c.value = ''; });
  const submit = () => ui.root.findByType('form').props.onSubmit({ preventDefault() {}, currentTarget: { reset, elements: { namedItem: field => controls[field] } } });
  return { controls, submit };
}
const engines = creationConnectors.filter(c => c.id !== 'file');
for (const { id, name } of engines) test(name + ' accepts input during discovery and preserves it when saved sources arrive', async t => {
  let finish, calls = 0;
  const ui = await setup(t, name, { client: { ...client,
    listPrepSources: () => new Promise(resolve => { finish = resolve; }),
    browseConnection: async () => { calls++; throw new Error(); },
  } });
  const form = ui.root.findByType('form'), fields = form.findAllByType('input');
  assert.match(ui.text(), /Checking saved sources/);
  assert.ok(button(ui, 'Test connection'));
  await act(formSubmission(ui, false).submit);
  await act(() => finish([{ ...raw, id: 'orders', connectorId: id }]));
  assert.doesNotMatch(ui.text(), /Checking saved sources/);
  assert.equal(button(ui, 'New connection').props['aria-pressed'], true);
  assert.equal(ui.root.findByType('form'), form);
  // These inputs are uncontrolled. Keeping the same nodes preserves edits and focus.
  fields.forEach((field, i) => assert.equal(form.findAllByType('input')[i], field));
  await click(ui, 'Saved sources');
  const select = ui.root.findByProps({ 'aria-label': 'Configured ' + name + ' source' });
  assert.equal(select.findAllByType('option')[1].props.value, 'orders');
  assert.equal(calls, 0);
});
test('saved source failures and retries leave the connection form usable without provider calls', async t => {
  let requests = 0, finish;
  const ui = await setup(t, 'Snowflake', { client: { ...client, browseConnection: assert.fail,
    listPrepSources: async () => {
      if (++requests === 1) throw new Error('catalog details');
      return new Promise(resolve => { finish = resolve; });
    },
  } });
  const field = ui.root.findByProps({ name: 'account' });
  assert.match(ui.text(), /Could not load your saved sources/);
  assert.doesNotMatch(ui.text(), /catalog details/);
  await click(ui, 'Retry');
  assert.equal(ui.root.findByProps({ name: 'account' }), field);
  assert.match(ui.text(), /Checking saved sources/);
  await act(() => finish([{ ...raw, connectorId: 'snowflake' }]));
  assert.equal(ui.root.findByProps({ name: 'account' }), field);
  assert.equal(requests, 2);
  assert.ok(button(ui, 'Saved sources'));
});
for (const { id, name } of engines) test(name + ' can test, browse, save, preview and start preparation in an empty workspace', async t => {
  const calls = [], opened = [], created = [];
  const schema = ['postgresql','snowflake','redshift-manual'].includes(id);
  const columns = [{ name: 'AMOUNT', type: 'DECIMAL' }];
  const ui = await setup(t, name, { client: { ...client,
    browseConnection: async (connector, phase, fields, consent) => {
      assert.equal(connector, id); assert.equal(consent, true); calls.push(phase);
      if (id === 'snowflake') { assert.equal(fields.tokenType, 'OAUTH'); assert.equal(fields.token, 'synthetic'); }
      else if (id === 'athena') { assert.equal(fields.catalog, 'catalog'); assert.equal('sessionToken' in fields, false); }
      else { assert.equal(fields.password, ' spaced '); assert.equal(fields.port, id === 'postgresql' ? 5432 : id === 'redshift-manual' ? 5439 : 3306); }
      if (phase === 'tables') { assert.equal(fields.database, 'SALES'); assert.equal(fields.schema, schema ? 'PUBLIC' : undefined); }
      const items = { test: [], databases: [{ name: 'SALES' }], schemas: [{ name: 'PUBLIC' }], tables: [{ name: 'ORDERS', kind: 'view' }] };
      return { items: items[phase], truncated: false };
    },
    saveConnection: async (source, connector, settings, consent) => {
      calls.push('save'); assert.equal(source, 'orders'); assert.equal(connector, id); assert.equal(consent, true);
      assert.equal(settings.database, 'SALES'); assert.equal(settings.table, 'ORDERS'); assert.equal(settings.schema, schema ? 'PUBLIC' : undefined);
      return { id: source, columns };
    },
    previewConnection: async source => { calls.push('preview'); assert.equal(source, 'orders'); return { columns, rows: [{AMOUNT: 123.5}], truncated: false }; },
  }, onCreated: () => created.push(true), onPrep: source => opened.push(source) });
  assert.equal(ui.root.findAllByType('input').filter(node => node.props.type === 'password' && node.props.autoComplete === 'new-password').length, id === 'athena' ? 3 : 1);
  assert.ok(ui.root.findByProps({ name: 'consent' }).props.required);
  assert.ok(button(ui, 'Test connection'));
  await act(formSubmission(ui, false).submit); assert.deepEqual(calls, []);
  const { submit, controls } = formSubmission(ui);
  await act(submit); assert.equal(controls.token.value, '');
  assert.deepEqual(calls, ['test', 'databases']);
  await change(ui.root.findByProps({ 'aria-label': 'Database' }), 'SALES');
  if (schema) await change(ui.root.findByProps({ 'aria-label': 'Schema' }), 'PUBLIC');
  assert.match(ui.text(), /View/);
  await act(() => ui.root.findByProps({ name: 'table' }).props.onChange());
  await act(formSubmission(ui).submit);
  assert.deepEqual(calls, ['test','databases',...(schema ? ['schemas'] : []),'tables','save']);
  assert.equal(created.length, 1); assert.deepEqual(opened, []); assert.match(ui.text(), /AMOUNT/);
  assert.doesNotMatch(ui.text(), /synthetic/);
  await click(ui, 'Preview data'); assert.match(ui.text(), /123.5/); assert.equal(calls.at(-1), 'preview');
  await click(ui, 'Create dataset'); assert.deepEqual(opened, ['orders']);
});
test('no personal credentials in the demo, local, reader or embedded contexts', async t => {
  for (const { name } of engines) for (const access of [{ mode: 'demo' }, { mode: 'local' }, { mode: 'hosted', session: { role: 'reader' } }, { ...author, embed: {} }]) {
    const ui = await setup(t, name, { client: { ...client, browseConnection: assert.fail } }, access);
    assert.match(ui.text(), /hosted workspace with author access/);
    assert.equal(ui.root.findAllByType('form').length, 0);
    assert.equal(button(ui, 'Test connection'), undefined);
  }
});
test('saved sources stay selectable and errors never expose Snowflake response details', async t => {
  let attempts = 0;
  const ui = await setup(t, 'Snowflake', { client: { ...client, listPrepSources: async () => [{ ...raw, connectorId: 'snowflake', id: 'orders' }],
    browseConnection: async () => { attempts++; throw { errorCode: 'SNOWFLAKE_AUTH_FAILED', message: 'private detail' }; } } });
  await click(ui, 'New connection');
  await act(formSubmission(ui).submit); assert.equal(attempts, 1); assert.match(ui.text(), /declined the token/); assert.doesNotMatch(ui.text(), /private detail/);
  await click(ui, 'Saved sources'); assert.equal(ui.root.findAllByProps({ type: 'password' }).length, 0);
});
test('a pending connection is sent once and aborted on exit', async t => {
  const signals = [];
  const ui = await setup(t, 'Snowflake', { client: { ...client, browseConnection: (_id, _phase, _settings, _consent, signal) => {
    signals.push(signal); return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  } } });
  const { submit } = formSubmission(ui);
  await act(() => { void submit(); void submit(); });
  assert.equal(signals.length, 1); assert.ok(button(ui, 'Test connection').props.disabled);
  t.after(() => assert.ok(signals[0].aborted));
});
test('a successful test with restricted catalog permissions allows manual names and never echoes provider errors', async t => {
  const calls = [];
  const ui = await setup(t, 'PostgreSQL', { client: { ...client,
    browseConnection: async (_id, phase) => {
      if (phase === 'test') return {items:[],truncated:false};
      throw new Error('sensitive catalog detail');
    },
    saveConnection: async (name, _id, connection) => { calls.push(connection); return {id:name,columns:[{name:'ID',type:'INTEGER'}]}; },
  } });
  await act(formSubmission(ui).submit);
  assert.ok(ui.root.findByProps({role:'alert'})); assert.doesNotMatch(ui.text(),/sensitive catalog detail/);
  await click(ui,'Enter names manually');
  const inputs = ui.root.findAllByType('input').filter(node=>node.props.name!=='sourceName');
  for(const [index,value] of ['Sales','public','Orders'].entries()) await change(inputs[index],value);
  await act(formSubmission(ui).submit);
  assert.equal(calls.length,1);
  assert.deepEqual([calls[0].database,calls[0].schema,calls[0].table],['Sales','public','Orders']);
});
