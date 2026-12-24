import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { fixture, prepared, request } from './embed-full-app-helpers.mjs';
import { assetDefinition } from './embed-content-helpers.mjs';
import { HostedAIReceipts, initializeAiAnswerReceipts } from '../dist/hosted-ai-receipts.js';
import { HostedAISettings } from '../dist/hosted-ai-settings.js';
import { dispatchRuntimeRequest } from '../dist/runtime-http-bridge.js';
import { adaptGatewayRequest } from '../dist/runtime-ingress.js';
import { event, runtimeEnv } from './runtime-helpers.mjs';

test('full-app denied assets stay denied to authors through route and direct definition bypasses', async t => {
  const f = await fixture(t), c = await f.context();
  const reader = await f.metadata.get(c, { kind: 'user', id: f.reader.identity.userId });
  await f.metadata.put(c, { kind: 'user', id: reader.id }, { ...reader.body, role: 'author' }, reader.version);
  const asset = await f.metadata.get(await f.context(), { kind: 'analysis', id: 'analysis' });
  await f.metadata.put(await f.context(), { kind: 'analysis', id: asset.id }, { ...asset.body, grants: [{ principal: { type: 'user', id: f.identity.userId }, role: 'co-owner' }] }, asset.version);
  const author = await f.open('/data', { UserArn: f.arn('user', reader.id) });
  for (const path of ['/analysis/analysis', '/api/v1/analyses/analysis']) assert.equal((await author.app(path)).body.errorCode, 'RESOURCE_NOT_FOUND');
  assert.equal((await author.app('/route', 'POST', { path: '/analyses/author/analysis' })).body.errorCode, 'RESOURCE_NOT_FOUND');
  assert.equal((await author.app('/api/v1/analyses/analysis', 'PUT', {}, { 'if-match': '"2"' })).body.errorCode, 'RESOURCE_NOT_FOUND');
  const fixed = await f.issue({ ExperienceConfiguration: { QuickSightConsole: {} } }), credential = await f.redeem(fixed);
  assert.equal((await f.call(`/api/embed/sessions/${fixed.sessionId}/app/session`, 'GET', undefined, `Embed ${credential.credential}`)).body.errorCode, 'EMBED_SCOPE_DENIED');
});

test('full-app published queries preserve source and dataset RLS intersection and CLS denial', async t => {
  const f = await fixture(t);
  await f.metadata.put(await f.context(), { kind: 'policy', id: 'dataset-policy' }, { datasetId: 'dataset', dataSetArn: 'urn:opensight:dataset', rowLevel: true,
    rowRules: [{ id: 'east', principals: [{ type: 'user', id: f.identity.userId }], predicate: { column: 'region', operator: 'eq', value: 'east' } }], protectedColumns: ['private'], columnGrants: [] });
  const published = await f.call('/api/v1/analyses/analysis/publish', 'POST', {}, `Bearer ${(await f.login()).token}`, { 'if-match': '"1"' });
  assert.equal(published.status, 201, JSON.stringify(published.body));
  const id = published.body.DashboardId, active = await f.open(`/dashboards/${id}`);
  const rows = await active.app(`/api/v1/dashboards/${id}/versions/1/visuals/total/query`, 'POST', { controlValues: {} });
  assert.equal(rows.status, 200, JSON.stringify(rows.body)); assert.deepEqual(rows.body.rows, [{ amount: 40 }]);
  const analysis = await active.app('/analysis/analysis');
  assert.equal(analysis.status, 200, JSON.stringify(analysis.body));
  assert.equal(analysis.body.schemas.data.columns.some(c => c.name === 'private'), false);
  const definition = structuredClone(analysis.body.definition);
  definition.sheets[0].visuals[0].kpiVisual.chartConfiguration.fieldWells.values[0].numericalMeasureField.column.columnName = 'private';
  const denied = await active.app('/api/v1/analyses/analysis', 'PUT', { name: 'Denied column', definition, datasetBindings: analysis.body.datasetBindings }, { 'if-match': `"${analysis.body.version}"` });
  // #411: a denied column is indistinguishable from a missing one on save —
  // the unified UNRESOLVED_BINDING code is the CLS denial, not a leak.
  assert.equal(denied.body.errorCode, 'UNRESOLVED_BINDING');
  const missingDefinition = structuredClone(definition);
  missingDefinition.sheets[0].visuals[0].kpiVisual.chartConfiguration.fieldWells.values[0].numericalMeasureField.column.columnName = 'missing';
  const missing = await active.app('/api/v1/analyses/analysis', 'PUT', { name: 'Missing column', definition: missingDefinition, datasetBindings: analysis.body.datasetBindings }, { 'if-match': `"${analysis.body.version}"` });
  assert.equal(missing.body.errorCode, denied.body.errorCode);
});

