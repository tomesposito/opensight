import test from 'node:test';
import assert from 'node:assert/strict';
import { convertDefinition } from '@opensight/web/analysis';
import { sessionFixture, request } from './embed-session-helpers.mjs';
import { readerMember, interactiveDefinition, assetDefinition } from './embed-content-helpers.mjs';
import { httpStack } from './embed-http-helpers.mjs';
import { budgetConfig } from './budget-helpers.mjs';
import { policy } from './source-helpers.mjs';
import { TenantBudgets } from '../dist/budgets.js';
import { insertResource } from '../dist/metadata-resources.js';
import { HostedSources, fileUploadResources } from '../dist/hosted-sources.js';
import { EmbedContent } from '../dist/embed-content.js';
import { EmbedSources } from '../dist/embed-sources.js';
import { JobStore } from '../dist/job-store.js';
import { JobRunner } from '../dist/job-runner.js';
import { StubMailTransport, MailError } from '../dist/mail.js';
import { schedule } from './job-helpers.mjs';
import { JobRenderer } from '../dist/job-renderer.js';
import { HostedData } from '../dist/hosted-data.js';
import { HostedDataRoutes } from '../dist/hosted-data-routes.js';
import { HostedDashboards } from '../dist/hosted-dashboards.js';
import { dashboardVersion, changeDashboard, describeDashboard } from '../dist/dashboard-model.js';

const dashboard = { kind: 'dashboard', id: 'dashboard' };
const visual = { DashboardVisual: { InitialDashboardVisualId: { DashboardId: 'dashboard', SheetId: 'sheet', VisualId: 'total' } } };
const binding = { kind: 'prepared-dataset', id: 'sales' };
const columns = [{ name: 'region', type: 'STRING' }, { name: 'amount', type: 'INTEGER' }, { name: 'day', type: 'DATETIME' }];
const rows = [['east', 10, '2026-10-01'], ['west', 20, '2026-10-02'], ['east', 30, '2026-10-02']];
const recipes = [
  { id: 'orders', version: 1, pipeline: { version: 1, input: 'transactions', steps: [
    { id: 'select', kind: 'select', config: { columns: ['region', 'amount', 'day'] } },
  ] } },
  { id: 'sales', version: 1, pipeline: { version: 1, input: { dataset: 'orders' }, steps: [] } },
];

async function fixture(t, { missing = false, denied = false, pinned = true } = {}) {
  const f = await sessionFixture(t), reader = await readerMember(f), userId = reader.identity.userId;
  const key = f.hostedConfig.encryptionKey.toString('base64'), sources = new HostedSources(f.metadata, key, []);
  const budgets = new TenantBudgets(budgetConfig, c => f.metadata.assertContext(c));
  t.after(() => budgets.close());
  const data = new HostedData(sources, undefined, budgets), routes = new HostedDataRoutes(data);
  // Trusted provisioning gives the reader a separate encrypted file without
  // granting authoring privileges. The dashboard grant cannot supply it.
  async function file(context, sourcePolicy) {
    const { edits } = fileUploadResources(context, key, { columns, rows }, '2099-01-01T00:00:00.000Z', sourcePolicy);
    await f.db.transaction(async db => {
      for (const edit of edits) {
        if (edit.key.kind === 'source') edit.key.id = 'transactions';
        await insertResource(db, context, edit.key, edit.body);
      }
    });
  }
  await file(await f.context(), policy);
  if (!missing) await file(await reader.context(), {
    rowLevel: true, rowRules: [{ id: 'east', principals: [{ type: 'user', id: userId }], predicate: { column: 'region', operator: 'eq', value: 'east' } }],
    protectedColumns: denied ? ['amount'] : [], columnGrants: [],
  });
  for (const { id, pipeline } of recipes) await routes.prep.save(await f.context(), id, { name: id, pipeline, expectedVersion: 0 });
  const source = { id: 'analysis', name: 'Sales', version: 1, definition: convertDefinition(interactiveDefinition().Definition), datasetBindings: { data: binding } };
  const published = changeDashboard(undefined, { kind: 'publish', source, expectedSourceVersion: 1, create: true, dashboardId: dashboard.id,
    revisions: pinned ? { mode: 'pinned', recipes, metrics: [] } : { mode: 'latest' }, publishedAt: new Date(f.clock()).toISOString(), errors: [] }, f.identity.userId);
  const body = { definition: describeDashboard(published), published, folderId: null, datasets: [{ ...binding, ownerId: f.identity.userId }],
    grants: [{ principal: { type: 'user', id: userId }, role: 'viewer' }] };
  await f.metadata.put(await f.context(), dashboard, body);
  const current = await f.embedding.get(await f.context());
  await f.embedding.put(await f.context(), { ...current.config, features: { ...current.config.features, filtering: true, parameterControls: true } }, current.revision);
  const { call } = await httpStack(t, f);
  async function open(extra = {}) {
    const { sessionId, credential } = await f.redeem(await f.issue(request(extra), !!extra.Namespace));
    return (path = 'content', input) => call('/api/embed/sessions/' + sessionId + '/' + path, input ? 'POST' : 'GET', input, 'Embed ' + credential);
  }
  async function inApp(context) {
    data.begin(context);
    const backend = new HostedDashboards(routes, context, async () => {});
    const v = dashboardVersion(await backend.get(dashboard.id));
    return (await backend.query(v, v.wireDefinition, 'total')).rows;
  }
  const content = new EmbedContent(new HostedData(new EmbedSources(f.metadata, key, []), undefined, budgets), routes.prep);
  const jobs = new JobRenderer(data, content);
  return { ...f, reader, data, routes, body, open, inApp, jobs, viewer: { UserArn: f.arn('user', userId) } };
}

