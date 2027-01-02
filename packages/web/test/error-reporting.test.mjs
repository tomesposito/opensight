import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement as h } from 'react';
import { create } from 'react-test-renderer';
import { createApiClient } from '../build/test/api-client.js';
import { AccessProvider } from '../build/test/access.js';
import { ErrorReporting, ErrorReportingSettings } from '../build/test/ErrorReporting.js';
import { ErrorBanner, ReportProblem } from '../build/test/ErrorBanner.js';
import { ToastProvider } from '../build/test/Toasts.js';
import { appFrames } from '../build/test/error-capture.js';
import { AppNavigation } from '../build/test/AppNavigation.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const stamp = { timestamp: '2027-01-01T12:30:00.000Z', appVersion: '0.0.0', reportId: 'a'.repeat(56) };
const session = { id: 'member', name: 'Synthetic', tenantId: 'private', namespaceId: 'one', role: 'administrator', errorReporting: { automatic: true } };
const hosted = { mode: 'hosted', session };
async function mount(t, access, children, result = { status: 'filed', issueNumber: 123 }) {
  const calls = [], api = createApiClient('/api', async (url, options) => {
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ url, body });
    if (url === '/api/api/admin/error-reports') return Response.json(body);
    if (url === '/api/api/error-reports') return Response.json(body ? result : stamp);
    return new Response('private SELECT salary', { status: 500 });
  });
  let ui;
  await act(async () => { ui = create(h(AccessProvider, { access }, h(ToastProvider, null, h(ErrorReporting, { api }, children)))); });
  t.after(() => act(() => ui.unmount()));
  const button = text => ui.root.findAllByType('button').find(b => b.children.join('') === text);
  const click = text => act(async () => button(text).props.onClick({ currentTarget: { closest: () => null } }));
  return { api, calls, click, ui, text: () => JSON.stringify(ui.toJSON()) };
}

test('#582 error capture listens only for hosted members, strips routes and sensitive error values, and never reports failures recursively', async t => {
  const win = new EventTarget();
  win.location = { hash: '#/dashboards/secret-dashboard', origin: 'https://app.example' };
  globalThis.window = win;
  t.after(() => { delete globalThis.window; });
  const { calls, api, text } = await mount(t, hosted, h(ReportProblem));
  await act(async () => { await assert.rejects(api.listMyIdeas(), { errorCode: 'API_RESPONSE_INVALID' }); });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.automatic, true);
  assert.equal(calls[1].body.route, '/dashboards');
  assert.equal(calls[1].body.errorCode, 'API_RESPONSE_INVALID');
  assert.doesNotMatch(JSON.stringify(calls), /private|salary|secret-dashboard/);
  assert.match(text(), /Issue #123/);
  const error = new Error('private');
  error.stack = 'private\n at user (https://app.example/assets/index-a12.js:24:41)\nname@https://elsewhere.example/assets/index-b.js:2:3\nhttps://app.example/assets/echarts-def.js:2:3';
  assert.deepEqual(appFrames(error.stack, win.location.origin), ['index.js:24:41']);
  for (const [event, key] of [['error','error'], ['unhandledrejection','reason']]) {
    await act(async () => { win.dispatchEvent(Object.assign(new Event(event), { [key]: error })); });
    const body = calls.at(-1).body;
    assert.equal(body.errorCode, 'CLIENT_EXCEPTION'); assert.deepEqual(body.stackFrames, ['index.js:24:41']);
    assert.doesNotMatch(JSON.stringify(body), /private|user|example|secret-dashboard/);
  }
  assert.equal(calls.length, 4);

  let attempts = 0;
  const failing = createApiClient('/api', async () => { attempts++; throw new Error('offline'); });
  const codes = [];
  failing.subscribeErrors(code => codes.push(code));
  await assert.rejects(failing.listMyIdeas(), /offline/);
  await assert.rejects(failing.sendErrorReport(calls[1].body, true), /offline/);
  await assert.rejects(failing.previewErrorReport(), /offline/);
  assert.equal(attempts, 3);
  assert.deepEqual(codes, ['NETWORK_ERROR']);
});