test('full-app AI Assistant configured landing rechecks configuration without any provider calls', async t => {
  const f = await fixture(t);
  const settings = new HostedAISettings(f.metadata, f.hostedConfig.encryptionKey.toString('base64'), {});
  await settings.save(await f.context(), { provider: 'openai', model: 'synthetic-model' });
  await settings.saveKey(await f.context(), { key: 'synthetic-test-only-not-a-credential' });
  const active = await f.open('/ask-o');
  assert.equal((await active.app('/route', 'POST', { path: '/ask-o' })).status, 200);
  assert.equal((await active.app('/api/o/status')).body.configured, true);
  await settings.save(await f.context(), { mode: 'off' });
  assert.equal((await active.app('/route', 'POST', { path: '/ask-o' })).body.errorCode, 'EMBED_SESSION_REVOKED');
});

const regionTags = { Status: 'ENABLED', TagRules: [{ TagKey: 'region', ColumnName: 'region' }] };
const regionSession = (f, region) => f.open('/data', { SessionTags: [{ Key: 'region', Value: region }] });
const total = { dimensions: [], measures: [{ fieldId: 'amount', columnName: 'amount', aggregation: 'SUM' }], filters: [] };
const westRows = [{ region: 'west', amount: 20, private: 'b' }];
function denied(response, code = 'EMBED_TAG_CONFIGURATION_REQUIRED') {
  assert.equal(response.status, 403, JSON.stringify(response.body));
  assert.equal(response.body.errorCode, code);
}

test('#338 full-app queries and retries use the signed attributes for this session', async t => {
  const f = await fixture(t); const { pipeline } = await prepared(f, regionTags);
  const api = `Bearer ${(await f.login()).token}`;
  const published = await f.call('/api/v1/analyses/analysis/publish', 'POST', {}, api, { 'if-match': '"1"' });
  assert.equal(published.status, 201);
  const path = `/api/v1/dashboards/${published.body.DashboardId}/versions/1/visuals/total/query`;
  const headers = { 'idempotency-key': 'same-request' };
  const query = frame => frame.app(path, 'POST', {}, headers);
  const none = await f.open(), west = await regionSession(f, 'west');
  assert.deepEqual((await query(none)).body.rows, [{ amount: 60 }]);
  const initial = await query(west); assert.equal(initial.status, 200, JSON.stringify(initial.body));
  assert.deepEqual(initial.body.rows, [{ amount: 20 }]);
  const replay = await query(west); assert.equal(replay.headers['idempotent-replayed'], 'true');
  assert.deepEqual(replay.body.rows, initial.body.rows);
  assert.deepEqual((await query(none)).body.rows, [{ amount: 60 }]);
  for (const id of [f.source.id, pipeline.input]) denied(await west.app(`/api/sources/${id}/rows`, 'POST', {}));
  assert.equal((await west.app('/api/sources')).body.find(s => s.id === f.source.id).available, false);
  const catalog = await west.app('/api/prep-datasets');
  assert.deepEqual(catalog.body.unavailable, []);
  assert.equal(catalog.body.datasets[0].resource.dataSetId, 'prepared');
  const preparedRows = await west.app('/api/datasets/prepared/rows');
  assert.equal(preparedRows.status, 200, JSON.stringify(preparedRows.body));
  assert.deepEqual(preparedRows.body.rows, westRows);
  assert.equal(preparedRows.body.rowCount, 1);
  assert.deepEqual((await west.app('/api/datasets/prepared/query', 'POST', total)).body.rows, [{ amount: 20 }]);
  assert.deepEqual((await none.app('/api/datasets/prepared/query', 'POST', total)).body.rows, [{ amount: 60 }]);

  // The durable AI retry store also serves replies without rerunning the original query.
  await initializeAiAnswerReceipts(f.db);
  const receipts = new HostedAIReceipts(f.db);
  const retry = async (frame, run) => {
    const { context } = await f.sessions.verify(frame.issued.sessionId, frame.auth.slice(6));
    return receipts.run(context, '/api/o/generate', 'same-request', 'fingerprint', run);
  };
  const revisions = await f.metadata.revisions(await f.context());
  for (const [frame, amount] of [[none, 60], [west, 20]]) {
    await retry(frame, async attempt => {
      assert.equal(attempt.receipt, undefined);
      await attempt.pending({ amount }, 1, false, revisions); await attempt.committed();
    });
    await retry(frame, async attempt => assert.deepEqual(attempt.receipt.answer, { amount }));
  }
});

