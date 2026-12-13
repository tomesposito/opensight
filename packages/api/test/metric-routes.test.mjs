import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { totp } from '../dist/auth-crypto.js';
import { decode32 } from './hosted-helpers.mjs';
import { metricLocal, metricHosted } from './metric-helpers.mjs';
import { upload } from './source-helpers.mjs';
import { insertResource } from '../dist/metadata-resources.js';
const def = { name: 'Net sales', expression: 'sum({revenue})', defaultAggregation: 'SUM', format: { style: 'number', decimalPlaces: 2 }, description: 'Governed sales', synonyms: ['turnover'] };
const at = n => ({ 'If-Match': `"${n}"` });
const good = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body; };
const error = (r, status, code) => { assert.equal(r.status, status, JSON.stringify(r.body)); assert.equal(r.body.errorCode, code); };

async function memberToken(f, role) {
  const email = `${role}@example.test`, password = randomBytes(24).toString('base64');
  await f.provisioning.inviteMember(`metric-${role}`, f.tenant.tenantId, { email, name: role, role });
  const invitation = f.mail.messages.at(-1).html.match(/<code>([^<]+)<\/code>/)[1];
  const enrollment = await f.auth.enroll(invitation, password, 'local'), secret = decode32(enrollment.secret);
  const code = () => totp(secret, Math.floor(f.clock() / 30000));
  await f.auth.accept(invitation, password, code(), 'local'); f.advance();
  await f.renew();
  const token = (await f.auth.login(email, password, code(), f.tenant.tenantId, 'local')).token; f.advance();
  return token;
}

test('metric routes: approval, restart, exact history/export, current publication and retry', async t => {
  const f = await metricLocal(t), dataset = { kind: 'dataset', id: 'sales' };
  const create = { method: 'POST', body: { id: 'net', dataset, definition: def }, headers: { 'Idempotency-Key': 'create' } };
  good(await f.request('/api/v1/metrics', create), 201);
  assert.equal((await f.request('/api/v1/metrics', create)).headers['idempotent-replayed'], 'true');
  error(await f.request('/api/v1/metrics/net/publish', { method: 'POST', body: {}, headers: at(1) }), 403, 'METRIC_PUBLISH_FORBIDDEN');
  assert.deepEqual(good(await f.request('/api/v1/metrics', { user: 'reader' })).items, []);
  good(await f.request('/api/v1/metrics/net/publish', { user: 'admin', method: 'POST', body: {}, headers: at(1) }));
  good(await f.request('/api/v1/metrics/net', { user: 'admin', method: 'PUT', body: { definition: { ...def, expression: 'sum({profit})' } }, headers: at(2) }));
  const reader = good(await f.request('/api/v1/metrics/net', { user: 'reader' }));
  assert.equal(reader.definition.expression, def.expression); assert.equal(reader.published.version, 2);
  error(await f.request('/api/v1/metrics/net/versions', { user: 'reader' }), 403, 'METRIC_HISTORY_FORBIDDEN');
  good(await f.request('/api/v1/metrics/net/publish', { user: 'admin', method: 'POST', body: {}, headers: at(3) }));
  await f.restart();
  const exported = good(await f.request('/api/v1/metrics/net/export', { user: 'admin' }));
  assert.equal(exported.versions.length, 4); assert.equal(exported.audit.length, 4); assert.deepEqual(exported.dataset, dataset);
  assert.equal(good(await f.request('/api/v1/metrics/net/versions', { user: 'admin', headers: { Limit: '2' } })).items.length, 2);
  assert.equal(good(await f.request('/api/v1/datasets/sales/metrics', { headers: { 'Metric-Dataset': JSON.stringify(dataset) } })).items[0].published.expression, 'sum({profit})');
});

test('metric routes: PII-shaped metric names stop discovery for current, published and historical definitions (#370)', async t => {
  const f = await metricLocal(t), dataset = { kind: 'dataset', id: 'sales' }, pii = 'jane.doe@example.com';
  // A PII-shaped name is not blocked on write (only synonyms are, #181), so a
  // stored definition can carry one; discovery must stop it at egress.
  good(await f.request('/api/v1/metrics', { method: 'POST', body: { id: 'legacy', dataset, definition: def } }), 201);
  good(await f.request('/api/v1/metrics/legacy/publish', { user: 'admin', method: 'POST', body: {}, headers: at(1) }));
  good(await f.request('/api/v1/metrics/legacy', { user: 'admin', method: 'PUT', body: { definition: { ...def, name: pii } }, headers: at(2) }));
  good(await f.request('/api/v1/metrics/legacy/publish', { user: 'admin', method: 'POST', body: {}, headers: at(3) }));
  good(await f.request('/api/v1/metrics/legacy', { user: 'admin', method: 'PUT', body: { definition: def }, headers: at(4) }));
  // The editor's current view is clean, but the published definition (v4) is
  // PII-shaped: single get, list, versions and export all stop, with no echo.
  for (const [path, options] of [['/api/v1/metrics/legacy', {}], ['/api/v1/metrics/legacy', { user: 'reader' }], ['/api/v1/metrics', {}],
    ['/api/v1/metrics/legacy/versions', { user: 'admin' }], ['/api/v1/metrics/legacy/export', { user: 'admin' }]]) {
    const stop = await f.request(path, options);
    error(stop, 400, 'AI_FIELD_NAME_PII');
    assert.equal(JSON.stringify(stop.body).includes('jane.doe'), false, path);
  }
  // A metric whose only definition is PII-named stops discovery from creation.
  good(await f.request('/api/v1/metrics', { method: 'POST', body: { id: 'pii-name', dataset, definition: { ...def, name: 'other.person@example.com', expression: 'sum({profit})' } } }), 201);
  const stop = await f.request('/api/v1/metrics/pii-name');
  error(stop, 400, 'AI_FIELD_NAME_PII');
  assert.equal(JSON.stringify(stop.body).includes('other.person'), false);
});

