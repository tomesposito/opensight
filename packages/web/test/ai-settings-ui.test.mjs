import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { create } from 'react-test-renderer';
import { renderToStaticMarkup } from 'react-dom/server';
import { AISettings } from '../build/test/AISettings.js';
import { AccessProvider } from '../build/test/access.js';
import { createApiClient } from '../build/test/api-client.js';
const access = role => ({ mode: 'hosted', session: { id: 'u', namespaceId: 'default', name: 'User', role } });
const getQueryTimeoutSettings = async () => ({ configuredMs: null, defaultMs: 30000, deploymentMaximumMs: 120000, effectiveMs: 30000, revision: 0 });
const initial = { provider: null, model: '', configured: false, state: 'not-configured', hasKey: false, keyStorage: 'encrypted-file', canSaveKey: true, compatibleBaseUrls: [] };

test('settings page gates all non-admin roles and static demo before fetching configuration', () => {
  let calls = 0;
  const client = { getAIConfig() { calls++; } };
  for (const role of ['author', 'author_ai', 'reader', 'reader_ai', undefined]) {
    const html = renderToStaticMarkup(createElement(AccessProvider, { access: access(role) }, createElement(AISettings, { client })));
    assert.match(html, /SECURITY_ADMIN_REQUIRED/); assert.doesNotMatch(html, /password|Test connection/);
  }
  assert.match(renderToStaticMarkup(createElement(AISettings, { client })), /Hosted administrator/);
  assert.equal(calls, 0);
});
test('admin settings save provider/model, clear key entry, test connection and show Bedrock approval state', async t => {
  const before = globalThis.IS_REACT_ACT_ENVIRONMENT; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let renderer, config = initial; const calls = [];
  const client = { getQueryTimeoutSettings, async getAnalyticsConfig() { return { enabled: false, override: null, defaultEnabled: false, configured: false }; }, async getAIConfig() { return config; }, async saveAIConfig(value) { calls.push(value); return config = { ...config, ...value }; }, async saveAIKey(key) { calls.push({ key }); return config = { ...config, hasKey: true, configured: true, state: 'configured' }; }, async testAIConnection() { calls.push('test'); } };
  await act(() => { renderer = create(createElement(AccessProvider, { access: access('administrator') }, createElement(AISettings, { client }))); });
  t.after(async () => { await act(() => renderer.unmount()); globalThis.IS_REACT_ACT_ENVIRONMENT = before; });
  await act(() => renderer.root.findAllByType('input').find(i => i.props.maxLength === 256).props.onChange({ target: { value: 'selected-model' } }));
  await act(() => renderer.root.findAllByType('form')[0].props.onSubmit({ preventDefault() {} }));
  assert.deepEqual(calls[0], { provider: 'openai', model: 'selected-model' });
  await act(() => renderer.root.findByProps({ type: 'password' }).props.onChange({ target: { value: 'synthetic-ui-secret' } }));
  await act(() => renderer.root.findAllByType('form')[1].props.onSubmit({ preventDefault() {} }));
  assert.equal(renderer.root.findByProps({ type: 'password' }).props.value, '');
  assert.ok(!JSON.stringify(renderer.toJSON()).includes('synthetic-ui-secret'));
  await act(() => renderer.root.findAllByType('button').find(b => b.props.children === 'Test connection').props.onClick());
  assert.equal(calls.at(-1), 'test');
  await act(() => renderer.root.findByType('select').props.onChange({ target: { value: 'bedrock' } }));
  assert.match(JSON.stringify(renderer.toJSON()), /AI_BEDROCK_APPROVAL_REQUIRED/);
  assert.equal(renderer.root.findByProps({ type: 'password' }).props.disabled, true);
});
test('client sends keys only to the write-only route and surfaces named failures', async () => {
  const calls = [];
  const client = createApiClient('/mount', async (url, init) => { calls.push({ url, init }); return Response.json({ errorCode: 'AI_AUTH_FAILED', Message: 'Connection failed' }, { status: 502 }); });
  await assert.rejects(client.saveAIKey('synthetic-ui-secret'), /AI_AUTH_FAILED/);
  assert.equal(calls[0].url, '/mount/api/admin/ai/key');
  assert.equal(calls[0].init.method, 'POST'); assert.equal(calls[0].init.credentials, 'same-origin');
  assert.deepEqual(JSON.parse(calls[0].init.body), { key: 'synthetic-ui-secret' });
});
test('analytics toggle loads the server preference and saves the off switch; failures stay visible', async t => {
  const before = globalThis.IS_REACT_ACT_ENVIRONMENT; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let renderer; const saved = [];
  const client = { getQueryTimeoutSettings, async getAIConfig() { return initial; }, async getAnalyticsConfig() { return { enabled: true, override: null, defaultEnabled: true, configured: true }; },
    async saveAnalyticsConfig(enabled) { saved.push(enabled); if (enabled) throw Error('Save failed'); return { enabled, override: enabled, defaultEnabled: true, configured: true }; } };
  await act(() => { renderer = create(createElement(AccessProvider, { access: access('administrator') }, createElement(AISettings, { client }))); });
  t.after(async () => { await act(() => renderer.unmount()); globalThis.IS_REACT_ACT_ENVIRONMENT = before; });
  assert.equal(renderer.root.findByProps({ type: 'number' }).props.value, '30');
  assert.equal(renderer.root.findByProps({ type: 'checkbox' }).props.checked, true);
  await act(() => renderer.root.findByProps({ type: 'checkbox' }).props.onChange({ target: { checked: false } }));
  assert.deepEqual(saved, [false]); assert.equal(renderer.root.findByProps({ type: 'checkbox' }).props.checked, false);
  await act(() => renderer.root.findByProps({ type: 'checkbox' }).props.onChange({ target: { checked: true } }));
  assert.match(JSON.stringify(renderer.toJSON()), /Save failed/); assert.equal(renderer.root.findByProps({ type: 'checkbox' }).props.checked, false);
});