function ok(response) {
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body;
}
function refused(response, errorCode, status = 403) {
  assert.equal(response.status, status, JSON.stringify(response.body));
  assert.deepEqual(response.body, { errorCode });
}

test('#468 registered prepared dashboard and visual match the in-app reader (owner 60, east-only reader 40)', async t => {
  const f = await fixture(t);
  for (const [context, extra, total] of [[await f.context(), {}, 60], [await f.reader.context(), f.viewer, 40]]) {
    const expected = await f.inApp(context);
    assert.deepEqual(expected, [{ amount: total }]);
    for (const options of [extra, { ...extra, ExperienceConfiguration: visual }]) {
      const view = ok(await (await f.open(options))());
      assert.equal(view.visuals.length, 1);
      assert.deepEqual(view.visuals[0].rows, expected);
      assert.deepEqual(view.visuals[0].contextColumns, { amount: 'amount' });
      assert.doesNotMatch(JSON.stringify(view), /transactions|opensightPrep|materialization/);
    }
  }
});

test('#468 prepared visual bookmarks and filters replan against reader permissions', async t => {
  const f = await fixture(t), open = await f.open({ ...f.viewer, ExperienceConfiguration: visual });
  const state = { filters: { 'region-filter': ['east'] }, parameters: { Minimum: [25] } };
  const { id } = ok(await open('bookmarks', { name: 'Large', state }));
  const saved = ok(await open('bookmarks/' + id));
  assert.deepEqual(saved.state, state);
  assert.deepEqual(ok(await open('content', saved.state)).visuals[0].rows, [{ amount: 30 }]);
  assert.deepEqual(ok(await open('content', { filters: { 'region-filter': ['west'] } })).visuals[0].rows, [{ amount: null }]);
  const invalid = { filters: { amount: ['west'] } };
  refused(await open('content', invalid), 'EMBED_STATE_INVALID', 422);
  refused(await open('bookmarks', { name: 'Forged', state: invalid }), 'EMBED_STATE_INVALID', 422);
});

test('#468 anonymous and session-tagged fixed embeds cannot read a prepared dashboard or save its state', async t => {
  const f = await fixture(t), SessionTags = [{ Key: 'region', Value: 'east' }];
  for (const [extra, code] of [
    [{ Namespace: 'virtual', AuthorizedResourceArns: [f.arn('dashboard', dashboard.id)], SessionTags }, 'DASHBOARD_ANONYMOUS_UNSUPPORTED'],
    [{ ...f.viewer, SessionTags }, 'EMBED_TAG_CONFIGURATION_REQUIRED'],
  ]) {
    const open = await f.open(extra);
    refused(await open(), code);
    refused(await open('bookmarks', { name: 'All', state: { filters: {} } }), code);
  }
});