test('metric routes: legacy stored PII synonyms and PII dataset columns stop hosted discovery (#370)', async t => {
  const f = await metricHosted(t);
  const source = good(await f.request('/api/uploads', { method: 'POST', body: upload() }), 201);
  await f.renew();
  good(await f.request('/api/datasets/prepared/prep', { method: 'PUT', body: { name: 'Prepared', pipeline: { version: 1, input: source.id, steps: [] }, expectedVersion: 0 } }));
  const dataset = { kind: 'prepared-dataset', id: 'prepared', ownerId: f.identity.userId };
  good(await f.request('/api/v1/metrics', { method: 'POST', body: { id: 'amount', dataset, definition: { ...def, expression: 'sum({amount})' } } }), 201);
  good(await f.request('/api/v1/metrics/amount/publish', { method: 'POST', body: {}, headers: at(1) }));
  assert.equal(good(await f.request('/api/v1/metrics/amount')).definition.name, def.name);
  // Simulate the #181 legacy record: a PII-shaped synonym stored before live
  // validation existed, on the FIRST version only. Storage validation lets
  // it survive; current discovery (latest + published are clean) still
  // succeeds, while history and export stop without echoing it.
  const context = await f.context(), stored = await f.metadata.get(context, { kind: 'metric', id: 'amount' });
  stored.body.versions[0].definition.synonyms = ['test.person@example.com'];
  await f.metadata.put(context, { kind: 'metric', id: 'amount' }, stored.body, stored.version);
  await f.renew();
  assert.equal(good(await f.request('/api/v1/metrics/amount')).definition.name, def.name);
  assert.equal(good(await f.request('/api/v1/metrics')).items.length, 1);
  for (const path of ['/api/v1/metrics/amount/versions', '/api/v1/metrics/amount/export']) {
    const stop = await f.request(path);
    error(stop, 400, 'AI_FIELD_NAME_PII');
    assert.equal(JSON.stringify(stop.body).includes('test.person'), false, path);
  }
  // A sensitive field reference inside the published definition's expression
  // stops current discovery the same way, even with a clean name/synonyms.
  const again = await f.metadata.get(context, { kind: 'metric', id: 'amount' });
  again.body.versions.at(-1).definition.expression = 'sum({jane.doe@example.com})';
  await f.metadata.put(context, { kind: 'metric', id: 'amount' }, again.body, again.version);
  await f.renew();
  const stop = await f.request('/api/v1/metrics/amount');
  error(stop, 400, 'AI_FIELD_NAME_PII');
  assert.equal(JSON.stringify(stop.body).includes('jane.doe'), false);
});

test('metric routes: a sensitive definition blocks only its own list page and only history reads (#370)', async t => {
  const f = await metricLocal(t), dataset = { kind: 'dataset', id: 'sales' }, pii = 'jane.doe@example.com';
  // Historical-only: v1 carries the PII name; the clean edit is published.
  good(await f.request('/api/v1/metrics', { method: 'POST', body: { id: 'a-historical', dataset, definition: { ...def, name: pii } } }), 201);
  good(await f.request('/api/v1/metrics/a-historical', { method: 'PUT', body: { definition: def }, headers: at(1) }));
  good(await f.request('/api/v1/metrics/a-historical/publish', { user: 'admin', method: 'POST', body: {}, headers: at(2) }));
  assert.equal(good(await f.request('/api/v1/metrics/a-historical')).definition.name, def.name);
  assert.equal(good(await f.request('/api/v1/metrics/a-historical', { user: 'reader' })).definition.name, def.name);
  for (const path of ['/api/v1/metrics/a-historical/versions', '/api/v1/metrics/a-historical/export']) {
    const stop = await f.request(path, { user: 'admin' });
    error(stop, 400, 'AI_FIELD_NAME_PII');
    assert.equal(JSON.stringify(stop.body).includes('jane.doe'), false, path);
  }
  // Page-scoping: the clean metric sorts first, so page 1 returns it even
  // though a later page holds the sensitive metric.
  good(await f.request('/api/v1/metrics', { method: 'POST', body: { id: 'z-current', dataset, definition: { ...def, name: pii, expression: 'sum({profit})' } } }), 201);
  const page1 = good(await f.request('/api/v1/metrics', { headers: { Limit: '1' } }));
  assert.deepEqual(page1.items.map(i => i.id), ['a-historical']);
  const page2 = await f.request('/api/v1/metrics', { headers: { Limit: '1', Cursor: Buffer.from(JSON.stringify({ offset: 1 })).toString('base64') } });
  error(page2, 400, 'AI_FIELD_NAME_PII');
  assert.equal(JSON.stringify(page2.body).includes('jane.doe'), false);
});

test('metric routes: metric-datasets discovery fails an item closed on a PII-shaped column (#370)', async t => {
  const f = await metricHosted(t);
  const pii = 'jane.doe@example.com';
  const source = good(await f.request('/api/uploads', { method: 'POST', body: { ...upload(), base64: Buffer.from(`region,amount,${pii}\neast,10,a\nwest,20,b\n`).toString('base64') } }), 201);
  await f.renew();
  good(await f.request('/api/datasets/prepared/prep', { method: 'PUT', body: { name: 'Prepared', pipeline: { version: 1, input: source.id, steps: [] }, expectedVersion: 0 } }));
  const list = good(await f.request('/api/v1/metric-datasets'));
  const item = list.items.find(i => i.dataset.id === 'prepared');
  assert.equal(item.errorCode, 'AI_FIELD_NAME_PII', JSON.stringify(list));
  assert.deepEqual(item.columns, []); assert.deepEqual(item.calculations, []);
  assert.equal(JSON.stringify(list).includes('jane.doe'), false);
});

