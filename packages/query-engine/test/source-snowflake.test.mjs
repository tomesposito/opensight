import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverSnowflakeColumns, SnowflakeDiscoveryError, streamSourceSnowflake, validateSnowflakeConnection } from '../dist/source-snowflake.js';

const config = { accountEnv: 'ACCOUNT', databaseEnv: 'DATABASE', warehouseEnv: 'WAREHOUSE', roleEnv: 'ROLE', tokenEnv: 'ACCESS' };
const environment = { ACCOUNT: 'example-warehouse', DATABASE: 'SALES', WAREHOUSE: 'READ_WH', ROLE: 'READER', ACCESS: 'synthetic' };
const handle = '00000000-0000-0000-0000-000000000001';
const url = 'https://example-warehouse.snowflakecomputing.com/api/v2/statements';
const pending = { statementHandle: handle, statementStatusUrl: 'https://invalid.example/' };
const columns = [{ name: 'TENANT', type: 'STRING' }, { name: 'ORDER', type: 'INTEGER' }, { name: 'SOLD', type: 'BOOLEAN' },
  { name: 'AMOUNT', type: 'DECIMAL' }, { name: 'WHEN', type: 'DATETIME' }, { name: 'PRIVATE', type: 'STRING' }];
const security = { namespaceId: 'test', userId: 'author', users: [{ id: 'author', namespaceId: 'test' }], groups: [],
  policy: { namespaceId: 'test', dataSetArn: 'sales', rowLevel: true, protectedColumns: ['PRIVATE'],
    rowRules: [{ id: 'policy', principals: [{ type: 'user', id: 'author' }], predicate: { any: [
      { column: 'ORDER', operator: 'in', values: [1, 2] },
      { all: [{ column: 'AMOUNT', operator: 'gt', value: 3.5 }, { column: 'WHEN', operator: 'gte', value: '1970-01-02' }] },
    ] } }] } };
const read = { source: { id: 'sales', connectorId: 'snowflake', schema: 'REPORTS', table: 'SALES "2026"', columns, security: 'protected' },
  columns: columns.slice(0, -1).map(c => c.name), security, tenantPredicate: { column: 'TENANT', operator: 'eq', value: "TeNaNt' OR TRUE --" } };
const limits = { maxRows: 2, cellChars: 200 };
const row = ['MiXeD', '9007199254740993', 'true', '12.5', '2026-01-01T00:00:00.012-06:00', 'false'];
const expected = ['MiXeD', '9007199254740993', true, 12.5, '2026-01-01T06:00:00.012Z'];
const rowType = ['text', 'FIXED', 'boolean', 'real', 'timestamp_tz', 'boolean'].map((type, i) =>
  ({ name: i === 5 ? 'OVERSIZED' : 'V' + i, type, scale: 0 }));
function result(data = [row], counts = [data.length]) {
  return structuredClone({ statementHandle: handle, code: '090001', sqlState: '00000', data,
    resultSetMetaData: { numRows: counts.reduce((a, b) => a + b, 0), format: 'jsonv2', rowType,
      partitionInfo: counts.map(rowCount => ({ rowCount })) } });
}
const json = (value, status = 200) => Response.json(value, { status });
const invalid = { code: 'PREP_EXECUTION_FAILED' };
function harness(...responses) {
  const calls = [], rows = [], sink = {
    start(fields) { this.fields = fields; }, row(values) { rows.push(values); },
    oversized() { throw Object.assign(new Error('Oversized'), { code: 'OVERFLOW' }); },
  };
  const connection = { config, environment, async request(path, init) {
    calls.push({ path, ...init });
    const response = responses.shift();
    return typeof response === 'function' ? response(init) : response;
  } };
  const run = (input = read, bounds = limits, control) => streamSourceSnowflake(input, connection, bounds, sink, control);
  return { calls, rows, connection, sink, run };
}