test('#468 Q has no prepared topic and console save cannot replace a prepared link with a same-ID dataset', async t => {
  const f = await fixture(t);
  const q = await f.open({ ExperienceConfiguration: { QSearchBar: { InitialTopicId: 'sales' } } });
  refused(await q(), 'RESOURCE_NOT_FOUND', 404);
  const definition = assetDefinition('analysis'), key = { kind: 'analysis', id: 'analysis' };
  await f.metadata.put(await f.context(), { kind: 'dataset', id: 'sales' }, {
    definition: { DataSet: { DataSetId: 'sales' } }, sources: [{ kind: 'source', id: 'transactions', ownerId: f.identity.userId }],
  });
  await f.metadata.put(await f.context(), key, { definition, folderId: null, datasets: f.body.datasets });
  const consoleSession = await f.open({ ExperienceConfiguration: { QuickSightConsole: { InitialPath: '/start/analyses/analysis' } } });
  refused(await consoleSession(), 'EMBED_DATASET_UNSUPPORTED', 422);
  refused(await consoleSession('save', { analysisId: 'analysis', definition, datasetId: 'sales', expectedVersion: 1 }), 'EMBED_DATASET_UNSUPPORTED', 422);
  assert.deepEqual((await f.metadata.get(await f.context(), key)).body.datasets, f.body.datasets);
});

const now = new Date('2026-10-03T12:00:00Z');
const report = { kind: 'report', dashboardId: dashboard.id };
const alert = { kind: 'alert', dashboardId: dashboard.id, datasetId: binding.id, visualId: 'total', fieldId: 'amount',
  dimensions: {}, condition: { kind: 'above', threshold: 50 } };
const change = columnName => ({ kind: 'percent-change', comparison: 'above', threshold: 100, period: { unit: 'day', columnName } });

test('#468 scheduled report HTML matches the in-app reader (owner 60, east-only reader 40)', async t => {
  const f = await fixture(t);
  // The publication pins the reviewed recipe, even after the author changes it.
  await f.routes.prep.save(await f.context(), 'orders', { name: 'Replacement', expectedVersion: 1,
    pipeline: { version: 1, input: 'transactions', steps: [{ id: 'west', kind: 'filter', config: { filters: [{ columnName: 'region', value: 'west' }] } }] } });
  for (const [context, total] of [[await f.context(), 60], [await f.reader.context(), 40]]) {
    assert.deepEqual(await f.inApp(context), [{ amount: total }]);
    f.jobs.begin(context, async () => {});
    const { html } = await f.jobs.render(context, report, now);
    await f.jobs.verifyDelivery(context);
    assert.match(html, new RegExp('>' + total + '<'));
    assert.doesNotMatch(html, total === 40 ? />60</ : />40</);
  }
  assert.deepEqual(ok(await (await f.open(f.viewer))()).visuals[0].rows, [{ amount: 40 }]);
});

test('#468 prepared alert plans deny invalid dataset, visual, measure, dimension and period before data I/O', async t => {
  const f = await fixture(t), context = await f.reader.context();
  f.data.sources.payload = () => assert.fail('Planning cannot read rows');
  await f.jobs.authorize(context, alert);
  for (const [overrides, code] of [
    [{ datasetId: 'elsewhere' }, 'JOB_DATASET_MISMATCH'],
    [{ visualId: 'unknown' }, 'JOB_VISUAL_UNRESOLVED'],
    [{ fieldId: 'region' }, 'JOB_METRIC_INVALID'],
    [{ dimensions: { region: 'west' } }, 'JOB_METRIC_INVALID'],
    [{ condition: change('unknown') }, 'UNRESOLVED_BINDING'],
    [{ condition: change('amount') }, 'TYPE_MISMATCH'],
  ]) await assert.rejects(f.jobs.authorize(context, { ...alert, ...overrides }), { code });
});