test('metric routes: invalid datasets, fields, conflicts, forged authority and stale edits', async t => {
  const f = await metricLocal(t), dataset = { kind: 'dataset', id: 'sales' };
  const create = definition => ({ method: 'POST', body: { id: 'net', dataset, definition } });
  error(await f.request('/api/v1/metrics', { method: 'POST', body: { id: 'net', dataset: { kind: 'dataset', id: 'missing' }, definition: def } }), 404, 'METRIC_DATASET_NOT_FOUND');
  error(await f.request('/api/v1/metrics', create({ ...def, expression: 'sum({not_real})' })), 422, 'METRIC_UNKNOWN_FIELD');
  error(await f.request('/api/v1/metrics', { ...create(def), body: { ...create(def).body, role: 'administrator' } }), 400, 'METADATA_INVALID');
  error(await f.request('/api/v1/metrics', { ...create(def), user: 'reader' }), 403, 'METADATA_WRITE_FORBIDDEN');
  good(await f.request('/api/v1/metrics', create(def)), 201);
  error(await f.request('/api/v1/metrics', { method: 'POST', body: { id: 'second', dataset, definition: { ...def, name: 'NET SALES' } } }), 409, 'METRIC_NAME_CONFLICT');
  error(await f.request('/api/v1/metrics/net', { method: 'PUT', body: { definition: def } }), 428, 'V1_IF_MATCH_REQUIRED');
  error(await f.request('/api/v1/metrics/net', { method: 'PUT', body: { definition: def }, headers: at(0) }), 412, 'ASSET_PRECONDITION_FAILED');
  error(await f.request('/api/v1/metrics/net/publish', { method: 'POST', body: { publishedVersion: 1 }, headers: at(1) }), 400, 'METADATA_INVALID');
});

test('metric routes: hosted prepared schema and dataset owner publishing through existing durable assets', async t => {
  const f = await metricHosted(t);
  const source = good(await f.request('/api/uploads', { method: 'POST', body: upload() }), 201);
  await f.renew(); // Source creation also bumps policy, which must still invalidate H2 sessions.
  good(await f.request('/api/datasets/prepared/prep', { method: 'PUT', body: { name: 'Prepared', pipeline: { version: 1, input: source.id, steps: [] }, expectedVersion: 0 } }));
  const dataset = { kind: 'prepared-dataset', id: 'prepared', ownerId: f.identity.userId };
  good(await f.request('/api/v1/metrics', { method: 'POST', body: { id: 'amount', dataset, definition: { ...def, expression: 'sum({amount})' } } }), 201);
  good(await f.request('/api/v1/metrics/amount/publish', { method: 'POST', body: {}, headers: at(1) }));
  assert.equal((await f.metadata.get(await f.context(), { kind: 'metric', id: 'amount' })).body.publishedVersion, 2);
  error(await f.request('/api/v1/datasets/prepared', { method: 'DELETE', headers: at(1) }), 409, 'DATASET_DELETE_BLOCKED_BY_METRIC');
});

test('metric routes: hosted author and reader sessions survive draft creation, unpublished edits and publication (#170)', async t => {
  const f = await metricHosted(t);
  const source = good(await f.request('/api/uploads', { method: 'POST', body: upload() }), 201);
  await f.renew(); // Source creation also bumps policy, before the metric-session regression begins.
  good(await f.request('/api/datasets/prepared/prep', { method: 'PUT', body: { name: 'Prepared', pipeline: { version: 1, input: source.id, steps: [] }, expectedVersion: 0 } }));
  const dataset = { kind: 'prepared-dataset', id: 'prepared', ownerId: f.identity.userId };
  // Both sessions stay live throughout draft, save, publish and reload.
  const readerToken = await memberToken(f, 'reader');
  assert.deepEqual(good(await f.request('/api/v1/metrics')).items, []);
  assert.deepEqual(good(await f.request('/api/v1/metrics', { token: readerToken })).items, []);
  const definition = { ...def, expression: 'sum({amount})' }, edited = { ...definition, expression: 'sum({amount}) * 2' };
  let revisions = await f.metadata.revisions(await f.context());
  const assertFreshness = async () => {
    const context = await f.context(), current = await f.metadata.revisions(context);
    assert.deepEqual(current, { ...revisions, configuration: revisions.configuration + 1 });
    await assert.rejects(f.metadata.assertRevisions(context, revisions), { code: 'METADATA_REVISED' });
    revisions = current;
  };
  const assertDraftReload = async (version, expected) => {
    const catalog = good(await f.request('/api/v1/metrics'));
    assert.equal(catalog.items.length, 1); assert.equal(catalog.items[0].version, version);
    const metric = good(await f.request('/api/v1/metrics/amount'));
    assert.equal(metric.version, version); assert.equal(metric.state, 'draft');
    assert.equal(metric.publishedVersion, null); assert.deepEqual(metric.definition, expected);
    assert.deepEqual(good(await f.request('/api/v1/metrics', { token: readerToken })).items, []);
    error(await f.request('/api/v1/metrics/amount', { token: readerToken }), 404, 'METRIC_NOT_FOUND');
    await assertFreshness();
  };
  good(await f.request('/api/v1/metrics', { method: 'POST', body: { id: 'amount', dataset, definition } }), 201);
  await assertDraftReload(1, definition);
  good(await f.request('/api/v1/metrics/amount', { method: 'PUT', body: { definition: edited }, headers: at(1) }));
  await assertDraftReload(2, edited);
  good(await f.request('/api/v1/metrics/amount/publish', { method: 'POST', body: {}, headers: at(2) }));
  assert.equal(good(await f.request('/api/v1/metrics')).items[0].publishedVersion, 3);
  assert.deepEqual(good(await f.request('/api/v1/metrics/amount')).definition, edited);
  const published = good(await f.request('/api/v1/metrics/amount', { token: readerToken }));
  assert.equal(published.publishedVersion, 3); assert.equal(published.state, 'published');
  assert.deepEqual(published.definition, edited); assert.deepEqual(published.permissions, { edit: false, publish: false });
  assert.equal(good(await f.request('/api/v1/metrics', { token: readerToken })).items[0].publishedVersion, 3);
  await assertFreshness();
});

