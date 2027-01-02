import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { SqliteMetadataDatabase, PostgresMetadataDatabase } from '../dist/metadata-db.js';
import { ErrorReports, initializeErrorReports } from '../dist/error-reports.js';

const day = 86400000, input = { automatic: true, errorCode: 'CLIENT_EXCEPTION', route: '/notebooks', stackFrames: ['index.js:1:2'] };
async function setup(t, caps, db = new SqliteMetadataDatabase(':memory:')) {
  t.after(() => db.close());
  await initializeErrorReports(db);
  let now = 100 * day;
  const created = [], comments = [], key = randomBytes(32);
  const issues = {
    async create(issue) { created.push(issue); return created.length; },
    async isOpen() { return true; },
    async comment(number, body) { comments.push({ number, body }); },
  };
  const service = () => new ErrorReports(db, key, issues, () => now, caps);
  return { db, issues, created, comments, service, advance: ms => { now += ms; },
    rows: () => db.transaction(c => c.query('SELECT * FROM h8_error_reports')) };
}

test('#582 fingerprint uses code, route and top app frame across workspaces and restarts, expires after 30 days and checks open state', async t => {
  const f = await setup(t);
  const report = change => f.service().submit('one', { ...input, ...change });
  assert.deepEqual(await report(), { status: 'filed', issueNumber: 1 });
  f.advance(29 * day);
  assert.deepEqual(await f.service().submit('two', { ...input, stackFrames: [...input.stackFrames, 'index.js:4:6'] }), { status: 'commented', issueNumber: 1 });
  assert.equal(f.created.length, 1);
  assert.match(f.comments[0].body, /Occurrences: 2.*Latest version: /);
  for (const change of [{ route: '/analyses' }, { errorCode: 'QUERY_FAILED' }, { stackFrames: ['index.js:1:3'] }])
    assert.equal((await report(change)).status, 'filed');
  f.advance(30 * day + 1);
  assert.equal((await report()).status, 'filed');
  f.issues.isOpen = async () => false;
  assert.equal((await report()).status, 'filed');
  assert.equal(f.created.length, 6);
});

test('#582 workspace and global caps store and count overflow, including repeats, then reset at UTC midnight', async t => {
  const f = await setup(t, { workspace: 1, global: 2 });
  const submit = tenant => f.service().submit(tenant, input);
  assert.equal((await submit('one')).status, 'filed');
  assert.equal((await submit('one')).status, 'stored');
  assert.equal((await submit('two')).status, 'commented');
  assert.equal((await submit('three')).status, 'stored');
  assert.equal(f.created.length, 1); assert.equal(f.comments.length, 1);
  assert.equal((await f.rows()).length, 4);
  f.advance(day);
  assert.equal((await submit('one')).status, 'commented');
  assert.match(f.comments[1].body, /Occurrences: 5/);
});

test('#582 simultaneous claims cannot create duplicate issues or overrun the daily ceiling', async t => {
  const f = await setup(t, { workspace: 2, global: 2 });
  const create = f.issues.create;
  f.issues.create = async issue => { await new Promise(resolve => setTimeout(resolve, 10)); return create(issue); };
  const receipts = await Promise.all(['one','two','three'].map(id => f.service().submit(id, input)));
  assert.deepEqual(receipts.map(r => r.status).sort(), ['commented','filed','stored']);
  assert.equal(f.created.length, 1);
  assert.equal((await f.rows()).length, 3);
});

test('#582 no token and upstream failures preserve sanitized reports without claiming success or persisting upstream text', async t => {
  const f = await setup(t);
  assert.deepEqual(await new ErrorReports(f.db, randomBytes(32)).submit('one', input), { status: 'stored' });
  f.issues.create = async () => { throw new Error('private upstream response'); };
  assert.deepEqual(await f.service().submit('one', input), { status: 'stored' });
  const rows = await f.rows();
  assert.equal(rows.length, 2); assert.doesNotMatch(JSON.stringify(rows), /private/);
  assert.ok(rows.every(row => row.status === 'stored' && row.issue_number === null));
});

test('#582 preview fields survive unchanged, expire, and reject caller-chosen IDs and timestamps', async t => {
  const f = await setup(t), svc = f.service(), stamp = svc.preview();
  const manual = { ...input, automatic: false, ...stamp };
  await svc.submit('one', manual);
  const body = JSON.parse((await f.rows())[0].body);
  for (const key of Object.keys(stamp)) assert.equal(body[key], stamp[key]);
  for (const change of [{ reportId: 'a'.repeat(56) }, { timestamp: 'private' }])
    await assert.rejects(svc.submit('one', { ...manual, ...change }), { code: 'ERROR_REPORT_PREVIEW_EXPIRED' });
  f.advance(day);
  await assert.rejects(svc.submit('one', manual), { code: 'ERROR_REPORT_PREVIEW_EXPIRED' });
  assert.equal((await f.rows()).length, 1);
});

test('#582 Postgres adapter runs the same store, switch, fingerprint and reservations in embedded Postgres', async t => {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = new PGlite();
  t.after(() => pg.close());
  const db = new PostgresMetadataDatabase({ connect: async () => ({
    query: (sql, args) => pg.query(sql, args), release() {},
  }) });
  const f = await setup(t, { workspace: 2, global: 3 }, db), svc = f.service();
  await svc.configure('one', false);
  assert.equal((await svc.submit('one', input)).status, 'disabled');
  await svc.configure('one', true);
  for (const status of ['filed', 'commented', 'stored']) assert.equal((await svc.submit('one', input)).status, status);
  assert.equal((await f.rows()).length, 3);
});
