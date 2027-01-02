import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createApiServer } from '../dist/index.js';
import { h8Fixture, serveH8 } from './h8-helpers.mjs';
import { adaptGatewayRequest, publicPath } from '../dist/runtime-ingress.js';
import { runtimeEnv, event } from './runtime-helpers.mjs';

const path = '/api/error-reports', settings = '/api/admin/error-reports';
const input = { automatic: true, errorCode: 'API_RESPONSE_INVALID', route: '/notebooks', browserFamily: 'Safari' };
const options = (body, authorization = 'one') => ({ method: 'POST', headers: { authorization }, body });
const member = { headers: { authorization: 'one' } };
async function setup(t) {
  const f = await h8Fixture(t);
  const created = [], comments = [];
  const errorIssueClient = {
    async create(issue) { created.push(issue); return 42; },
    async isOpen(number) { return number === 42; },
    async comment(number, body) { comments.push({ number, body }); },
  };
  return { ...f, ...await serveH8(t, f, { errorIssueClient }), created, comments };
}

test('#582 public GitHub issue and stored body omit tenant identity, query text and data values, repeat comments on the open issue', async t => {
  const f = await setup(t);
  const malicious = {
    ...input, tenantId: 'tenant-two', userId: 'person-private', namespaceId: 'private', email: 'private@example.test',
    name: 'Private Name', query: 'SELECT salary FROM Payroll', data: [123456789], dataset: 'Payroll',
    messageTemplate: 'Payroll salary 123456789', appVersion: 'private', timestamp: 'private', reportId: 'private',
    stackFrames: ['private:1:1'], url: '/notebooks/private', labels: ['urgent'],
  };
  const result = await f.request(path, options(malicious));
  assert.deepEqual(result, { status: 200, body: { status: 'filed', issueNumber: 42 } });
  assert.equal(f.created.length, 1);
  const [issue] = f.created;
  assert.deepEqual(issue.labels, ['app-error']);
  assert.match(issue.body, /The server returned an unreadable response/);
  assert.match(issue.body, /notebooks/);
  const rows = await f.db.transaction(c => c.query('SELECT * FROM h8_error_reports'));
  assert.equal(rows.length, 1);
  assert.doesNotMatch(JSON.stringify([issue, rows]), /tenant-|private|example\.test|SELECT|salary|Payroll|123456789|urgent/i);
  assert.deepEqual(Object.keys(JSON.parse(rows[0].body)).sort(), ['appVersion','browserFamily','errorCode','messageTemplate','reportId','route','timestamp']);
  assert.deepEqual((await f.request(path, options(malicious))).body, { status: 'commented', issueNumber: 42 });
  assert.equal(f.created.length, 1);
  assert.match(f.comments[0].body, /^Occurrences: 2\. Latest version: [\d.]+\.$/);
});

test('#582 authentication required, admin switch is workspace-specific, readers retain manual reporting', async t => {
  const f = await setup(t);
  for (const route of [path, settings]) {
    assert.equal((await f.request(route)).status, 401);
    assert.equal((await f.request(route, { method: 'POST', body: input })).status, 401);
  }
  assert.equal((await f.request(settings, options({ automatic: 'no' }))).status, 400);
  assert.deepEqual((await f.request(settings, options({ automatic: false }))).body, { automatic: false });
  assert.deepEqual((await f.request('/api/session', member)).body.errorReporting, { automatic: false });
  assert.deepEqual((await f.request(path, options({ ...input, tenantId: 'tenant-two' }))).body, { status: 'disabled' });
  assert.equal((await f.db.transaction(c => c.query('SELECT * FROM h8_error_reports'))).length, 0);
  assert.equal((await f.request(path, options(input, 'two'))).body.status, 'filed');
  await f.db.transaction(c => c.query("UPDATE h1_resources SET body = ? WHERE kind = 'user' AND resource_id = 'admin' AND tenant_id = 'tenant-one'",
    [JSON.stringify({ role: 'reader', name: 'Synthetic reader' })]));
  assert.equal((await f.request(settings, options({ automatic: true }))).status, 403);
  assert.equal((await f.request(settings, member)).status, 403);
  const preview = (await f.request(path, member)).body;
  assert.equal((await f.request(path, options({ ...preview, ...input, automatic: false, errorCode: 'MANUAL_REPORT' }))).body.status, 'filed');
  assert.ok(f.created[1].body.includes(preview.reportId));
  assert.equal((await f.request(path, options(input))).body.status, 'disabled');
});

test('#582 missing token stores reports, malformed submissions consume a durable rate bucket before validation', async t => {
  const f = await h8Fixture(t), serving = await serveH8(t, f);
  assert.deepEqual((await serving.request(path, options(input))).body, { status: 'stored' });
  for (let i = 0; i < 19; i++) assert.equal((await serving.request(path, options({}))).status, 400);
  const next = await serveH8(t, f);
  const rejection = await next.request(path, options(input));
  assert.equal(rejection.status, 429);
  assert.equal(rejection.body.errorCode, 'ERROR_REPORT_RATE_LIMITED');
  assert.equal((await next.request(path, options(input, 'two'))).body.status, 'stored');
  assert.equal((await f.db.transaction(c => c.query('SELECT * FROM h8_error_reports'))).length, 2);
});

test('#582 reporting and settings are absent on local and self-hosted APIs', async t => {
  for (const localData of [true, false]) {
    const server = await createApiServer({ dataRoot: fileURLToPath(new URL('../../../fixtures', import.meta.url)), localData });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    for (const route of [path, settings, '/api/namespaces/one/error-reports']) for (const method of ['GET', 'POST']) {
      const response = await fetch('http://127.0.0.1:' + server.address().port + route, { method });
      assert.equal(response.status, 404);
      assert.equal((await response.json()).errorCode, 'RESOURCE_NOT_FOUND');
    }
  }
});

test('#582 hosted invocation uses migrated tables without DDL, ingress restricts report methods and paths', async t => {
  const f = await setup(t);
  const db = { durable: true, transaction: work => f.db.transaction(c => work({ query: (sql, args) => {
    assert.doesNotMatch(sql, /^(CREATE|ALTER|DROP) /); return c.query(sql, args);
  } })), close: async () => {} };
  const invocation = await serveH8(t, f, { membershipDatabase: db, invocation: { signal: new AbortController().signal } });
  for (const route of [path, settings]) {
    for (const method of ['GET','POST']) assert.equal(adaptGatewayRequest(event('/api' + route, method, method === 'POST' ? input : undefined), runtimeEnv()).path, route);
    assert.throws(() => adaptGatewayRequest(event('/api' + route, 'DELETE'), runtimeEnv()));
    assert.throws(() => publicPath('/api' + route + '/list'));
    assert.equal((await invocation.request(route, member)).status, 200);
  }
  assert.deepEqual((await invocation.request(path, options(input))).body, { status: 'stored' });
});