test('metrics: explicitly floating dashboard follows latest publication; drafts and request overrides never execute', async t => {
  const f = await metricLocal(t, false), dataset = { kind: 'dataset', id: 'sales' };
  const query = { dimensions: [], measures: [{ fieldId: 'value', columnName: '__metric_net', aggregation: 'SUM' }], filters: [] };
  const create = { method: 'POST', body: { id: 'net', dataset, definition: { ...def, expression: '{revenue}', defaultAggregation: 'AVG' } } };
  good(await f.request('/api/v1/metrics', create), 201);
  error(await f.request('/api/datasets/sales/query', { method: 'POST', body: query }), 422, 'METRIC_NOT_PUBLISHED');
  good(await f.request('/api/v1/metrics/net/publish', { method: 'POST', body: {}, headers: at(1) }));
  assert.equal(good(await f.request('/api/datasets/sales/query', { method: 'POST', body: query })).rows[0].value, 900 / 7);
  error(await f.request('/api/datasets/sales/query', { method: 'POST', body: { ...query, calculatedFields: [{ name: '__metric_net', expression: '1' }] } }), 422, 'METRIC_OVERRIDE_FORBIDDEN');
  const definition = { dataSetIdentifierDeclarations: [{ identifier: 'data', dataSetArn: 'arn:aws:quicksight:us-east-1:123456789012:dataset/renderable-sales' }], calculatedFields: [], sheets: [{ sheetId: 'sheet', name: 'Sheet', visuals: [{ kpiVisual: { visualId: 'kpi', chartConfiguration: { fieldWells: { values: [{ numericalMeasureField: { fieldId: 'value', column: { dataSetIdentifier: 'data', columnName: '__metric_net' }, aggregationFunction: { simpleNumericalAggregation: 'SUM' } } }] } } } }] }] };
  good(await f.request('/api/v1/analyses', { method: 'POST', body: { analysisId: 'governed', name: 'Governed', definition, datasetBindings: { data: dataset } } }), 201);
  const pinned = good(await f.request('/api/v1/analyses/governed/publish', { method: 'POST', headers: at(1), body: {} }), 201);
  const published = good(await f.request('/api/v1/analyses/governed/publish', { method: 'POST', headers: at(1), body: { revisionMode: 'latest' } }), 201);
  const path = `/api/v1/dashboards/${published.DashboardId}/versions/1/visuals/kpi/query`;
  assert.equal(good(await f.request(path, { method: 'POST', body: {} })).rows[0].value, 900 / 7);
  good(await f.request('/api/v1/metrics/net', { method: 'PUT', body: { definition: { ...def, name: 'Renamed revenue', expression: '{revenue} * 2' } }, headers: at(2) }));
  assert.equal(good(await f.request(path, { method: 'POST', body: {} })).rows[0].value, 900 / 7);
  good(await f.request('/api/v1/metrics/net/publish', { method: 'POST', body: {}, headers: at(3) }));
  const old = `/api/v1/dashboards/${pinned.DashboardId}`;
  assert.equal(good(await f.request(`${old}/versions/1/visuals/kpi/query`, { method: 'POST', body: {} })).rows[0].value, 900 / 7);
  assert.equal(good(await f.request(`${old}/question`, { method: 'POST', body: { query } })).rows[0].value, 900 / 7);
  assert.equal(good(await f.request(old)).Metrics[0].version, 2);
  const subscription = '/api/users/reader/subscriptions/review';
  good(await f.request(subscription, { method: 'PUT', body: { dashboardId: pinned.DashboardId, recipients: ['reader@example.test'],
    enabled: false, schedule: { kind: 'interval', minutes: 60, timeZone: 'UTC' } } }));
  assert.equal(good(await f.request(`${subscription}/runs`, { method: 'POST' })).state, 'sent');
  assert.match(f.mail.messages[0].html, />128\.57/);
  assert.equal(good(await f.request(path, { method: 'POST', body: {} })).rows[0].value, 1800);
  assert.equal(good(await f.request(`/api/v1/dashboards/${published.DashboardId}/question`, { method: 'POST', body: { query } })).rows[0].value, 1800);
  assert.equal(good(await f.request(`/api/v1/dashboards/${published.DashboardId}`)).Metrics[0].name, 'Renamed revenue');
  assert.equal(good(await f.request('/api/datasets/sales/query', { method: 'POST', body: query })).rows[0].value, 1800);
  assert.deepEqual(good(await f.request('/api/v1/analyses/governed')).Definition.CalculatedFields, []);
  // The local dashboard also exposes published metrics outside its field wells.
  const pii = 'person@example.test';
  good(await f.request('/api/v1/metrics', { method: 'POST', body: { id: 'other', dataset, definition: { ...def, name: pii, expression: '{profit}', synonyms: [] } } }), 201);
  good(await f.request('/api/v1/metrics/other/publish', { method: 'POST', body: {}, headers: at(1) }));
  const stop = await f.request(`/api/v1/dashboards/${published.DashboardId}`);
  error(stop, 400, 'AI_FIELD_NAME_PII');
  assert.ok(!JSON.stringify(stop.body).includes(pii));
});


test('dashboard questions: PII result aliases and calculated-field dependencies stop with AI_FIELD_NAME_PII (#381)', async t => {
  const f = await metricLocal(t, false), pii = 'jane.doe@example.com';
  const definition = { dataSetIdentifierDeclarations: [{ identifier: 'data', dataSetArn: 'arn:aws:quicksight:us-east-1:123456789012:dataset/renderable-sales' }], calculatedFields: [], sheets: [{ sheetId: 'sheet', name: 'Sheet', visuals: [{ kpiVisual: { visualId: 'kpi', chartConfiguration: { fieldWells: { values: [{ numericalMeasureField: { fieldId: 'value', column: { dataSetIdentifier: 'data', columnName: 'revenue' }, aggregationFunction: { simpleNumericalAggregation: 'SUM' } } }] } } } }] }] };
  good(await f.request('/api/v1/analyses', { method: 'POST', body: { analysisId: 'q381', name: 'Q381', definition, datasetBindings: { data: { kind: 'dataset', id: 'sales' } } } }), 201);
  const published = good(await f.request('/api/v1/analyses/q381/publish', { method: 'POST', headers: at(1), body: {} }), 201);
  const path = `/api/v1/dashboards/${published.DashboardId}/question`;
  const clean = { dimensions: [], measures: [{ fieldId: 'value', columnName: 'revenue', aggregation: 'SUM' }], filters: [] };
  assert.equal(good(await f.request(path, { method: 'POST', body: { query: clean } })).rows[0].value, 900);
  // fieldId becomes the result column name: a sensitive alias stops.
  const aliasStop = await f.request(path, { method: 'POST', body: { query: { ...clean, measures: [{ fieldId: pii, columnName: 'revenue', aggregation: 'SUM' }] } } });
  error(aliasStop, 400, 'AI_FIELD_NAME_PII');
  assert.equal(JSON.stringify(aliasStop.body).includes('jane.doe'), false);
  // A benign calculation name referencing a sensitive field stops.
  const depStop = await f.request(path, { method: 'POST', body: { query: { ...clean,
    calculatedFields: [{ name: 'benign', expression: `{${pii}} * 2` }], measures: [{ fieldId: 'value', columnName: 'benign', aggregation: 'SUM' }] } } });
  error(depStop, 400, 'AI_FIELD_NAME_PII');
  assert.equal(JSON.stringify(depStop.body).includes('jane.doe'), false);
  // Control: sensitive-shaped text only inside a string literal is data,
  // including a brace-delimited reference inside the quotes.
  const literal = await f.request(path, { method: 'POST', body: { query: { ...clean, calculatedFields: [{ name: 'label', expression: `'{${pii}}'` }] } } });
  assert.equal(literal.status, 200, JSON.stringify(literal.body));
  assert.equal(literal.body.rows[0].value, 900);
});