test('full-app shell loads the real app with nonce CSP and fits the gateway envelope using gzip', async t => {
  const f = await fixture(t), issued = await f.issue(request('/data'));
  const get = path => {
    const input = event(path);
    delete input.headers.authorization;
    input.headers['accept-encoding'] = 'gzip, deflate, br';
    return dispatchRuntimeRequest(f.server, adaptGatewayRequest(input, runtimeEnv()), new AbortController().signal);
  };
  const response = await get(new URL(issued.EmbedUrl).pathname);
  assert.equal(response.statusCode, 200); assert.equal(response.headers['content-encoding'], 'gzip');
  assert.ok(Buffer.byteLength(JSON.stringify(response)) < 2 * 1024 * 1024);
  const html = gunzipSync(Buffer.from(response.body, 'base64')).toString();
  assert.match(html, /fullApp/); assert.match(html, /"landingRoute":"\/data"/);
  const entry = /<script type="module"[^>]* src="([^"]+)"><\/script>/.exec(html)[1];
  const script = await get(entry);
  assert.equal(script.statusCode, 200); assert.equal(script.headers['content-encoding'], 'gzip');
  assert.match(gunzipSync(Buffer.from(script.body, 'base64')).toString(), /import/);
  assert.match(response.headers['content-security-policy'], /frame-ancestors https:\/\/product.example/);
  assert.ok(!html.includes(new URL(issued.EmbedUrl).hash.slice(11))); assert.equal(response.cookies, undefined);
});

test('hidden authoring leaves direct analysis writes subject to the member grant', async t => {
  const f = await fixture(t), hidden = { actions: { authoring: 'hidden' } };
  const subject = { UserArn: f.arn('user', f.reader.identity.userId) };
  for (const authoring of ['visible', 'disabled']) {
    const response = await f.call('/api/embedding/sessions', 'POST', {
      ...request('/dashboards'), ...subject, Surface: { actions: { authoring } },
    }, `Bearer ${(await f.login()).token}`);
    assert.equal(response.status, 403);
    assert.equal(response.body.errorCode, 'EMBED_SURFACE_DENIED');
  }
  const author = await f.open('/dashboards', { Surface: hidden });
  const reader = await f.open('/dashboards', { Surface: hidden, ...subject });
  const current = await author.app('/analysis/analysis');
  assert.equal(current.status, 200);
  const change = { name: 'Updated through the API', definition: current.body.definition, datasetBindings: current.body.datasetBindings };
  const headers = { 'if-match': `"${current.body.version}"` };
  const denied = await reader.app('/api/v1/analyses/analysis', 'PUT', change, headers);
  assert.equal(denied.status, 403); assert.equal(denied.body.errorCode, 'EMBED_AUTHOR_REQUIRED');
  const saved = await author.app('/api/v1/analyses/analysis', 'PUT', change, headers);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal((await author.app('/analysis/analysis')).body.name, change.name);
});

test('explicit full-app question controls require the AI capability and a configured provider', async t => {
  const f = await fixture(t);
  for (const [user, code] of [[{}, 'AI_NOT_CONFIGURED'], [{ UserArn: f.arn('user', f.reader.identity.userId) }, 'EMBED_SURFACE_DENIED']]) {
    const result = await f.call('/api/embedding/sessions', 'POST', { ...request('/data'), ...user,
      Surface: { actions: { question: 'disabled' } } }, `Bearer ${(await f.login()).token}`);
    assert.equal(result.body.errorCode, code);
  }
});