const target = { schema: 'REPORTS', table: 'SALES_2026' };
const fields = [
  { name: 'ORDER_ID', type: 'fixed', scale: 0, precision: 38 },
  { name: 'ITEM', type: 'text', scale: null, precision: null },
  { name: 'SOLD', type: 'boolean' }, { name: 'AMOUNT', type: 'FIXED', precision: 9, scale: 2 },
  { name: 'RATE', type: 'real' }, { name: 'DAY', type: 'date' },
  { name: 'CREATED', type: 'timestamp_ntz' }, { name: 'ACCEPTED', type: 'timestamp_ltz' },
  { name: 'CLOSED', type: 'timestamp_tz' },
];
function metadata(rowType = fields) {
  const envelope = result([]);
  envelope.resultSetMetaData.rowType = structuredClone(rowType);
  return envelope;
}
const setupError = code => e => e instanceof SnowflakeDiscoveryError && e.code === code && e.message === code;

test('Snowflake metadata uses the personal bearer type, one generated zero-row query and a pinned poll', async () => {
  const h = harness(json(pending, 202), json(metadata()), json(result()));
  h.connection.tokenType = 'PROGRAMMATIC_ACCESS_TOKEN';
  const discovered = await discoverSnowflakeColumns(h.connection, target);
  const types = ['INTEGER', 'STRING', 'BOOLEAN', 'DECIMAL', 'DECIMAL', 'DATETIME', 'DATETIME', 'DATETIME', 'DATETIME'];
  assert.deepEqual(discovered, fields.map(({ name }, i) => ({ name, type: types[i] })));
  assert.deepEqual(h.calls.map(c => [c.method, c.path]), [['POST', url + '?async=true'], ['GET', url + '/' + handle]]);
  const body = JSON.parse(h.calls[0].body);
  assert.equal(body.statement, 'SELECT * FROM "REPORTS"."SALES_2026" LIMIT 0');
  assert.deepEqual([body.database, body.schema, body.warehouse, body.role, body.timeout], ['SALES', 'REPORTS', 'READ_WH', 'READER', 10]);
  assert.equal(body.parameters.multi_statement_count, '1');
  assert.doesNotMatch(h.calls[0].body, /synthetic|bindings|example-warehouse/);
  await h.run(); // Subsequent reads also use the personal token type.
  for (const call of h.calls) {
    assert.equal(call.redirect, 'error');
    assert.equal(call.headers.Authorization, 'Bearer ' + environment.ACCESS);
    assert.equal(call.headers['X-Snowflake-Authorization-Token-Type'], 'PROGRAMMATIC_ACCESS_TOKEN');
  }
  const oauth = harness(json(metadata()));
  await discoverSnowflakeColumns(oauth.connection, { schema: 'FINANCE', table: 'ORDERS$LIVE' });
  assert.equal(oauth.calls[0].headers['X-Snowflake-Authorization-Token-Type'], 'OAUTH');
});

test('Snowflake discovery rejects missing personal settings, unsafe names and invalid tokens before I/O', async () => {
  const h = harness(), check = (config, table = target, control) => discoverSnowflakeColumns({ ...h.connection, ...config }, table, control);
  for (const change of [{ environment: undefined }, { environment: { ...environment, ACCOUNT: 'https://example.com' } },
    { environment: { ...environment, ACCESS: 'token\r\nHeader: value' } }, { environment: { ...environment, ACCESS: '' } }])
    await assert.rejects(check(change), { code: 'CONNECTOR_NOT_CONFIGURED' });
  for (const tokenType of [null, 'KEYPAIR_JWT', 'OAUTH\nheader'])
    await assert.rejects(check({ tokenType }), { code: 'INVALID_CONNECTOR_CONFIG' });
  for (const change of [{ table: 'sales' }, { schema: '1TABLE' }, { schema: 'A.B' }, { table: 'A"; DROP TABLE "B' },
    { table: 'EXAMPLE\n' }, { table: 'A'.repeat(256) }, { table: '' }])
    await assert.rejects(check({}, { ...target, ...change }), { code: 'INVALID_INPUT' });
  await assert.rejects(check({}, target, { signal: AbortSignal.abort() }), { code: 'EXECUTION_CANCELLED' });
  assert.equal(h.calls.length, 0);
});