test('dashboard descriptions guard names, legacy synonyms and field references in the published vocabulary (#425)', async t => {
  const f = await metricHosted(t), pii = 'person@example.test';
  const source = good(await f.request('/api/uploads', { method: 'POST', body: upload() }), 201);
  await f.renew();
  good(await f.request('/api/datasets/prepared/prep', { method: 'PUT', body: { name: 'Prepared', pipeline: { version: 1, input: source.id, steps: [] }, expectedVersion: 0 } }));
  const binding = { kind: 'prepared-dataset', id: 'prepared' };
  const definition = { dataSetIdentifierDeclarations: [{ identifier: 'data', dataSetArn: 'urn:synthetic:prepared' }], sheets: [] };
  good(await f.request('/api/v1/analyses', { method: 'POST', body: { analysisId: 'vocab', name: 'Vocabulary', definition, datasetBindings: { data: binding } } }), 201);
  const published = good(await f.request('/api/v1/analyses/vocab/publish', { method: 'POST', headers: at(1), body: {} }), 201);
  const path = `/api/v1/dashboards/${published.DashboardId}`, metric = { ...def, expression: 'sum({amount})' };
  good(await f.request('/api/v1/metrics', { method: 'POST', body: { id: 'net', dataset: { ...binding, ownerId: f.identity.userId }, definition: metric } }), 201);
  good(await f.request('/api/v1/metrics/net/publish', { method: 'POST', body: {}, headers: at(1) }));
  assert.deepEqual(good(await f.request(path)).Metrics, [{ id: 'net', version: 2, ...metric }]);

  const key = { kind: 'metric', id: 'net' };
  for (const field of [{ name: pii }, { synonyms: ['turnover', pii] }, { expression: `sum({${pii}})` }]) {
    const context = await f.context(), stored = await f.metadata.get(context, key);
    stored.body.versions.at(-1).definition = { ...metric, ...field };
    await f.metadata.put(context, key, stored.body, stored.version);
    await f.renew();
    for (const url of [path, `${path}/versions/1`]) {
      const stop = await f.request(url);
      error(stop, 400, 'AI_FIELD_NAME_PII');
      assert.ok(!JSON.stringify(stop.body).includes(pii));
    }
  }
});

test('hosted metric consumers resolve analyses, dashboards, vocabulary and prep without parsing unrelated assets (#172)', async t => {
  const f = await metricHosted(t);
  const source = good(await f.request('/api/uploads', { method: 'POST', body: upload() }), 201);
  await f.renew();
  good(await f.request('/api/datasets/prepared/prep', { method: 'PUT', body: { name: 'Prepared', pipeline: { version: 1, input: source.id, steps: [] }, expectedVersion: 0 } }));
  const dataset = { kind: 'prepared-dataset', id: 'prepared', ownerId: f.identity.userId };
  good(await f.request('/api/v1/metrics', { method: 'POST', body: { id: 'amount', dataset, definition: { ...def, expression: 'sum({amount})' } } }), 201);
  good(await f.request('/api/v1/metrics/amount/publish', { method: 'POST', body: {}, headers: at(1) }));
  const definition = { dataSetIdentifierDeclarations: [{ identifier: 'data', dataSetArn: 'urn:synthetic:prepared' }], calculatedFields: [], sheets: [{ sheetId: 'sheet', name: 'Sheet', visuals: [{ kpiVisual: { visualId: 'kpi', chartConfiguration: { fieldWells: { values: [{ numericalMeasureField: { fieldId: 'value', column: { dataSetIdentifier: 'data', columnName: '__metric_amount' }, aggregationFunction: { simpleNumericalAggregation: 'SUM' } } }] } } } }] }] };
  const body = { analysisId: 'governed', name: 'Governed', definition, datasetBindings: { data: { kind: 'prepared-dataset', id: 'prepared' } } };
  good(await f.request('/api/v1/analyses', { method: 'POST', body }), 201);
  const published = good(await f.request('/api/v1/analyses/governed/publish', { method: 'POST', headers: at(1), body: {} }), 201);
  const context = await f.context();
  await f.db.transaction(c => c.query('INSERT INTO h1_resources VALUES (?,?,?,?,?,?,?)', [context.tenantId, context.namespaceId, 'analysis', '', 'unrelated-broken', 'not JSON', 1]));
  await assert.rejects(f.metadata.assetTransaction(context, false, () => null), SyntaxError);
  good(await f.request('/api/v1/analyses', { method: 'POST', body: { ...body, analysisId: 'another' } }), 201);
  const dashboard = `/api/v1/dashboards/${published.DashboardId}`;
  assert.equal(good(await f.request(dashboard)).Metrics[0].id, 'amount');
  const result = good(await f.request(`${dashboard}/versions/1/visuals/kpi/query`, { method: 'POST', body: {} }));
  assert.equal(result.rows[0].value, 60); assert.equal(result.metrics[0].version, 2);
  const query = { dimensions: [], measures: [{ fieldId: 'value', columnName: '__metric_amount', aggregation: 'SUM' }], filters: [] };
  assert.equal(good(await f.request('/api/datasets/prepared/query', { method: 'POST', body: query })).rows[0].value, 60);
  assert.equal(good(await f.request(`${dashboard}/question`, { method: 'POST', body: { query } })).rows[0].value, 60);
});

