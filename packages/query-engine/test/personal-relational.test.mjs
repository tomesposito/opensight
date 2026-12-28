import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Resolver } from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import pg from 'pg';
import mysql from 'mysql2';
import { browsePersonalRelational as browse, discoverPersonalRelational as discover, streamPersonalRelational as stream } from '@opensight/query-engine';
import { publicAddress } from '../dist/relational-endpoint.js';
import { redshiftHarness } from './redshift-harness.mjs';
import { mysqlHarness } from './mysql-harness.mjs';

const engines = ['postgresql', 'redshift-manual', 'mysql', 'mariadb'];
const isMysql = id => id === 'mysql' || id === 'mariadb';
const connection = id => ({
  host: 'Db.Example.Invalid', port: isMysql(id) ? 3306 : id === 'postgresql' ? 5432 : 5439,
  username: 'synthetic', password: 'synthetic-password', database: 'sample',
});
const scope = id => isMysql(id) ? {} : { schema: 'sales' };
const target = id => ({ ...connection(id), ...scope(id), table: 'revenue' });
const limits = { maxRows: 2, cellChars: 100 };
const columns = [{ name: 'category', type: 'STRING' }, { name: 'count', type: 'INTEGER' }];
const read = {
  source: { id: 'input', connectorId: 'file', table: 'placeholder', columns, security: 'unrestricted' },
  columns: columns.map(c => c.name),
  security: { namespaceId: 'ns', userId: 'builder', users: [{ id: 'builder', namespaceId: 'ns' }], groups: [],
    policy: { namespaceId: 'ns', dataSetArn: 'input', rowLevel: false, rowRules: [] } },
};
const output = () => ({ rows: [], start(value) { assert.deepEqual(value, columns); }, row(value) { this.rows.push(value); }, oversized() { throw new Error('oversized'); } });

function dns(t, v4 = ['8.8.8.8'], v6 = ['2600:1f18::1']) {
  const requests = [];
  for (const [record, values] of [['resolve4', v4], ['resolve6', v6]]) {
    t.mock.method(Resolver.prototype, record, async host => { requests.push([record, host]); return values; });
  }
  return requests;
}

// Stub only the driver transport. SQL, credential validation, DNS pinning,
// session settings, row guards and type inference still run in the adapter.
function provider(t, id, result) {
  const addresses = [], statements = [], sessions = [], configs = [];
  let closed = 0;
  if (isMysql(id)) {
    t.mock.method(net, 'connect', options => { addresses.push(options.host); return new EventEmitter(); });
    t.mock.method(mysql, 'createConnection', options => {
      configs.push(options); options.stream();
      return Object.assign(new EventEmitter(), {
        connect: callback => callback(), destroy() { closed++; },
        promise: () => ({ query: async sql => sessions.push(sql) }),
        query({ sql, values }) {
          statements.push([options.queryFormat(sql, values), values]);
          const q = new EventEmitter();
          queueMicrotask(() => {
            if (result.error) return q.emit('error', result.error);
            q.emit('fields', result.fields.map(([name, type, characterSet = 45]) => ({ name, columnType: type, characterSet })));
            for (const row of result.rows) q.emit('result', row);
            q.emit('end');
          });
          return q;
        },
      });
    });
  } else {
    t.mock.method(pg.Client.prototype, 'connect', async function () {
      addresses.push(this.host); configs.push(this.connectionParameters);
      if (result.connectionError) throw result.connectionError;
    });
    t.mock.method(pg.Client.prototype, 'end', async () => { closed++; });
    t.mock.method(pg.Client.prototype, 'query', function (q) {
      if (typeof q === 'string') { sessions.push(q); return; }
      statements.push([q.text, q.values]);
      queueMicrotask(() => {
        if (result.error) return q.emit('error', result.error);
        if (result.stall) return;
        for (const row of result.rows) q.emit('row', row);
        q.emit('end', { fields: result.fields.map(([name, dataTypeID]) => ({ name, dataTypeID })) });
      });
    });
  }
  return { addresses, statements, sessions, configs, closed: () => closed };
}

test('private, local, special-purpose, mapped and scoped addresses are never eligible', () => {
  for (const address of ['127.0.0.2', '169.254.169.254', '169.254.170.2', '10.2.4.6', '192.168.0.12', '172.31.255.255',
    '0.0.0.0', '168.63.129.16', '100.64.1.2', '192.0.0.1', '192.0.2.12', '198.18.1.4', '198.51.100.8',
    '203.0.113.4', '224.0.0.1', '255.255.255.255', '::', '::1', '::ffff:127.0.0.1', '::ffff:808:808', '64:ff9b::a00:1',
    'fc00::', 'fd00:ec2::254', 'fe80::1', '2001:db8::1', '2001::1', '2002:7f00:1::1', '3fff::1', 'ff01::1',
    '2600:1f18::1%en0', '127.1', 'example.invalid']) assert.equal(publicAddress(address), false, address);
  for (const address of ['8.8.8.8', '2600:1f18::1']) assert.equal(publicAddress(address), true);
});