test('#468 prepared alerts trigger independently and compare completed UTC periods under recipient RLS', async t => {
  const f = await fixture(t, { pinned: false }), owner = await f.context(), reader = await f.reader.context();
  const yes = await f.jobs.execute(owner, alert, now), no = await f.jobs.execute(reader, alert, now);
  assert.deepEqual([yes.current, yes.triggered, no.current, no.triggered], [60, true, 40, false]);
  await assert.rejects(f.jobs.render(reader, alert, now), { code: 'JOB_RECIPIENT_NOT_TRIGGERED' });
  const period = { ...alert, condition: change('day') };
  const message = await f.jobs.render(reader, period, now);
  assert.match(message.html, /amount = 30/);
  assert.match(message.html, /Previous: 10; change: 200%/);
  assert.match((await f.jobs.render(owner, period, now)).html, /Previous: 10; change: 400%/);
});

for (const [name, options] of [['missing nested source', { missing: true }], ['denied recipe column', { denied: true }]]) {
  test('#468 ' + name + ' blocks the entire embedded view, report and alert', async t => {
    const f = await fixture(t, options), context = await f.reader.context();
    const denied = { code: 'DASHBOARD_DATASET_ACCESS_DENIED', status: 403 };
    f.data.sources.payload = () => assert.fail('Denied recipe cannot read a payload');
    await assert.rejects(f.inApp(context), denied);
    refused(await (await f.open(f.viewer))(), denied.code);
    await assert.rejects(f.jobs.render(context, report, now), denied);
    await assert.rejects(f.jobs.execute(context, alert, now), denied);
  });
}

test('#468 revocation blocks an open session, fresh rendering and a retry with saved report HTML', async t => {
  const f = await fixture(t), open = await f.open(f.viewer), owner = await f.context();
  assert.deepEqual(ok(await open()).visuals[0].rows, [{ amount: 40 }]);
  const store = new JobStore(f.db, f.metadata, () => new Date(f.clock())), mail = new StubMailTransport();
  const runner = new JobRunner(store, f.jobs, mail);
  await store.put(owner, 'daily', { ...report, recipients: [f.reader.identity.userId], enabled: true, schedule },
    0, (context, spec) => f.jobs.authorize(context, spec));
  await store.enqueue(owner, 'daily');
  await runner.tick();
  assert.equal(mail.messages.length, 1);
  assert.match(mail.messages[0].html, />40</);
  const [receipt] = await store.deliveries(owner, 'daily');
  assert.equal(receipt.state, 'sent');
  assert.equal(receipt.delivery_id, mail.messages[0].dedupeKey);

  const send = mail.send.bind(mail);
  mail.send = async () => { throw new MailError('SMTP_SEND_FAILED'); };
  await store.enqueue(owner, 'daily');
  await runner.tick();
  const [pending] = await f.db.transaction(c => c.query("SELECT message FROM h7_deliveries WHERE state = 'pending'"));
  assert.match(JSON.parse(pending.message).html, />40</);
  mail.send = send;
  await f.metadata.put(owner, dashboard, { ...f.body, grants: [] }, 1);
  refused(await open(), 'EMBED_SESSION_REVOKED', 401);
  refused(await (await f.open(f.viewer))(), 'RESOURCE_NOT_FOUND', 404);
  await assert.rejects(f.jobs.render(await f.reader.context(), report, now), { code: 'RESOURCE_NOT_FOUND' });
  await assert.rejects(f.jobs.execute(await f.reader.context(), alert, now), { code: 'RESOURCE_NOT_FOUND' });
  f.advance(2000);
  await runner.deliver();
  assert.equal(mail.messages.length, 1);
  const cancelled = (await store.deliveries(await f.context(), 'daily')).find(d => d.state === 'cancelled');
  assert.equal(cancelled.error_code, 'JOB_AUTHORIZATION_REVISED');
  assert.deepEqual(await f.db.transaction(c => c.query('SELECT message FROM h7_deliveries WHERE message IS NOT NULL')), []);
});