test('Snowflake discovery rejects unusable fields as a whole without returning column or provider details', async () => {
  for (const rowType of [[], [null], [fields[0], fields[0]], Array.from({ length: 257 }, (_, i) => ({ name: 'C' + i, type: 'text' })),
    ...['Mixed', 'Ä', 'X\n', ' LEADING', '', 'X'.repeat(129)].map(name => [{ name, type: 'text' }]),
    ...[{ type: 'variant' }, { type: 'time' }, { type: 'fixed' }, { type: 'fixed', scale: null },
      { type: 'fixed', scale: 2, precision: 1 }, { type: 'fixed', scale: -1 }, { type: 'fixed', scale: 38 },
      { type: 'fixed', scale: 0.1 }, { type: 'fixed', scale: 0, precision: 39 }].map(bad => [fields[0], { name: 'UNSUPPORTED', ...bad }])]) {
    const h = harness(json(metadata(rowType)));
    await assert.rejects(discoverSnowflakeColumns(h.connection, target), setupError('SNOWFLAKE_UNSUPPORTED_COLUMNS'));
    assert.equal(h.calls.length, 1);
  }
});

test('Snowflake discovery refuses rows, extra partitions, bad envelopes and oversized metadata without following links', async () => {
  for (const change of [
    r => r.data.push(['unexpected']), r => r.data = null, r => r.resultSetMetaData.partitionInfo = [],
    r => r.resultSetMetaData.partitionInfo.push({ rowCount: 0 }), r => r.resultSetMetaData.partitionInfo[0].rowCount = 1,
    r => r.resultSetMetaData.numRows = 1, r => r.resultSetMetaData.format = 'invalid',
    r => r.resultSetMetaData.partitionInfo[0].uncompressedSize = 1024 * 1024 + 1,
    r => r.statementHandle = '../other', r => r.statementHandles = [handle], r => r.sqlState = '42000',
    r => r.code = '333333', r => r.message = 'x'.repeat(1024 * 1024),
  ]) {
    const value = metadata();
    change(value);
    const h = harness(json(value));
    await assert.rejects(discoverSnowflakeColumns(h.connection, target), setupError('SNOWFLAKE_CONNECTION_FAILED'));
    assert.equal(h.calls.length, 1);
  }
});

test('Snowflake discovery sanitizes HTTP and transport failures without replaying setup', async () => {
  for (const [response, code] of [
    [json({ message: 'private' }, 401), 'SNOWFLAKE_AUTH_FAILED'],
    [json({ message: 'private' }, 403), 'SNOWFLAKE_AUTH_FAILED'],
    [json({ message: 'private' }, 422), 'SNOWFLAKE_STATEMENT_FAILED'],
    [json({ message: 'private' }, 429), 'SNOWFLAKE_CONNECTION_FAILED'],
    [new Response(null, { status: 302, headers: { Location: 'https://invalid.example/' } }), 'SNOWFLAKE_CONNECTION_FAILED'],
    [new Response('private malformed content'), 'SNOWFLAKE_CONNECTION_FAILED'],
    [() => { throw Error('private'); }, 'SNOWFLAKE_CONNECTION_FAILED'],
  ]) {
    const h = harness(response);
    await assert.rejects(discoverSnowflakeColumns(h.connection, target), setupError(code));
    assert.equal(h.calls.length, 1);
  }
});

test('Snowflake discovery enforces the deadline, cancels a pending handle and rechecks authority after I/O', async () => {
  const cancelled = { code: 'EXECUTION_CANCELLED' };
  await assert.rejects(discoverSnowflakeColumns(harness(json({}, 408)).connection, target), cancelled);
  const stalled = harness(() => new Promise(() => {}));
  await assert.rejects(discoverSnowflakeColumns(stalled.connection, target, { executionMs: 30 }), cancelled);
  assert.equal(stalled.calls[0].signal.aborted, true);
  assert.equal(JSON.parse(stalled.calls[0].body).timeout, 1);
  const abort = new AbortController();
  const h = harness(json(pending, 202), () => { abort.abort(); return new Promise(() => {}); }, json({}));
  await assert.rejects(discoverSnowflakeColumns(h.connection, target, { signal: abort.signal }), cancelled);
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[2].path, url + '/' + handle + '/cancel');
  const revoked = harness(json(metadata())), error = new Error('revoked');
  await assert.rejects(discoverSnowflakeColumns(revoked.connection, target, {
    check() { if (revoked.calls.length) throw error; },
  }), e => e === error);
});