test('malformed hosts, options, missing credentials and incorrect scopes fail before DNS', async t => {
  const requests = dns(t);
  for (const id of engines) {
    const c = connection(id);
    for (const host of ['localhost', 'db.local', 'db.internal', 'x.onion', '127.1', '0x7f000001', '1.2.3.4', 'fd00::1',
      '/tmp/socket', 'db.com:5432', 'db.com.', 'mysql://db.example.com', 'db.a.com?ssl=false', 'db.com\n']) {
      await assert.rejects(browse(id, { ...c, host }, 'test', {}), { code: 'RELATIONAL_ENDPOINT_DENIED' });
    }
    for (const port of [443, 22, String(c.port), 0, 65536])
      await assert.rejects(browse(id, { ...c, port }, 'test', {}), { code: 'RELATIONAL_ENDPOINT_DENIED' });
    for (const patch of [{ ssl: false }, { ca: 'extra' }, { query: 'select' }, { connectionString: 'x' }, { schema: 'test' },
      { socketPath: '/tmp/socket' }, { password: '' }, { password: 'x\0' }, { username: ' ' }, { database: '' }]) {
      await assert.rejects(browse(id, { ...c, ...patch }, 'test', {}), { code: 'RELATIONAL_SETTINGS_INVALID' });
    }
    await assert.rejects(discover(id, { ...target(id), table: 'x'.repeat(128) }, {}), { code: 'RELATIONAL_SETTINGS_INVALID' });
    if (isMysql(id)) {
      await assert.rejects(browse(id, c, 'schemas', {}), { code: 'RELATIONAL_SETTINGS_INVALID' });
      await assert.rejects(discover(id, { ...target(id), schema: 'other' }, {}), { code: 'RELATIONAL_SETTINGS_INVALID' });
    }
    await assert.rejects(browse(id, c, 'test', { signal: AbortSignal.abort() }), { code: 'EXECUTION_CANCELLED' });
    await assert.rejects(stream(id, target(id), { ...read, columns: ['unknown'] }, limits, output()), { code: 'INVALID_INPUT' });
  }
  assert.deepEqual(requests, []);
});

test('mixed address sets fail closed before either driver opens a socket', async t => {
  const v4 = ['8.8.8.8', '10.0.0.1'], v6 = ['2600:1f18::1'];
  dns(t, v4, v6);
  for (const id of engines) await assert.rejects(browse(id, connection(id), 'test', {}), { code: 'RELATIONAL_ENDPOINT_DENIED' });
  v4.pop(); v6.push('fd00::1');
  for (const id of engines) await assert.rejects(discover(id, target(id), {}), { code: 'RELATIONAL_ENDPOINT_DENIED' });
});

