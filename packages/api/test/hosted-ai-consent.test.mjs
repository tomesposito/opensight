import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { AIError, providerAdapters } from '../dist/ai-providers.js';
import { HostedAISettings } from '../dist/hosted-ai-settings.js';
import { initializeUsage } from '../dist/hosted-usage.js';
import { TenantMetadata } from '../dist/metadata.js';
import { h8Fixture, referenceEnv, serveH8 } from './h8-helpers.mjs';
import { sourceFixture } from './source-helpers.mjs';

const stub = { NODE_ENV: 'test', OPENSIGHT_AI_MANAGED: 'stub', OPENSIGHT_AI_TEST_STUB: '1' };
const input = { system: 'Answer with a question', prompt: 'Revenue by region' };
const managed = { mode: 'managed' }, decline = { consent: 'declined' };
const denied = code => error => error instanceof AIError && error.status === 403 && error.code === code;

async function fixture(t) {
  const f = await sourceFixture(t);
  const meter = { credits: async () => ({ limit: 10, used: 0, remaining: 10 }), check: t.mock.fn(), commit: t.mock.fn() };
  const adapter = t.mock.method(Object.getPrototypeOf(providerAdapters().stub), 'complete');
  const settings = new HostedAISettings(f.metadata, f.key, stub, meter);
  return Object.assign(f, { settings, adapter, meter, admin: await f.login(), other: await f.login('one', 'other') });
}

test('#512 default and legacy managed settings require a grant in the same workspace', async t => {
  const { settings, metadata, admin, login, adapter, meter } = await fixture(t);
  await settings.save(await login('two'), managed);
  const summary = await settings.summary(admin);
  assert.equal(summary.consent, null);
  assert.equal(summary.configured, false);
  assert.equal(summary.managedAvailable, true);
  await assert.rejects(settings.complete(admin, input), denied('AI_CONSENT_REQUIRED'));
  await metadata.put(admin, { kind: 'ai-config', id: 'provider' }, managed);
  await assert.rejects(settings.complete(admin, input), denied('AI_CONSENT_REQUIRED'));
  await assert.rejects(settings.commitReceipt(admin, 1, true), denied('AI_CONSENT_REQUIRED'));
  assert.equal(adapter.mock.callCount(), 0);
  assert.equal(meter.check.mock.callCount(), 0);
  assert.equal(meter.commit.mock.callCount(), 0);
});

test('#512 each managed decision replaces the previous actor and timestamp and governs admission', async t => {
  const { settings, admin, other, adapter, meter } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 1) });
  await settings.save(admin, managed);
  assert.deepEqual((await settings.summary(other)).consent,
    { mode: 'managed', decision: 'granted', by: 'admin', at: '2026-12-01T00:00:00.000Z' });
  const answer = await settings.complete(other, input);
  assert.equal(JSON.parse(answer.text).question, 'sum revenue by region');
  await answer.commit();
  assert.deepEqual(meter.commit.mock.calls.map(call => call.arguments), [['one', 12, false, 0], ['one', 0, false, 1]]);

  t.mock.timers.tick(1000);
  await settings.save(other, decline);
  const summary = await settings.summary(admin);
  assert.deepEqual(summary.consent, { mode: 'managed', decision: 'declined', by: 'other', at: '2026-12-01T00:00:01.000Z' });
  assert.equal(summary.configured, false);
  await assert.rejects(settings.complete(admin, input), denied('AI_CONSENT_DECLINED'));
  await assert.rejects(settings.commitReceipt(admin, 1, true), denied('AI_CONSENT_DECLINED'));
  assert.equal(adapter.mock.callCount(), 1);
  assert.equal(meter.commit.mock.callCount(), 2);

  // #567: re-saving the unchanged mode must not reverse the decline; only
  // the explicit grant action may.
  t.mock.timers.tick(1000);
  await settings.save(admin, managed);
  assert.deepEqual((await settings.summary(other)).consent,
    { mode: 'managed', decision: 'declined', by: 'other', at: '2026-12-01T00:00:01.000Z' });
  await assert.rejects(settings.complete(admin, input), denied('AI_CONSENT_DECLINED'));
  await settings.save(admin, { consent: 'granted' });
  assert.deepEqual((await settings.summary(other)).consent,
    { mode: 'managed', decision: 'granted', by: 'admin', at: '2026-12-01T00:00:02.000Z' });
  assert.equal((await settings.complete(other, input)).managed, true);
  assert.equal(adapter.mock.callCount(), 2);
});

test('#567 a recorded decline is sticky across BYO saves and a switch back to managed', async t => {
  const { settings, admin, other } = await fixture(t);
  await settings.save(admin, { mode: 'byo', provider: 'anthropic', model: 'test-model' });
  const granted = (await settings.summary(admin)).consent;
  assert.equal(granted.mode, 'byo');
  await settings.save(other, decline);
  const declined = (await settings.summary(admin)).consent;
  assert.equal(declined.decision, 'declined');
  await settings.save(admin, { mode: 'byo', provider: 'anthropic', model: 'test-model' });
  assert.deepEqual((await settings.summary(admin)).consent, declined);
  // Even changing the provider, then switching back to managed, keeps the
  // decline: the configuration moves, the decision does not.
  await settings.save(admin, { mode: 'byo', provider: 'openai', model: 'test-model' });
  assert.equal((await settings.summary(admin)).mode, 'byo');
  assert.deepEqual((await settings.summary(admin)).consent, declined);
  await settings.save(admin, managed);
  assert.equal((await settings.summary(admin)).mode, 'managed');
  assert.deepEqual((await settings.summary(admin)).consent, declined);
  await assert.rejects(settings.complete(admin, input), denied('AI_CONSENT_DECLINED'));
  await settings.save(admin, { consent: 'granted' });
  assert.equal((await settings.summary(admin)).consent.decision, 'granted');
});