test('Snowflake SQL API pins OAuth, identifiers, policy, typed bindings and guarded single-statement reads', async () => {
  const h = harness(json(pending, 202), json(pending, 429), json(result([row], [1, 1])), json([[null, '2', 'false', null, null, 'false']]));
  await h.run();
  assert.deepEqual(h.calls.map(c => [c.method, c.path]), [
    ['POST', url + '?async=true'], ['GET', url + '/' + handle], ['GET', url + '/' + handle], ['GET', url + '/' + handle + '?partition=1'],
  ]);
  for (const call of h.calls) {
    assert.equal(call.redirect, 'error');
    assert.equal(call.headers.Authorization, 'Bearer ' + environment.ACCESS);
    assert.equal(call.headers['X-Snowflake-Authorization-Token-Type'], 'OAUTH');
  }
  const body = JSON.parse(h.calls[0].body);
  assert.deepEqual([body.database, body.schema, body.role, body.warehouse, body.timeout], ['SALES', 'REPORTS', 'READER', 'READ_WH', 10]);
  assert.equal(body.parameters.timezone, 'UTC');
  assert.equal(body.parameters.multi_statement_count, '1');
  assert.ok(body.statement.includes('FROM "REPORTS"."SALES ""2026""" WHERE ("TENANT" COLLATE \'utf8\' = ?) AND '));
  assert.ok(body.statement.includes('("ORDER" = ? OR "ORDER" = ?) OR ("AMOUNT" > ? AND "WHEN" >= ?)'));
  assert.match(body.statement, /^SELECT CASE WHEN OVERSIZED THEN NULL ELSE V0 END AS V0/);
  assert.match(body.statement, / > 200 AS OVERSIZED .* LIMIT 3\)/);
  assert.doesNotMatch(body.statement, /PRIVATE|OR TRUE|synthetic/);
  assert.deepEqual(Object.values(body.bindings), [
    { type: 'TEXT', value: read.tenantPredicate.value }, { type: 'FIXED', value: '1' }, { type: 'FIXED', value: '2' },
    { type: 'REAL', value: '3.5' }, { type: 'TIMESTAMP_NTZ', value: '86400000000000' },
  ]);
  assert.deepEqual(h.sink.fields, columns.slice(0, -1));
  assert.deepEqual(h.rows, [expected, [null, 2, false, null, null]]);
});
test('Snowflake rejects arbitrary origins, secrets in saved config, missing settings and unsafe headers', () => {
  assert.equal(validateSnowflakeConnection(config, environment), undefined);
  assert.throws(() => validateSnowflakeConnection(config, environment, { ...read.source, table: 'X'.repeat(256) }), { code: 'INVALID_INPUT' });
  for (const replacement of [{ ACCOUNT: 'name.invalid' }, { ACCOUNT: 'https://example.invalid' }, { ACCOUNT: 'a-b@bad' },
    { ACCOUNT: 'org-account/path' }, { ACCESS: 'invalid\nheader' }, { ROLE: '' }, { DATABASE: 'sales;drop' }, { WAREHOUSE: undefined }]) {
    assert.throws(() => validateSnowflakeConnection(config, { ...environment, ...replacement }),
      e => e.code === 'CONNECTOR_NOT_CONFIGURED' && !/example|synthetic|drop|header/.test(e.message));
  }
  for (const raw of [{ ...config, tokenEnv: 'raw secret' }, { ...config, url: 'https://invalid.example/' }, { ...config, sql: 'select 1' }])
    assert.throws(() => validateSnowflakeConnection(raw, environment), { code: 'INVALID_CONNECTOR_CONFIG' });
});
test('Snowflake rejects case-ambiguous grants and source reads before transport, including unprojected columns', async () => {
  const h = harness();
  validateSnowflakeConnection(config, environment, read.source);
  for (const change of [{ schema: 'reports' }, { table: 'Sales' },
    { columns: [...columns, { name: 'Unprojected', type: 'STRING' }] },
    { columns: [...columns, { name: 'Straße', type: 'STRING' }] }]) {
    const source = { ...read.source, ...change };
    assert.throws(() => validateSnowflakeConnection(config, environment, source), { code: 'INVALID_INPUT' });
    await assert.rejects(h.run({ ...read, source }), { code: 'INVALID_INPUT' });
  }
  assert.equal(h.calls.length, 0);
});
test('Snowflake list predicates preserve value case and collation in every bound equality', async () => {
  const h = harness(json(result()));
  const values = ['Mixed', 'MIXED'];
  const rule = { ...security.policy.rowRules[0], predicate: { operator: 'in', column: 'TENANT', values } };
  await h.run({ ...read, security: { ...security, policy: { ...security.policy, rowRules: [rule] } } });
  const { statement, bindings } = JSON.parse(h.calls[0].body);
  assert.ok(statement.includes(`("TENANT" COLLATE 'utf8' = ? OR "TENANT" COLLATE 'utf8' = ?)`));
  assert.doesNotMatch(statement, /Mixed|MIXED| IN \(/);
  assert.deepEqual(Object.values(bindings).map(b => b.value), [read.tenantPredicate.value, ...values]);
});
test('Snowflake tenant policy, RLS, CLS, limits, principals, schema and cancellation fail before transport', async () => {
  const h = harness();
  await assert.rejects(h.run({ ...read, columns: ['PRIVATE'] }), { code: 'COLUMN_ACCESS_DENIED' });
  await assert.rejects(h.run({ ...read, security: { ...security, policy: { ...security.policy, rowRules: [] } } }), { code: 'ROW_ACCESS_DENIED' });
  await assert.rejects(h.run({ ...read, security: { ...security, userId: 'other' } }), { code: 'UNKNOWN_PRINCIPAL' });
  await assert.rejects(h.run({ ...read, tenantPredicate: { ...read.tenantPredicate, column: 'missing' } }), { code: 'INVALID_SECURITY_POLICY' });
  for (const source of [{ schema: '' }, { table: 'bad\0' }, { connectorId: 'postgresql' }])
    await assert.rejects(h.run({ ...read, source: { ...read.source, ...source } }), { code: 'INVALID_INPUT' });
  for (const bounds of [{ maxRows: '1;' }, { maxRows: -1 }, { cellChars: Infinity }])
    await assert.rejects(h.run(read, { ...limits, ...bounds }), { code: 'INVALID_INPUT' });
  await assert.rejects(h.run(read, limits, { signal: AbortSignal.abort() }), { code: 'EXECUTION_CANCELLED' });
  assert.equal(h.calls.length, 0);
});
test('Snowflake preserves NULLs and normalizes dates, NTZ and LTZ to UTC', async () => {
  for (const type of ['date', 'timestamp_ntz', 'timestamp_ltz']) {
    const value = result();
    value.resultSetMetaData.rowType[4].type = type;
    value.data[0][4] = type === 'date' ? '2024-02-29' : '2024-02-29T00:00:00.000Z';
    const h = harness(json(value));
    await h.run();
    assert.equal(h.rows[0][4], '2024-02-29T00:00:00.000Z');
  }
});
test('Snowflake treats the overflow row as a sentinel except on explicit bounded probes', async () => {
  const probe = { ...limits, allowProbeRow: true };
  const three = result([row, row, row]);
  await assert.rejects(harness(json(three)).run(), { code: 'OVERFLOW' });
  const h = harness(json(three));
  await h.run(read, probe);
  assert.equal(h.rows.length, 3);
  await assert.rejects(harness(json(result([row, row, row, row]))).run(read, probe), { code: 'OVERFLOW' });
  for (const large of [[...row.slice(0, -1), 'true'], ['z'.repeat(201), ...row.slice(1)]]) {
    const probeRead = harness(json(result([row, row, large])));
    await assert.rejects(probeRead.run(read, probe), { code: 'OVERFLOW' });
    assert.equal(probeRead.rows.length, 2);
  }
});
test('Snowflake refuses partial, malformed, oversized and unsupported responses', async () => {
  for (const mutate of [
    r => r.statementHandle = '../elsewhere', r => r.statementHandles = [handle], r => r.sqlState = '42000', r => r.code = 'bad',
    r => r.resultSetMetaData.partitionInfo = [], r => r.resultSetMetaData.partitionInfo = Array(1001).fill({ rowCount: 0 }),
    r => r.resultSetMetaData.partitionInfo[0].uncompressedSize = 64 * 1024 * 1024 + 1,
    r => r.resultSetMetaData.numRows = 0, r => r.resultSetMetaData.rowType[1].scale = 2,
    r => r.resultSetMetaData.rowType[0].name = 'V1', r => r.resultSetMetaData.rowType[5].type = 'text',
    r => r.data = [], r => r.data[0].pop(), r => r.data[0][1] = '1.5', r => r.data[0][2] = '1', r => r.data[0][3] = 'Infinity',
    r => r.data[0][4] = '2025-02-29T00:00:00.000+02:00', r => r.data[0][5] = 'unknown',
  ]) {
    const value = result();
    mutate(value);
    await assert.rejects(harness(json(value)).run(), invalid, mutate.toString());
  }
  const empty = result([]);
  await harness(json(empty)).run();
  empty.resultSetMetaData.rowType[0].type = 'variant';
  await assert.rejects(harness(json(empty)).run(), invalid);
  await assert.rejects(harness(json(result([row], [1, 1])), json([])).run(), invalid);
  await assert.rejects(harness(json(result([row], [1, 1])), json({ statementHandle: 'other', data: [row] })).run(), invalid);
  await assert.rejects(harness(new Response('{}', { headers: { 'Content-Length': String(64 * 1024 * 1024 + 1) } })).run(), invalid);
});
test('Snowflake rejects explicit partition errors even when the stated row count matches', async () => {
  const page = { data: [row], statementHandle: handle };
  for (const error of [{ code: '391908' }, { code: '000904', sqlState: '00000' }, { code: '090001', sqlState: '42000' }]) {
    const h = harness(json(result([row], [1, 1])), json({ ...page, ...error }));
    await assert.rejects(h.run(), invalid);
    assert.equal(h.rows.length, 1);
  }
  const h = harness(json(result([row], [1, 1])), json({ ...page, code: '090001', sqlState: '00000' }));
  await h.run();
  assert.deepEqual(h.rows, [expected, expected]);
});
test('Snowflake hides provider details and refuses redirects and replay', async () => {
  for (const response of [new Response('private malformed content'), json({ message: 'private' }, 422),
    new Response(null, { status: 302, headers: { Location: 'https://invalid.example/' } }), () => { throw Error('private'); }]) {
    const h = harness(response);
    await assert.rejects(h.run(), e => e.code === invalid.code && !/private|synthetic|example/.test(e.message));
    assert.equal(h.calls.length, 1);
  }
});
test('Snowflake aborts stalled transport, cancels the correct handle once and preserves sink errors', async () => {
  const abort = new AbortController();
  const h = harness(json(pending, 202), () => { abort.abort(); return new Promise(() => {}); }, json({}));
  await assert.rejects(h.run(read, limits, { signal: abort.signal }), { code: 'EXECUTION_CANCELLED' });
  assert.equal(h.calls[1].signal.aborted, true);
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[2].method, 'POST');
  assert.equal(h.calls[2].path, url + '/' + handle + '/cancel');
  const stalled = harness(() => new Promise(() => {}));
  await assert.rejects(stalled.run(read, limits, { executionMs: 20 }), { code: 'EXECUTION_CANCELLED' });
  assert.equal(stalled.calls[0].signal.aborted, true);
  assert.equal(JSON.parse(stalled.calls[0].body).timeout, 1);
  const consumer = harness(json(result())), error = new Error('consumer');
  consumer.sink.row = () => { throw error; };
  await assert.rejects(consumer.run(), e => e === error);
});