for (const id of engines) test(id + ' validates TLS identity, browses bounded metadata, quotes a table and reads its sealed projection', async t => {
  const v6 = ['2600:1f18::1'], requests = dns(t, ['8.8.8.8'], v6);
  const mysql = isMysql(id), c = connection(id), text = mysql ? 253 : 25, integer = mysql ? 8 : 20;
  const result = { fields: [['one', integer]], rows: [['1']] };
  const p = provider(t, id, result);
  assert.deepEqual(await browse(id, c, 'test', {}), { items: [], truncated: false });
  assert.equal(p.statements[0][0], 'SELECT 1');
  assert.deepEqual(p.addresses, ['2600:1f18::1']);
  const config = p.configs[0];
  assert.equal(config.ssl.rejectUnauthorized, true);
  assert.equal(config.ssl.minVersion, 'TLSv1.2');
  if (mysql) {
    assert.equal(config.host, 'db.example.invalid'); assert.equal(config.ssl.verifyIdentity, true);
    assert.equal(config.multipleStatements, false); assert.ok(config.flags.includes('-LOCAL_FILES'));
  } else {
    assert.equal(config.ssl.servername, 'db.example.invalid');
    assert.equal(config.options, undefined); assert.equal(config.replication, undefined);
  }
  v6.length = 0;
  result.fields = [['database', text]]; result.rows = Array.from({ length: 201 }, (_, i) => ['d' + i]);
  const page = await browse(id, c, 'databases', {});
  assert.equal(page.truncated, true); assert.equal(page.items.length, 200);
  assert.deepEqual(page.items[199], { name: 'd199' });
  assert.match(p.statements.at(-1)[0], /ORDER BY 1 LIMIT 201$/);
  if (!mysql) {
    result.rows = [];
    assert.deepEqual(await browse(id, c, 'schemas', {}), { items: [], truncated: false });
  }
  result.fields = [['table_name', text], ['table_type', text]];
  result.rows = [['orders', 'BASE TABLE'], ['summary', 'VIEW']];
  const entries = await browse(id, { ...c, ...scope(id) }, 'tables', {});
  assert.deepEqual(entries.items, [{ name: 'orders', kind: 'table' }, { name: 'summary', kind: 'view' }]);
  assert.deepEqual(p.statements.at(-1)[1], [mysql ? 'sample' : 'sales']);
  assert.match(p.statements.at(-1)[0], mysql ? /CONVERT\(X'73616d706c65'/ : /table_schema = \$1/);
  result.fields = [['category', text], ['count', integer]]; result.rows = [];
  assert.deepEqual(await discover(id, { ...target(id), table: 'x"`?;--' }, {}), columns);
  assert.equal(p.statements.at(-1)[0], mysql ? 'SELECT * FROM `sample`.`x"``?;--` LIMIT 0' : 'SELECT * FROM "sales"."x""`?;--" LIMIT 0');
  result.fields = [['v0', text], ['v1', integer], ['oversized', mysql ? 3 : 16]];
  result.rows = [['one', '2', mysql ? 0 : 'f']];
  const sink = output();
  await stream(id, target(id), read, limits, sink);
  assert.deepEqual(sink.rows, [['one', 2]]);
  assert.match(p.statements.at(-1)[0], mysql ? /FROM `sample`\.`revenue` LIMIT 3/ : /FROM "sales"\."revenue" LIMIT 3/);
  assert.doesNotMatch(p.statements.at(-1)[0], /placeholder/);
  assert.equal(p.addresses.at(-1), '8.8.8.8');
  result.rows = [['one', '2', mysql ? 1 : 't']];
  await assert.rejects(stream(id, target(id), read, limits, output()), /oversized/);
  result.rows = [];
  for (const fields of [[], [['nested', mysql ? 245 : 3802]], [['one', text], ['ONE', text]],
    Array.from({length:257}, (_, i) => ['c' + i, text]), ...(mysql ? [[['binary', 252, 63]]] : [])]) {
    result.fields = fields;
    await assert.rejects(discover(id, target(id), {}), { code: 'RELATIONAL_UNSUPPORTED_COLUMNS' });
  }
  assert.equal(requests.length, p.configs.length * 2);
  assert.ok(requests.every(([, host]) => host === 'db.example.invalid.'));
  assert.equal(p.closed(), p.configs.length);
});

test('provider errors are redacted, cancellation closes a stalled connection, no retry', async t => {
  dns(t);
  const result = { connectionError: Object.assign(new Error('synthetic-password'), {code: '28P01'}) };
  const p = provider(t, 'postgresql', result);
  const run = (control = {}) => browse('postgresql', connection('postgresql'), 'test', control);
  await assert.rejects(run(), { message: 'RELATIONAL_AUTH_FAILED' });
  delete result.connectionError;
  result.error = new Error('synthetic-password');
  await assert.rejects(run(), { message: 'RELATIONAL_QUERY_FAILED' });
  delete result.error; result.stall = true;
  const abort = new AbortController();
  const pending = run({ signal: abort.signal });
  setImmediate(() => abort.abort());
  await assert.rejects(pending, { code: 'EXECUTION_CANCELLED' });
  assert.equal(p.closed(), 3); assert.equal(p.configs.length, 3);
});

test('real pg driver rejects a loopback harness refusing TLS before login', async t => {
  dns(t);
  const h = await redshiftHarness(t);
  const connect = pg.Client.prototype.connect;
  t.mock.method(pg.Client.prototype, 'connect', function () {
    assert.equal(this.host, '2600:1f18::1');
    this.host = '127.0.0.1'; this.port = h.port;
    return connect.call(this);
  });
  await assert.rejects(browse('postgresql', connection('postgresql'), 'test', {}), { code: 'RELATIONAL_CONNECTION_FAILED' });
  assert.equal(h.sslRequests, 1); assert.equal(h.startups.length, 0); assert.deepEqual(h.authentications, []);
});

test('real mysql2 driver refuses a loopback harness without TLS before login', async t => {
  dns(t);
  const h = await mysqlHarness(t, {});
  const connect = net.connect;
  t.mock.method(net, 'connect', options => {
    assert.equal(options.host, '2600:1f18::1');
    return connect({ host: '127.0.0.1', port: h.port });
  });
  await assert.rejects(browse('mysql', connection('mysql'), 'test', {}), { code: 'RELATIONAL_CONNECTION_FAILED' });
  assert.deepEqual(h.sessions, []); assert.deepEqual(h.queries, []);
});