test('#502 claimed reads require usable rules on every output, untagged reads and authoring gates stay intact', async t => {
  const f = await fixture(t), { prep, pipeline } = await prepared(f);
  const save = async (id, tags, p = pipeline) => prep.save(await f.context(), id, {
    name: id, pipeline: p, expectedVersion: 0, RowLevelPermissionTagConfiguration: tags,
  });
  await save('both', { ...regionTags, TagRules: [...regionTags.TagRules, { TagKey: 'account', ColumnName: 'private' }] });
  await save('tagged', regionTags);
  const child = { version: 1, input: { dataset: 'tagged' }, steps: [] };
  await save('same', regionTags, child);
  await save('different', { ...regionTags, TagRules: [{ TagKey: 'region', ColumnName: 'private' }] }, child);
  await save('transformed', regionTags, { ...child, steps: [{ id: 'select', kind: 'select', config: { columns: ['region'] } }] });
  // Simulate an older stored resource whose unused OR branch names a missing column.
  const key = { kind: 'prepared-dataset', id: 'missing', ownerId: f.identity.userId };
  const stored = await f.metadata.get(await f.context(), { ...key, id: 'tagged' });
  await f.metadata.put(await f.context(), key, { ...stored.body, resource: { ...stored.body.resource, dataSetId: 'missing',
    RowLevelPermissionTagConfiguration: { Status: 'ENABLED', TagRules: [...regionTags.TagRules, { TagKey: 'other', ColumnName: 'absent' }], TagRuleConfigurations: [['region'], ['other']] } } });

  const west = await regionSession(f, 'west'), none = await f.open();
  const unavailable = (await west.app('/api/prep-datasets')).body.unavailable;
  for (const id of ['prepared', 'both', 'different', 'transformed', 'missing']) {
    const code = id === 'both' ? 'ROW_ACCESS_DENIED' : 'EMBED_TAG_CONFIGURATION_REQUIRED';
    assert.equal(unavailable.find(d => d.id === id)?.errorCode, code, id);
    denied(await west.app(`/api/datasets/${id}/rows`), code);
    denied(await west.app(`/api/datasets/${id}/query`, 'POST', total), code);
    denied(await west.app(`/api/datasets/${id}/prep`), code);
  }
  assert.deepEqual((await west.app('/api/datasets/same/rows')).body.rows, westRows);
  assert.equal((await none.app('/api/datasets/both/rows')).body.rowCount, 3);
  const unknown = await f.open('/data', { SessionTags: [{ Key: 'region', Value: 'west' }, { Key: 'extra', Value: 'x' }] });
  denied(await unknown.app('/api/datasets/tagged/rows'));
  denied(await west.app('/api/datasets/tagged/prep/preview', 'POST', {}));
  denied(await west.app('/api/datasets/tagged/prep', 'PUT', { name: 'Overwrite', pipeline, expectedVersion: 1 }));
  denied(await west.app('/api/datasets/tagged/refresh', 'POST', {}));
  denied(await west.app('/api/datasets/tagged/download', 'POST', { format: 'csv' }), 'EMBED_SCOPE_DENIED');
});

test('#502 tags bind renamed prepared columns and use the live OR groups, multi-value delimiter and match-all rules', async t => {
  const f = await fixture(t), { prep, pipeline } = await prepared(f);
  await prep.save(await f.context(), 'renamed', { name: 'Regional', expectedVersion: 0,
    pipeline: { ...pipeline, steps: [{ id: 'rename', kind: 'rename', config: { column: 'region', name: 'area' } }] },
    RowLevelPermissionTagConfiguration: { Status: 'ENABLED', TagRules: [
      { TagKey: 'region', ColumnName: 'area', TagMultiValueDelimiter: '|', MatchAllValue: '*' },
      { TagKey: 'account', ColumnName: 'private' },
    ], TagRuleConfigurations: [['region'], ['account']] },
  });
  for (const [value, amount] of [['west|north', 20], ['*', 60]]) {
    const frame = await regionSession(f, value);
    assert.deepEqual((await frame.app('/api/datasets/renamed/query', 'POST', total)).body.rows, [{ amount }]);
  }
  const both = await f.open('/data', { SessionTags: [{ Key: 'region', Value: 'west' }, { Key: 'account', Value: 'a' }] });
  assert.deepEqual((await both.app('/api/datasets/renamed/query', 'POST', total)).body.rows, [{ amount: 30 }]);
});

async function publishPrepared(f, revisionMode) {
  const id = `by-region-${revisionMode}`;
  await f.metadata.put(await f.context(), { kind: 'analysis', id }, {
    definition: assetDefinition('analysis', id), folderId: null,
    datasets: [{ kind: 'prepared-dataset', id: 'prepared', ownerId: f.identity.userId }],
  });
  const published = await f.call(`/api/v1/analyses/${id}/publish`, 'POST', { revisionMode },
    `Bearer ${(await f.login()).token}`, { 'if-match': '"1"' });
  assert.equal(published.status, 201, JSON.stringify(published.body));
  assert.equal(published.body.RevisionMode, revisionMode);
  return `/api/v1/dashboards/${published.body.DashboardId}`;
}