test('#582 account action previews precisely the public fields, Cancel sends nothing and Send uses the frozen preview', async t => {
  const { calls, ui, click, text } = await mount(t, hosted, h(AppNavigation, { route: { page: 'home' }, navigate() {} }));
  assert.equal(ui.root.findByProps({ className: 'account-panel' }).findByType(ReportProblem).findByType('button').children[0], 'Report a problem');
  await click('Report a problem');
  await click('Cancel');
  assert.equal(calls.filter(c => c.body).length, 0);
  await click('Report a problem');
  const details = ui.root.findAllByType('dd').map(d => d.children.join(''));
  assert.doesNotMatch(JSON.stringify(details), /private|Synthetic/);
  await click('Send report');
  const { automatic, ...report } = calls.at(-1).body;
  assert.equal(automatic, false);
  assert.equal(report.errorCode, 'MANUAL_REPORT');
  assert.deepEqual(Object.values(report).sort(), details.sort());
  assert.match(text(), /Issue #123/);
  assert.equal(ui.root.findAllByType('dialog').length, 0);
});

test('#582 banner reports an error once and offers a separate manual review without exposing raw text', async t => {
  const { calls, click, ui, text } = await mount(t, hosted, h(ErrorBanner, null, 'QUERY_FAILED: SELECT private'), { status: 'stored' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.errorCode, 'QUERY_FAILED');
  assert.doesNotMatch(JSON.stringify(calls), /SELECT|private/);
  await click('Report a problem');
  assert.doesNotMatch(JSON.stringify(ui.root.findAllByType('dd').map(d => d.children)), /SELECT|private/);
  await click('Send report');
  assert.equal(calls.at(-1).body.automatic, false);
  assert.match(text(), /Report saved. No public issue was filed/);
});

test('#582 admin off switch stops automatic capture immediately, including banners, and readers can still report manually', async t => {
  const { calls, api, ui } = await mount(t, hosted, h(ErrorReportingSettings));
  await act(async () => ui.root.findByType('input').props.onChange({ target: { checked: false } }));
  assert.equal(ui.root.findByType('input').props.checked, false);
  await assert.rejects(api.listMyIdeas());
  assert.deepEqual(calls.map(c => c.url), ['/api/api/admin/error-reports', '/api/api/ideas']);
  const reader = await mount(t, { ...hosted, session: { ...session, role: 'reader', errorReporting: { automatic: false } } },
    [h(ErrorReportingSettings, { key: 1 }), h(ErrorBanner, { key: 2 }, 'private')]);
  assert.equal(reader.calls.length, 0);
  assert.equal(reader.ui.root.findAllByType('input').length, 0);
  await reader.click('Report a problem');
  await reader.click('Send report');
  assert.equal(reader.calls.at(-1).body.automatic, false);
});

test('#582 no controls or capture in demo, local, embed, self-hosted or unadvertised sessions', async t => {
  for (const access of [{ mode: 'demo' }, { mode: 'local' }, { ...hosted, embed: {} },
    { ...hosted, session: { ...session, tenantId: undefined } }, { ...hosted, session: { ...session, errorReporting: undefined } }]) {
    const { calls, api, text } = await mount(t, access, [h(ReportProblem, { key: 1 }), h(ErrorBanner, { key: 2 }, 'Problem'), h(ErrorReportingSettings, { key: 3 })]);
    await assert.rejects(api.listMyIdeas());
    assert.equal(calls.length, 1);
    assert.doesNotMatch(text(), /Report a problem|automatically|Error reports/);
  }
});

test('#582 client requires an explicit hosted session capability and ignores expected probes and aborted loads', async () => {
  let body = session;
  const api = createApiClient('/api', async url => url.endsWith('/session') ? Response.json(body)
    : Response.json({ errorCode: 'RESOURCE_NOT_FOUND' }, { status: 404 }));
  assert.deepEqual((await api.getSession()).errorReporting, { automatic: true });
  body = { ...session, tenantId: undefined };
  assert.equal((await api.getSession()).errorReporting, undefined);
  const codes = [];
  api.subscribeErrors(code => codes.push(code));
  await assert.rejects(api.listNotebooks());
  await assert.rejects(api.listMyIdeas(AbortSignal.abort()));
  assert.deepEqual(codes, []);
});
