import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { DashboardRoutes } from '../dist/dashboard-routes.js';

test('#461 publish fails closed without an If-Match parser', async () => {
  const routes = new DashboardRoutes({}, {});
  const request = Readable.from([Buffer.from('{}')]);
  request.method = 'POST';
  request.headers = { 'content-type': 'application/json', 'if-match': '"1"' };
  await assert.rejects(routes.route(request, {}, '/api/v1/analyses/review/publish', {}),
    { code: 'V1_IF_MATCH_REQUIRED', status: 428 });
});

test('D-86 dashboard query and replay use authorized output publication; changed authority prevents publication', async () => {
  let allowed = true, publications = 0, queries = 0;
  const check = async () => { if (!allowed) throw Error('ACCESS_REVOKED'); };
  const record = { id: 'dashboard', latest: 1, versions: [{ version: 1, wireDefinition: {} }] };
  const backend = { authorize: check, get: async () => record, analyses: {
    scope: { tenantId: 'tenant', namespaceId: 'namespace', userId: 'reader' }, stamp: async () => 1, check,
  }, query: async () => { queries++; return { columns: [{ name: 'value', type: 'number' }], rows: [{ value: 42 }], bindings: {} }; } };
  const routes = new DashboardRoutes({ paging: () => ({ offset: 0, limit: 100 }),
    publishData: async (_request, response, status, body, recheck) => {
      assert.equal(status, 200); assert.deepEqual(body.rows, [{ value: 42 }]);
      await recheck(); publications++; response.body = { resultId: 'authorized-chunks' };
    } }, {});
  const call = async () => {
    const request = Readable.from([Buffer.from('{}')]); request.method = 'POST';
    request.headers = { 'content-type': 'application/json', 'idempotency-key': 'query' };
    const response = { headers: {}, setHeader(k, v) { this.headers[k] = v; } };
    await routes.route(request, response, '/api/v1/dashboards/dashboard/versions/1/visuals/visual/query', backend);
    return response;
  };
  assert.deepEqual((await call()).body, { resultId: 'authorized-chunks' });
  const replay = await call(); assert.equal(replay.headers['Idempotent-Replayed'], 'true');
  assert.deepEqual(replay.body, { resultId: 'authorized-chunks' }); assert.equal(publications, 2); assert.equal(queries, 2);
  allowed = false; await assert.rejects(call, /ACCESS_REVOKED/); assert.equal(publications, 2);
});

test('Issue 459: grant revision during final dashboard authorization stops fresh and retried export bytes', async () => {
  const wireDefinition = { Sheets: [{ SheetId: 'sheet', Visuals: [{ KPIVisual: { VisualId: 'total', ChartConfiguration: {
    FieldWells: { Values: [{ NumericalMeasureField: { FieldId: 'value', Column: { DataSetIdentifier: 'sales', ColumnName: 'amount' },
      AggregationFunction: { SimpleNumericalAggregation: 'SUM' } } }] },
  } } }] }] };
  const record = { id: 'daily', latest: 1, versions: [{ version: 1, name: 'Daily', wireDefinition }] };
  let revision = 1, ran = false, sent = 0, revoke = false;
  const backend = {
    get: async () => record,
    authorize: async () => { if (ran && revoke) revision++; }, // definition access survives
    analyses: {
      scope: { tenantId: 'tenant', namespaceId: 'workspace', userId: 'reader' },
      stamp: async () => revision,
      check: async stamp => { if (stamp !== revision) throw Error('METADATA_REVISED'); },
    },
    query: async () => { ran = true; return { rows: [{ value: 40 }], bindings: { value: 'value' } }; },
  };
  const routes = new DashboardRoutes({}, {});
  const call = async key => {
    ran = false;
    const request = Readable.from([Buffer.from('{"format":"csv"}')]);
    request.method = 'POST'; request.headers = { 'content-type': 'application/json', 'idempotency-key': key };
    const response = { setHeader() {}, writeHead() {}, end(bytes) { sent++; assert.equal(bytes.toString(), 'amount\r\n40\r\n'); } };
    await routes.route(request, response, '/api/v1/dashboards/daily/exports', backend);
  };
  await call('original');
  revoke = true;
  await assert.rejects(call('original'), /METADATA_REVISED/);
  await assert.rejects(call('fresh'), /METADATA_REVISED/);
  assert.equal(sent, 1);
});