test('hosted metric discovery and list never load unrelated assets and paginate stably (#390)', async t => {
  const f = await metricHosted(t);
  const source = good(await f.request('/api/uploads', { method: 'POST', body: upload() }), 201);
  await f.renew();
  good(await f.request('/api/datasets/prepared/prep', { method: 'PUT', body: { name: 'Prepared', pipeline: { version: 1, input: source.id, steps: [] }, expectedVersion: 0 } }));
  const dataset = { kind: 'prepared-dataset', id: 'prepared', ownerId: f.identity.userId };
  good(await f.request('/api/v1/metrics', { method: 'POST', body: { id: 'amount', dataset, definition: { ...def, expression: 'sum({amount})' } } }), 201);
  // A second dataset, cloned from the stored row with an earlier-sorting name,
  // so a one-item first page must return it and only it.
  const context = await f.context();
  const [row] = await f.db.transaction(c => c.query("SELECT * FROM h1_resources WHERE kind = 'prepared-dataset' AND resource_id = 'prepared'"));
  const cloned = JSON.parse(row.body); cloned.resource.name = 'Aardvark';
  await f.db.transaction(c => c.query('INSERT INTO h1_resources VALUES (?,?,?,?,?,?,?)', [row.tenant_id, row.namespace_id, 'prepared-dataset', row.owner_id, 'aardvark', JSON.stringify(cloned), 1]));
  // Unrelated broken rows: the full-catalog transaction parses every one of
  // these and fails; the targeted discovery/list reads must never touch them.
  const insert = (kind, id, owner = '') => f.db.transaction(c => c.query('INSERT INTO h1_resources VALUES (?,?,?,?,?,?,?)', [context.tenantId, context.namespaceId, kind, owner, id, 'not JSON', 1]));
  await insert('analysis', 'unrelated-broken');
  await insert('dashboard', 'unrelated-broken');
  await insert('source', 'unrelated-broken', 'someone-else');
  await insert('source', 'unused-broken', f.identity.userId);
  await assert.rejects(f.metadata.assetTransaction(context, false, () => null), SyntaxError);
  const page1 = good(await f.request('/api/v1/metric-datasets', { headers: { Limit: '1' } }));
  assert.equal(page1.items.length, 1); assert.equal(page1.items[0].dataset.id, 'aardvark'); assert.ok(page1.nextCursor);
  assert.ok(page1.items[0].columns.some(c => c.name === 'amount'));
  const page2 = good(await f.request('/api/v1/metric-datasets', { headers: { Limit: '1', Cursor: page1.nextCursor } }));
  assert.equal(page2.items.length, 1); assert.equal(page2.items[0].dataset.id, 'prepared'); assert.equal(page2.nextCursor, null);
  assert.ok(page2.items[0].columns.some(c => c.name === 'amount'));
  const list = good(await f.request('/api/v1/metrics'));
  assert.deepEqual(list.items.map(m => m.id), ['amount']);
  // Even a broken metric row — another asset's history — cannot block discovery.
  await insert('metric', 'unrelated-broken');
  const discovery = good(await f.request('/api/v1/metric-datasets'));
  assert.deepEqual(discovery.items.map(d => d.dataset.id), ['aardvark', 'prepared']);
});

test('hosted metric list pages from summaries without parsing unreferenced dataset bodies (#434)', async t => {
  const f = await metricHosted(t);
  const source = good(await f.request('/api/uploads', { method: 'POST', body: upload() }), 201);
  await f.renew();
  good(await f.request('/api/datasets/prepared/prep', { method: 'PUT', body: { name: 'Prepared', pipeline: { version: 1, input: source.id, steps: [] }, expectedVersion: 0 } }));
  const dataset = { kind: 'prepared-dataset', id: 'prepared', ownerId: f.identity.userId };
  for (const id of ['b-metric', 'a-metric']) {
    good(await f.request('/api/v1/metrics', { method: 'POST', body: { id, dataset, definition: { ...def, name: id, synonyms: [], expression: 'sum({amount})' } } }), 201);
    good(await f.request(`/api/v1/metrics/${id}/publish`, { method: 'POST', body: {}, headers: at(1) }));
  }
  // The author's own unpublished draft stays visible to the author.
  good(await f.request('/api/v1/metrics', { method: 'POST', body: { id: 'c-draft', dataset, definition: { ...def, name: 'c-draft', synonyms: [], expression: 'sum({amount})' } } }), 201);
  // An unreferenced dataset row with an unparseable body: the pre-#434 list
  // parsed every dataset body in the tenant and failed on this row.
  const context = await f.context();
  await f.db.transaction(c => c.query('INSERT INTO h1_resources VALUES (?,?,?,?,?,?,?)', [context.tenantId, context.namespaceId, 'dataset', '', 'unused-broken', 'not JSON', 1]));
  const page1 = good(await f.request('/api/v1/metrics', { headers: { Limit: '1' } }));
  assert.deepEqual(page1.items.map(m => m.id), ['a-metric']); assert.ok(page1.nextCursor);
  const page2 = good(await f.request('/api/v1/metrics', { headers: { Limit: '2', Cursor: page1.nextCursor } }));
  assert.deepEqual(page2.items.map(m => m.id), ['b-metric', 'c-draft']); assert.equal(page2.nextCursor, null);
  // Another author who cannot publish to the dataset cannot see the draft.
  const otherToken = await memberToken(f, 'author');
  const otherList = good(await f.request('/api/v1/metrics', { token: otherToken }));
  assert.deepEqual(otherList.items.map(m => m.id), ['a-metric', 'b-metric']);
  // The filtered list reports the same totals and the filter's publish rights.
  const filtered = good(await f.request('/api/v1/datasets/prepared/metrics'));
  assert.deepEqual(filtered.items.map(m => m.id), ['a-metric', 'b-metric', 'c-draft']);
  assert.equal(filtered.canCreate, true); assert.equal(filtered.canPublish, true);
  // A metric whose dataset is gone fails the whole unfiltered list, exactly
  // as MetricCatalog.dataset() does on the catalog path.
  const ghost = { dataset: { kind: 'dataset', id: 'missing' }, createdBy: 'author', publishedVersion: 1, versions: [], audit: [] };
  await f.db.transaction(c => c.query('INSERT INTO h1_resources VALUES (?,?,?,?,?,?,?)', [context.tenantId, context.namespaceId, 'metric', '', 'ghost', JSON.stringify(ghost), 1]));
  error(await f.request('/api/v1/metrics'), 404, 'METRIC_DATASET_NOT_FOUND');
});