test('#567 a declined managed decision is shown, an unchanged form cannot submit, and grant/decline are explicit actions', async t => {
  const before = globalThis.IS_REACT_ACT_ENVIRONMENT; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let renderer; const calls = [];
  let config = { ...initial, provider: 'bedrock', model: 'managed-model', configured: false, state: 'not-configured', mode: 'managed', managedAvailable: true, keyStorage: 'encrypted-metadata', credits: { period: '2026-12', remaining: 10, limit: 10, used: 0, resetsAt: '2027-01-01T00:00:00Z' }, consent: { mode: 'managed', decision: 'declined', by: 'admin', at: '2026-12-01T00:00:00.000Z' } };
  const client = { getQueryTimeoutSettings, async getAnalyticsConfig() { return { configured: false, defaultEnabled: false }; }, async getAIConfig() { return config; },
    async saveAIConfig(value) { calls.push(value); if (value.consent) config = { ...config, consent: { mode: 'managed', decision: value.consent, by: 'admin', at: '2026-12-02T00:00:00.000Z' } }; return config; }, async testAIConnection() {} };
  await act(() => { renderer = create(createElement(AccessProvider, { access: access('administrator') }, createElement(AISettings, { client }))); });
  t.after(async () => { await act(() => renderer.unmount()); globalThis.IS_REACT_ACT_ENVIRONMENT = before; });
  assert.match(JSON.stringify(renderer.toJSON()), /declined by admin on 2026-12-01/);
  assert.equal(renderer.root.findAllByType('button').find(b => b.props.children === 'Save mode & provider').props.disabled, true);
  await act(() => renderer.root.findAllByType('form')[0].props.onSubmit({ preventDefault() {} }));
  assert.deepEqual(calls, []);
  await act(() => renderer.root.findAllByType('button').find(b => b.props.children === 'Grant managed AI').props.onClick());
  assert.deepEqual(calls, [{ consent: 'granted' }]);
  assert.match(JSON.stringify(renderer.toJSON()), /Managed AI is granted/);
  await act(() => renderer.root.findAllByType('button').find(b => b.props.children === 'Decline managed AI').props.onClick());
  assert.deepEqual(calls, [{ consent: 'granted' }, { consent: 'declined' }]);
});