test('#502 pinned prepared visuals intersect reader grants and current output rules, including idempotent retries', async t => {
  const f = await fixture(t), { prep, pipeline } = await prepared(f, regionTags);
  const path = await publishPrepared(f, 'pinned'), reader = f.reader.identity.userId;
  const put = async (suffix, version, body) => {
    const response = await f.call(path + suffix, 'PUT', body, `Bearer ${(await f.login()).token}`, { 'if-match': `"${version}"` });
    assert.equal(response.status, 200, JSON.stringify(response.body));
  };
  await put(`/shares/user/${reader}`, 1, { role: 'viewer' });
  await put(`/versions/1/input-grants/user/${reader}`, 2, { inputs: [{ sourceId: pipeline.input, columns: ['region', 'amount'],
    predicate: { column: 'amount', operator: 'lt', value: 30 } }] });
  const visual = frame => frame.app(`${path}/versions/1/visuals/total/query`, 'POST', {}, { 'idempotency-key': 'same-visual' });
  const view = region => f.open('/dashboards', { UserArn: f.arn('user', reader), SessionTags: [{ Key: 'region', Value: region }] });
  const west = await view('west'), east = await view('east');
  for (const [frame, amount] of [[west, 20], [east, 10], [await f.open(), 60], [await regionSession(f, 'east'), 40]]) {
    const response = await visual(frame);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body.rows, [{ amount }]);
    assert.equal(response.headers['idempotent-replayed'], undefined);
  }
  const replay = await visual(west);
  assert.equal(replay.headers['idempotent-replayed'], 'true');
  assert.deepEqual(replay.body.rows, [{ amount: 20 }]);
  // Pinning preserves the reviewed pipeline, never a superseded permission.
  await prep.save(await f.context(), 'prepared', { name: 'Tighter', pipeline, expectedVersion: 1,
    RowLevelPermissionTagConfiguration: { Status: 'ENABLED', TagRules: [...regionTags.TagRules, { TagKey: 'account', ColumnName: 'private' }] } });
  denied(await visual(await view('west')), 'ROW_ACCESS_DENIED');
});

for (const mode of ['BLAZE', 'STORED']) test(`#502 one ${mode} output serves west 20, east 40, then untagged 60 on rows, queries and latest visuals`, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'opensight-502-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const f = await fixture(t, { OPENSIGHT_STORED_TABLES_PATH: directory });
  await prepared(f, regionTags);
  const path = '/api/datasets/prepared';
  const configure = await f.call(`${path}/execution`, 'PUT', { mode, intervalMinutes: null, expectedVersion: 1 }, `Bearer ${(await f.login()).token}`);
  assert.equal(configure.status, 200, JSON.stringify(configure.body));
  const dashboard = await publishPrepared(f, 'latest');
  const built = await f.call(`${path}/${mode === 'BLAZE' ? 'refresh' : 'publish'}`, 'POST', {}, `Bearer ${(await f.login()).token}`);
  assert.equal(built.status, 200, JSON.stringify(built.body));
  const west = await regionSession(f, 'west'), east = await regionSession(f, 'east'), none = await f.open();
  if (mode === 'STORED') {
    const original = (await none.app(`${path}/prep`)).body;
    assert.ok(original.materialization.sample);
    assert.equal(original.execution.rowCount, 3);
    for (const summary of [(await west.app(`${path}/prep`)).body, (await west.app('/api/prep-datasets')).body.datasets[0]]) {
      assert.equal(summary.materialization, undefined);
      assert.equal(summary.execution.rowCount, null);
      assert.equal(summary.execution.downloadsEnabled, false);
    }
    denied(await west.app(`${path}/download`, 'POST', { format: 'csv' }), 'EMBED_SCOPE_DENIED');
  }
  for (const [frame, values, amount] of [[west, [20], 20], [east, [10, 30], 40], [none, [10, 20, 30], 60]]) {
    const rows = await frame.app(`${path}/rows`);
    assert.equal(rows.status, 200, JSON.stringify(rows.body));
    assert.deepEqual(rows.body.rows.map(r => r.amount), values);
    assert.equal(rows.body.rowCount, values.length);
    assert.equal(rows.body.truncated, false);
    const query = await frame.app(`${path}/query`, 'POST', total);
    assert.equal(query.status, 200, JSON.stringify(query.body));
    assert.deepEqual(query.body.rows, [{ amount }]);
    const visual = await frame.app(`${dashboard}/versions/1/visuals/total/query`, 'POST', {}, { 'idempotency-key': 'cached-total' });
    assert.equal(visual.status, 200, JSON.stringify(visual.body));
    assert.deepEqual(visual.body.rows, [{ amount }]);
  }
});