test('#512 a decline during the meter check stops the provider call and any charge', async t => {
  const { settings, admin, other, adapter, meter } = await fixture(t);
  await settings.save(admin, managed);
  meter.check.mock.mockImplementationOnce(() => settings.save(other, decline));
  await assert.rejects(settings.complete(admin, input), denied('AI_CONSENT_DECLINED'));
  assert.equal(adapter.mock.callCount(), 0);
  assert.equal(meter.commit.mock.callCount(), 0);
});

test('#512 a conflicting decline rolls back a stale provider change with its grant', async t => {
  const { settings, metadata, admin, other } = await fixture(t);
  await settings.save(admin, managed);
  const batch = metadata.batch.bind(metadata);
  t.mock.method(metadata, 'batch').mock.mockImplementationOnce(async (...args) => {
    await settings.save(other, decline);
    return batch(...args);
  });
  await assert.rejects(settings.save(admin, { provider: 'openai', model: 'test' }), { code: 'METADATA_CONFLICT' });
  const summary = await settings.summary(admin);
  assert.equal(summary.mode, 'managed');
  assert.equal(summary.consent.decision, 'declined');
  assert.equal(summary.consent.by, 'other');
});

test('#512 a BYO choice persists across key replacement and restart and cannot authorize managed AI', async t => {
  const f = await fixture(t);
  await f.settings.save(f.admin, managed);
  await f.settings.save(f.other, { mode: 'byo', provider: 'anthropic', model: 'test-model' });
  const { consent } = await f.settings.summary(f.admin);
  assert.deepEqual(consent, { mode: 'byo', decision: 'granted', provider: 'anthropic', by: 'other', at: new Date(consent.at).toISOString() });
  await f.settings.saveKey(f.admin, { key: randomBytes(32).toString('hex') });
  await f.restart();
  const admin = await f.login();
  const settings = new HostedAISettings(f.metadata, f.key, stub, f.meter);
  assert.deepEqual((await settings.summary(admin)).consent, consent);
  // Even a managed config restored independently of its decision cannot reuse the BYO grant.
  const key = { kind: 'ai-config', id: 'provider' };
  const saved = await f.metadata.get(admin, key);
  await f.metadata.put(admin, key, managed, saved.version);
  await assert.rejects(settings.complete(admin, input), denied('AI_CONSENT_REQUIRED'));
  assert.equal(f.adapter.mock.callCount(), 0);
  assert.equal(f.meter.commit.mock.callCount(), 0);
});

test('#512 only admins can decline via settings, without enabling AI or supplying an actor', async t => {
  // Drain the server before closing its metadata database.
  const cleanup = [], owner = { after: fn => cleanup.push(fn) };
  t.after(async () => { for (const fn of cleanup.reverse()) await fn(); });
  const f = await h8Fixture(owner);
  await initializeUsage(f.db);
  f.env = { ...f.env, ...referenceEnv, ...stub, OPENSIGHT_ENTITLEMENTS: JSON.stringify({
    defaults: { apiCalls: 100, computeAttempts: 5, storageBytes: 100000, aiCallsPerMonth: 10 }, tenants: {},
  }) };
  const metadata = new TenantMetadata(f.db, f.db);
  const admin = await metadata.authenticate(null, async () => ({ namespaceId: 'two', userId: 'admin' }));
  await metadata.put(admin, { kind: 'user', id: 'admin' }, { name: 'Member', role: 'author_ai' }, 1);
  const { request } = await serveH8(owner, f);
  const api = (body, authorization = 'one', path = '/api/admin/ai') =>
    request(path, { method: body === undefined ? 'GET' : 'POST', headers: { authorization }, body });
  for (const body of [decline, managed]) assert.equal((await api(body, 'two')).body.errorCode, 'SECURITY_ADMIN_REQUIRED');
  for (const body of [{ ...decline, by: 'other' }, { ...decline, at: 'yesterday' }, { ...decline, ...managed },
    { consent: 'maybe' }, { consent: 'granted', ...managed }, { mode: ['managed'] }]) assert.equal((await api(body)).status, 400);
  assert.equal((await api()).body.consent, null);
  const testConnection = () => api({}, 'one', '/api/admin/ai/test');
  assert.equal((await testConnection()).body.errorCode, 'AI_CONSENT_REQUIRED');
  const result = await api(decline);
  assert.equal(result.status, 200);
  assert.equal(result.body.consent.by, 'admin');
  assert.equal(result.body.consent.decision, 'declined');
  assert.deepEqual((await api()).body.consent, result.body.consent);
  assert.equal((await testConnection()).body.errorCode, 'AI_CONSENT_DECLINED');
  const status = (await api(undefined, 'one', '/api/o/status')).body;
  assert.equal(status.configured, false);
  assert.equal('consent' in status, false);
  // #567: an unchanged managed re-save over HTTP keeps the decline too.
  const resaved = (await api(managed)).body;
  assert.equal(resaved.configured, false);
  assert.equal(resaved.consent.decision, 'declined');
  assert.equal((await api({ consent: 'granted' })).body.configured, true);
  assert.equal((await testConnection()).status, 200);
  await api({ mode: 'off' });
  const off = (await api(decline)).body;
  assert.equal(off.mode, 'off');
  assert.equal(off.configured, false);
  assert.equal(off.consent.decision, 'declined');
});