test('#567 a workspace with no decision yet can grant managed AI directly from the form', async t => {
  const before = globalThis.IS_REACT_ACT_ENVIRONMENT; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let renderer; const calls = [];
  const config = { ...initial, provider: 'bedrock', model: 'managed-model', configured: false, state: 'not-configured', mode: 'managed', managedAvailable: true, keyStorage: 'encrypted-metadata', credits: { period: '2026-12', remaining: 10, limit: 10, used: 0, resetsAt: '2027-01-01T00:00:00Z' }, consent: null };
  const client = { getQueryTimeoutSettings, async getAnalyticsConfig() { return { configured: false, defaultEnabled: false }; }, async getAIConfig() { return config; },
    async saveAIConfig(value) { calls.push(value); return config; }, async testAIConnection() {} };
  await act(() => { renderer = create(createElement(AccessProvider, { access: access('administrator') }, createElement(AISettings, { client }))); });
  t.after(async () => { await act(() => renderer.unmount()); globalThis.IS_REACT_ACT_ENVIRONMENT = before; });
  assert.match(JSON.stringify(renderer.toJSON()), /No managed AI decision is recorded yet/);
  await act(() => renderer.root.findAllByType('button').find(b => b.props.children === 'Grant managed AI').props.onClick());
  assert.deepEqual(calls, [{ consent: 'granted' }]);
});

test('#190 hosted managed, BYO and off modes save explicitly; managed requires no key', async t => {
  const before = globalThis.IS_REACT_ACT_ENVIRONMENT; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let renderer; const calls = [];
  const config = { ...initial, provider: 'bedrock', model: 'managed-model', configured: true, state: 'configured', mode: 'managed', managedAvailable: true, keyStorage: 'encrypted-metadata', credits: { period: '2026-11', remaining: 10, limit: 10, used: 0, resetsAt: '2026-12-01T00:00:00Z' } };
  const client = { getQueryTimeoutSettings, async getAnalyticsConfig() { return { configured: false, defaultEnabled: false }; }, async getAIConfig() { return config; }, async saveAIConfig(value) { calls.push(value); return { ...config, ...value }; }, async testAIConnection() {} };
  await act(() => { renderer = create(createElement(AccessProvider, { access: access('administrator') }, createElement(AISettings, { client }))); });
  t.after(async () => { await act(() => renderer.unmount()); globalThis.IS_REACT_ACT_ENVIRONMENT = before; });
  assert.equal(renderer.root.findByProps({ className: 'ai-mode-options' }).findByType('legend').props.children, 'AI Assistant provider');
  assert.equal(renderer.root.findByProps({ value: 'managed', type: 'radio' }).props.checked, true);
  assert.equal(renderer.root.findAllByProps({ type: 'password' }).length, 0);
  await act(() => renderer.root.findByProps({ value: 'off', type: 'radio' }).props.onChange());
  await act(() => renderer.root.findAllByType('form')[0].props.onSubmit({ preventDefault() {} }));
  assert.deepEqual(calls[0], { mode: 'off' });
  await act(() => renderer.root.findByProps({ value: 'byo', type: 'radio' }).props.onChange());
  await act(() => renderer.root.findByProps({ maxLength: 256 }).props.onChange({ target: { value: 'own-model' } }));
  await act(() => renderer.root.findAllByType('form')[0].props.onSubmit({ preventDefault() {} }));
  assert.deepEqual(calls[1], { mode: 'byo', provider: 'openai', model: 'own-model' });
  assert.equal(renderer.root.findByProps({ value: 'bedrock', disabled: true }).type, 'option');
});