test('metric dataset catalog exposes real fields for editor drafts and preserves dataset ownership', async t => {
  const f = await metricLocal(t);
  const source = good(await f.request('/api/uploads', { method: 'POST', body: { config: { format: 'csv' }, base64: Buffer.from('amount\n2\n').toString('base64') } }), 201);
  good(await f.request('/api/datasets/prepared/prep', { method: 'PUT', body: { name: 'Prepared', pipeline: { version: 1, input: source.id, steps: [] } } }), 201);
  const peerDatasets = good(await f.request('/api/v1/metric-datasets', { user: 'peer' })).items;
  const choice = peerDatasets.find(d => d.dataset.id === 'prepared');
  assert.equal(choice.owned, false); assert.equal(choice.canPublish, false);
  assert.ok(choice.columns.some(c => c.name === 'amount')); assert.equal(choice.dataset.ownerId, 'author');
  good(await f.request('/api/v1/metrics', { user: 'peer', method: 'POST', body: { id: 'amount', dataset: choice.dataset, definition: { ...def, expression: 'sum({amount})' } } }), 201);
  error(await f.request('/api/v1/metrics/amount/publish', { user: 'peer', method: 'POST', body: {}, headers: at(1) }), 403, 'METRIC_PUBLISH_FORBIDDEN');
  good(await f.request('/api/v1/metrics/amount/publish', { method: 'POST', body: {}, headers: at(1) }));
  assert.equal(good(await f.request('/api/v1/metric-datasets')).items.find(d => d.dataset.id === 'prepared').owned, true);
  error(await f.request('/api/v1/metric-datasets', { user: 'reader' }), 403, 'METADATA_WRITE_FORBIDDEN');
});

test('hosted discovery hides restricted fields and every dependent calculation, including forward references (#424)', async t => {
  const f = await metricHosted(t), token = await memberToken(f, 'author');
  const editor = await f.auth.verify(token), context = await f.context();
  const transforms = [
    ['forecast', '{margin} * 2'], ['margin', '{unit_cost} * 3'], ['unit_cost', '{units}'],
    ['doubled', '{units} * 2'], ['broken', '{missing} + 1'],
  ];
  const definition = { Name: 'Inventory', OutputColumns: ['units', 'unit_cost', 'margin', 'forecast', 'doubled'].map(Name => ({ Name, Type: 'INTEGER' })),
    LogicalTableMap: { inventory: { DataTransforms: [{ CreateColumnsOperation: {
      Columns: transforms.map(([ColumnName, Expression], i) => ({ ColumnId: String(i), ColumnName, Expression })),
    } }] } } };
  await f.db.transaction(async c => {
    await insertResource(c, context, { kind: 'dataset', id: 'inventory' }, { definition: { DataSet: definition }, sources: [] });
    await insertResource(c, context, { kind: 'group', id: 'buyers' }, { name: 'Buyers', userIds: [editor.userId] });
    await insertResource(c, context, { kind: 'policy', id: 'discovery-policy' }, {
      datasetId: 'inventory', dataSetArn: 'urn:inventory', rowLevel: false, rowRules: [], protectedColumns: ['unit_cost'],
      columnGrants: [{ id: 'price', column: 'unit_cost', effect: 'allow', principals: [{ type: 'group', id: 'buyers' }] }],
    });
  });
  const restricted = good(await f.request('/api/v1/metric-datasets'));
  const [item] = restricted.items;
  assert.deepEqual(item.columns.map(c => c.name), ['units', 'doubled']);
  assert.deepEqual(item.calculations.map(c => c.name), ['doubled', 'broken']);
  assert.equal(item.calculations[0].definition.defaultAggregation, 'SUM');
  assert.equal(item.calculations[1].errorCode, 'METRIC_UNKNOWN_FIELD');
  for (const name of ['unit_cost', 'margin', 'forecast']) assert.ok(!JSON.stringify(restricted).includes(name));
  const [allowed] = good(await f.request('/api/v1/metric-datasets', { token })).items;
  assert.deepEqual(allowed.columns.map(c => c.name), definition.OutputColumns.map(c => c.Name));
  assert.deepEqual(allowed.calculations.map(c => c.definition?.name ?? c.errorCode), ['forecast', 'margin', 'unit_cost', 'doubled', 'METRIC_UNKNOWN_FIELD']);
});

test('hosted discovery resolves nested prep sources for the editor and fails a dependent step closed (#424)', async t => {
  const f = await metricHosted(t), source = good(await f.request('/api/uploads', { method: 'POST', body: upload() }), 201);
  await f.renew();
  const save = (id, input, steps) => f.request(`/api/datasets/${id}/prep`, { method: 'PUT', body: { name: id, expectedVersion: 0, pipeline: { version: 1, input, steps } } });
  const calc = (name, expression) => ({ id: name, kind: 'calculate', config: { name, expression } });
  good(await save('base', source.id, []));
  good(await save('nested', { dataset: 'base' }, [calc('label', '{region}')]));
  good(await save('dependent', { dataset: 'base' }, [calc('forecast', '{amount} * 2')]));
  good(await f.request(`/api/sources/${source.id}/bind`, { method: 'POST', body: { expectedVersion: 1, policy: {
    rowLevel: false, rowRules: [], protectedColumns: ['amount'], columnGrants: [
      { id: 'owner', column: 'amount', effect: 'allow', principals: [{ type: 'user', id: f.identity.userId }] },
    ],
  } } }));
  const token = await memberToken(f, 'author');
  const restricted = good(await f.request('/api/v1/metric-datasets', { token }));
  const nested = restricted.items.find(i => i.name === 'nested'), dependent = restricted.items.find(i => i.name === 'dependent');
  assert.equal(nested.owned, false);
  assert.deepEqual(nested.columns.map(c => c.name), ['region', 'private', 'label']);
  assert.deepEqual(nested.calculations.map(c => c.definition.name), ['label']);
  assert.equal(dependent.errorCode, 'PREP_SCHEMA_MISMATCH');
  assert.deepEqual(dependent.columns, []); assert.deepEqual(dependent.calculations, []);
  for (const name of ['amount', 'forecast']) assert.ok(!JSON.stringify(restricted).includes(name));
  const owner = good(await f.request('/api/v1/metric-datasets')).items.find(i => i.name === 'dependent');
  assert.ok(owner.columns.some(c => c.name === 'amount'));
  assert.equal(owner.calculations[0].definition.expression, '{amount} * 2');
});

test('discovery keeps missing or ambiguous policies, row denials and PII failures local to each item (#424)', async t => {
  const f = await metricHosted(t), context = await f.context();
  const pii = 'jane.doe@example.com';
  await f.db.transaction(async c => {
    const add = (kind, id, body) => insertResource(c, context, { kind, id }, body);
    for (const [id, declaration] of [['cls', { ColumnLevelPermissionRules: [] }], ['rls', { RowLevelPermissionDataSet: {} }],
      ['tags', { RowLevelPermissionTagConfiguration: { Status: 'ENABLED' } }], ['duplicate', {}], ['row-denied', {}], ['pii', {}], ['open', {}]]) {
      await add('dataset', id, { sources: [], definition: { ...declaration, OutputColumns: [{ Name: id === 'pii' ? pii : 'units', Type: 'INTEGER' }] } });
    }
    const policy = (datasetId, extra) => ({ datasetId, dataSetArn: `urn:${datasetId}`, rowLevel: false, rowRules: [], ...extra });
    await add('policy', 'first', policy('duplicate'));
    await add('policy', 'second', policy('duplicate'));
    await add('policy', 'rows', policy('row-denied', { rowLevel: true }));
    await add('policy', 'fields', policy('pii', { protectedColumns: [pii] }));
  });
  const page = good(await f.request('/api/v1/metric-datasets'));
  for (const item of page.items) {
    if (item.name === 'open') { assert.deepEqual(item.columns.map(c => c.name), ['units']); continue; }
    assert.equal(item.errorCode, ({ 'row-denied': 'ROW_ACCESS_DENIED', pii: 'AI_FIELD_NAME_PII' })[item.name] ?? 'SOURCE_POLICY_REQUIRED', item.name);
    assert.deepEqual(item.columns, []); assert.deepEqual(item.calculations, []);
  }
  assert.equal(page.items.length, 7);
  assert.ok(!JSON.stringify(page).includes(pii));
});

test('local metric discovery applies the saved dataset policy to the requesting editor (#424)', async t => {
  const f = await metricLocal(t);
  good(await f.request('/api/datasets/sales/column-grants/cost', { user: 'admin', method: 'PUT', body: {
    column: 'profit', effect: 'allow', principals: [{ type: 'user', id: 'author' }],
  } }));
  const discover = async user => good(await f.request('/api/v1/metric-datasets', { user })).items.find(i => i.dataset.id === 'sales');
  const denied = await discover('peer');
  assert.ok(denied.columns.some(c => c.name === 'revenue'));
  assert.ok(!JSON.stringify(denied).includes('profit'));
  assert.ok((await discover('author')).columns.some(c => c.name === 'profit'));
});

test('hosted v1 query pins published metric history, excludes unrelated metrics and rejects draft/missing versions (#327)', async t => {
  const f = await metricHosted(t);
  const source = good(await f.request('/api/uploads', { method: 'POST', body: upload() }), 201);
  await f.renew();
  good(await f.request('/api/datasets/prepared/prep', { method: 'PUT', body: { name: 'Prepared', pipeline: { version: 1, input: source.id, steps: [] }, expectedVersion: 0 } }));
  const dataset = { kind: 'prepared-dataset', id: 'prepared', ownerId: f.identity.userId };
  const definition = { ...def, expression: 'sum({amount})' };
  good(await f.request('/api/v1/metrics', { method: 'POST', body: { id: 'amount', dataset, definition } }), 201);
  const query = columnName => ({ dimensions: [{ fieldId: 'region', columnName: 'region' }], measures: [{ fieldId: 'value', columnName, aggregation: 'SUM' }], filters: [] });
  const run = columnName => f.request('/api/v1/datasets/prepared/query', { method: 'POST', body: query(columnName) });
  error(await run('__metric_amount@v1'), 422, 'METRIC_NOT_PUBLISHED');
  good(await f.request('/api/v1/metrics/amount/publish', { method: 'POST', body: {}, headers: at(1) }));
  good(await f.request('/api/v1/metrics/amount', { method: 'PUT', body: { definition: { ...definition, expression: 'sum({amount}) * 2' } }, headers: at(2) }));
  good(await f.request('/api/v1/metrics/amount/publish', { method: 'POST', body: {}, headers: at(3) }));
  good(await f.request('/api/v1/metrics/amount', { method: 'PUT', body: { definition: { ...definition, expression: 'sum({amount}) * 10' } }, headers: at(4) }));
  good(await f.request('/api/v1/metrics', { method: 'POST', body: { id: 'unused', dataset, definition: { ...definition, name: 'Unused' } } }), 201);
  good(await f.request('/api/v1/metrics/unused/publish', { method: 'POST', body: {}, headers: at(1) }));
  for (const [reference, version, multiplier] of [['__metric_amount', 4, 2], ['__metric_amount@v2', 2, 1], ['__metric_amount@v4', 4, 2]]) {
    const result = good(await run(reference));
    assert.deepEqual(result.rows.sort((a, b) => a.region.localeCompare(b.region)), [{ region: 'east', value: 40 * multiplier }, { region: 'west', value: 20 * multiplier }]);
    assert.deepEqual(result.metrics.map(m => [m.id, m.version, m.expression]), [['amount', version, version === 2 ? definition.expression : 'sum({amount}) * 2']]);
  }
  for (const version of [1, 3, 5, 99]) {
    const result = await run(`__metric_amount@v${version}`);
    error(result, 422, 'METRIC_VERSION_NOT_PUBLISHED'); assert.equal(result.body.path, '$.metrics');
    assert.equal('rows' in result.body, false);
  }
});
