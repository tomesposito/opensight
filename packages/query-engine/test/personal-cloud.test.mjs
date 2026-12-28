import assert from 'node:assert/strict';
import test from 'node:test';
import { browsePersonalAthena, browsePersonalSnowflake, discoverPersonalAthena, streamPersonalAthena } from '@opensight/query-engine';

const credentials = { accessKeyId: 'A'.repeat(20), secretAccessKey: 'B'.repeat(40), sessionToken: 'synthetic-session' };
const base = { region: 'us-east-1', catalog: 'AwsDataCatalog', workGroup: 'readers', outputLocation: 's3://example-results/prefix/', ...credentials };
const athena = { ...base, database: 'example', table: 'orders' };
const EngineVersion = { EffectiveEngineVersion: 'Athena engine version 3' };
const group = { Name: base.workGroup, State: 'ENABLED', Configuration: {
  EngineVersion, BytesScannedCutoffPerQuery: 10_000_000, EnforceWorkGroupConfiguration: true,
  ResultConfiguration: { OutputLocation: base.outputLocation },
} };
const table = { Name: 'orders', TableType: 'EXTERNAL_TABLE', Columns: [{ Name: 'product', Type: 'string' },
  { Name: 'amount', Type: 'decimal(10,2)' }, { Name: 'sold', Type: 'boolean' }], PartitionKeys: [{ Name: 'year', Type: 'int' }] };
function provider(handlers = {}) {
  const calls = [], created = [];
  let destroyed = 0;
  function factory(config) {
    created.push(config);
    return {
      send(command, { abortSignal }) {
        const name = command.constructor.name;
        calls.push({ name, input: command.input, abortSignal });
        if (handlers[name]) return handlers[name](command.input, abortSignal);
        if (name === 'GetWorkGroupCommand') return { WorkGroup: group };
        if (name === 'GetTableMetadataCommand') return { TableMetadata: table };
        throw Error('unexpected command');
      },
      destroy() { destroyed++; },
    };
  }
  return { calls, created, factory, get destroyed() { return destroyed; } };
}
function verifySdk(config) {
  assert.deepEqual(config.credentials, credentials);
  assert.equal(config.ignoreConfiguredEndpointUrls, true);
  assert.equal(config.maxAttempts, 1);
  assert.equal(config.region, base.region);
  assert.equal(config.useDualstackEndpoint, true);
  assert.equal(config.endpoint, undefined);
}

test('Personal Athena uses isolated credentials, checks the workgroup and browses only metadata', async () => {
  const p = provider({
    ListDatabasesCommand: ({ NextToken }) => NextToken ? { DatabaseList: [{ Name: 'other' }] }
      : { DatabaseList: [{ Name: 'example', Description: 'private' }], NextToken: 'next' },
    ListTableMetadataCommand: () => ({ TableMetadataList: [table, { Name: 'by_year', TableType: 'VIRTUAL_VIEW', Parameters: { text: 'private' } }] }),
  });
  assert.deepEqual(await browsePersonalAthena(base, 'test', {}, p.factory), { items: [], truncated: false });
  assert.deepEqual(p.calls.map(c => c.name), ['GetWorkGroupCommand']);
  assert.deepEqual(await browsePersonalAthena(base, 'databases', {}, p.factory),
    { items: [{ name: 'example' }, { name: 'other' }], truncated: false });
  assert.deepEqual(p.calls.at(-1).input, { WorkGroup: 'readers', CatalogName: 'AwsDataCatalog', NextToken: 'next', MaxResults: 50 });
  assert.deepEqual(await browsePersonalAthena({ ...base, database: 'example' }, 'tables', {}, p.factory),
    { items: [{ name: 'orders', kind: 'table' }, { name: 'by_year', kind: 'view' }], truncated: false });
  assert.deepEqual(p.calls.at(-1).input, { WorkGroup: 'readers', CatalogName: 'AwsDataCatalog', DatabaseName: 'example', MaxResults: 50 });
  assert.deepEqual(await discoverPersonalAthena(athena, {}, p.factory), [
    { name: 'product', type: 'STRING' }, { name: 'amount', type: 'DECIMAL' }, { name: 'sold', type: 'BOOLEAN' }, { name: 'year', type: 'INTEGER' },
  ]);
  assert.deepEqual(p.calls.at(-1).input, { WorkGroup: 'readers', CatalogName: 'AwsDataCatalog', DatabaseName: 'example', TableName: 'orders' });
  assert.equal(p.calls.some(c => c.name === 'StartQueryExecutionCommand'), false);
  assert.equal(p.destroyed, 4);
  p.created.forEach(verifySdk);
});

test('Personal Athena refuses injected configuration, missing credentials and path confusion before client creation', async () => {
  const p = provider();
  for (const change of [{ region: 'us-east-1.example.org' }, { workGroup: 'a/b' }, { outputLocation: 'https://example.org/' },
    { outputLocation: 's3://user:pass@bucket/' }, { accessKeyId: undefined }, { secretAccessKey: '' }, { sessionToken: 'a\r\nb' },
    { clientFactory: p.factory }, { endpoint: 'http://example.org' }, { catalog: '' }, { credentials: {} }, { sql: 'SELECT 1' }, { database: 'bad' }])
    await assert.rejects(browsePersonalAthena({ ...base, ...change }, 'test', {}, p.factory), { code: 'ATHENA_SETTINGS_INVALID' });
  for (const phase of ['tables', 'schemas', 'unknown'])
    await assert.rejects(browsePersonalAthena(base, phase, {}, p.factory), { code: 'ATHENA_SETTINGS_INVALID' });
  for (const change of [{ schema: 'other' }, { table: '' }, { catalog: 'federated', table: 'select' }, { database: '../other' }])
    await assert.rejects(discoverPersonalAthena({ ...athena, ...change }, {}, p.factory), { code: 'ATHENA_SETTINGS_INVALID' });
  await assert.rejects(discoverPersonalAthena(athena, { signal: AbortSignal.abort() }, p.factory), { code: 'EXECUTION_CANCELLED' });
  assert.equal(p.created.length, 0);
});

test('Personal Athena enforces scan, output and engine checks before loading the catalog', async () => {
  for (const change of [{ EngineVersion: undefined }, { BytesScannedCutoffPerQuery: 1 }, { ResultConfiguration: {} },
    { ManagedQueryResultsConfiguration: { Enabled: true } }, { RequesterPaysEnabled: true }]) {
    const p = provider({ GetWorkGroupCommand: () => ({ WorkGroup: { ...group, Configuration: { ...group.Configuration, ...change } } }) });
    await assert.rejects(discoverPersonalAthena(athena, {}, p.factory), { code: 'ATHENA_WORKGROUP_INVALID' });
    assert.equal(p.calls.length, 1);
    assert.equal(p.destroyed, 1);
  }
});

test('Personal Athena bounds pages, detects pagination cycles, rejects schema mismatches and sanitizes errors', async () => {
  let count = 0;
  const p = provider({ ListDatabasesCommand: () => ({
    DatabaseList: Array.from({ length: 50 }, () => ({ Name: 'db_' + count++ })), NextToken: String(count) }) });
  const listing = await browsePersonalAthena(base, 'databases', {}, p.factory);
  assert.equal(listing.truncated, true);
  assert.equal(listing.items.length, 200);
  assert.equal(p.calls.length, 5);
  for (const page of [{ DatabaseList: [], NextToken: 'repeated' }, { DatabaseList: [{ Name: 'a' }, { Name: 'a' }] }, {}]) {
    const f = provider({ ListDatabasesCommand: () => page });
    await assert.rejects(browsePersonalAthena(base, 'databases', {}, f.factory), { code: 'ATHENA_CONNECTION_FAILED' });
  }
  for (const change of [{ Columns: [{ Name: 'unsupported', Type: 'array<string>' }] }, { PartitionKeys: [{ Name: 'PRODUCT', Type: 'string' }] }])
    await assert.rejects(discoverPersonalAthena(athena, {}, provider({ GetTableMetadataCommand: () =>
      ({ TableMetadata: { ...table, ...change } }) }).factory), { code: 'ATHENA_UNSUPPORTED_COLUMNS' });
  await assert.rejects(discoverPersonalAthena(athena, {}, provider({ GetTableMetadataCommand: () =>
    ({ TableMetadata: { ...table, Name: 'other' } }) }).factory), { code: 'ATHENA_TABLE_UNAVAILABLE' });
  for (const [name, code] of [['AccessDeniedException', 'ATHENA_AUTH_FAILED'], ['Error', 'ATHENA_CONNECTION_FAILED']]) {
    const f = provider({ GetWorkGroupCommand() { throw Object.assign(Error('private response'), { name }); } });
    await assert.rejects(discoverPersonalAthena(athena, {}, f.factory), { code, message: code });
  }
  const stalled = provider({ GetWorkGroupCommand: () => new Promise(() => {}) });
  await assert.rejects(discoverPersonalAthena(athena, { executionMs: 25 }, stalled.factory), { code: 'EXECUTION_CANCELLED' });
  assert.equal(stalled.calls[0].abortSignal.aborted, true);
  assert.equal(stalled.destroyed, 1);
});

test('Personal Athena reads only the sealed table with the supplied AWS identity and explicit catalog', async () => {
  const p = provider({
    StartQueryExecutionCommand: () => ({ QueryExecutionId: 'qid' }),
    GetQueryExecutionCommand: () => ({ QueryExecution: {
      QueryExecutionId: 'qid', EngineVersion, WorkGroup: base.workGroup, Status: { State: 'SUCCEEDED' },
      QueryExecutionContext: { Catalog: 'awsdatacatalog', Database: athena.database },
      ResultConfiguration: { OutputLocation: base.outputLocation + 'qid.csv' },
    } }),
    GetQueryResultsCommand: () => ({ ResultSet: {
      ResultSetMetadata: { ColumnInfo: [{ Name: 'v0', Type: 'varchar' }, { Name: 'oversized', Type: 'boolean' }] },
      Rows: [['v0', 'oversized'], ['product name', 'false']].map(values => ({ Data: values.map(VarCharValue => ({ VarCharValue })) })),
    } }),
  });
  const source = { id: 'source', connectorId: 'athena', schema: 'placeholder', table: 'placeholder',
    columns: [{ name: 'product', type: 'STRING' }], security: 'unrestricted' };
  const security = { namespaceId: 'ns', userId: 'user', users: [{ id: 'user', namespaceId: 'ns' }], groups: [],
    policy: { namespaceId: 'ns', dataSetArn: 'source', rowLevel: false, rowRules: [] } };
  const rows = [];
  await streamPersonalAthena(athena, { source, security, columns: ['product'] }, { maxRows: 10, cellChars: 100 },
    { start() {}, row: values => rows.push(values), oversized: () => assert.fail() }, {}, p.factory);
  verifySdk(p.created[0]);
  assert.deepEqual(rows, [['product name']]);
  assert.match(p.calls[1].input.QueryString, /FROM "example"\."orders" LIMIT 11/);
  assert.deepEqual(p.calls[1].input.QueryExecutionContext, { Database: 'example', Catalog: 'AwsDataCatalog' });
});

const snow = { account: 'org-account', warehouse: 'compute', role: 'reader', tokenType: 'OAUTH', token: 'synthetic' };
function snowQuery(keys, rows, calls) {
  return async (path, init) => {
    calls.push({ path, ...init, body: JSON.parse(init.body) });
    return Response.json({ statementHandle: '00000000-0000-0000-0000-000000000001', code: '090001', sqlState: '00000',
      data: rows, resultSetMetaData: { numRows: rows.length, rowType: keys.map(name => ({ name, type: 'text' })),
        format: 'jsonv2', partitionInfo: [{ rowCount: rows.length }] } });
  };
}
test('Personal Snowflake verifies the active role and warehouse and lists only names and kinds under the selected context', async () => {
  const calls = [], send = (data, phase, keys, rows) => browsePersonalSnowflake(data, phase, {}, snowQuery(keys, rows, calls));
  assert.deepEqual(await send(snow, 'test', ['ROLE_NAME', 'WAREHOUSE_NAME'], [['READER', 'COMPUTE']]), { items: [], truncated: false });
  assert.deepEqual(await send(snow, 'databases', ['name', 'comment'], [['ANALYTICS', 'private']]), { items: [{ name: 'ANALYTICS' }], truncated: false });
  const db = { ...snow, database: 'analytics' };
  assert.deepEqual(await send(db, 'schemas', ['name', 'database_name'], [['PUBLIC', 'ANALYTICS']]), { items: [{ name: 'PUBLIC' }], truncated: false });
  assert.deepEqual(await send({ ...db, schema: 'public' }, 'tables', ['kind', 'name', 'database_name', 'schema_name'],
    [['TABLE', 'ORDERS', 'ANALYTICS', 'PUBLIC'], ['VIEW', 'SUMMARY', 'ANALYTICS', 'PUBLIC']]),
    { items: [{ name: 'ORDERS', kind: 'table' }, { name: 'SUMMARY', kind: 'view' }], truncated: false });
  for (const call of calls) {
    assert.equal(call.path, 'https://org-account.snowflakecomputing.com/api/v2/statements?async=true');
    assert.equal(call.headers.Authorization, 'Bearer synthetic');
    assert.equal(call.redirect, 'error');
    assert.equal(call.body.warehouse, 'COMPUTE');
    assert.equal(call.body.role, 'READER');
  }
  assert.equal(calls[0].body.database, undefined);
  assert.equal(calls[0].body.schema, undefined);
  assert.deepEqual(calls.map(c => c.body.statement), [
    'SELECT CURRENT_ROLE() AS ROLE_NAME, CURRENT_WAREHOUSE() AS WAREHOUSE_NAME', 'SHOW TERSE DATABASES LIMIT 201',
    'SHOW TERSE SCHEMAS IN DATABASE "ANALYTICS" LIMIT 201', 'SHOW TERSE OBJECTS IN SCHEMA "ANALYTICS"."PUBLIC" LIMIT 201',
  ]);
});
test('Personal Snowflake rejects routing overrides, ambiguous names, wrong context and malformed responses', async () => {
  const calls = [], mock = (keys, rows) => snowQuery(keys, rows, calls);
  for (const change of [{ database: 'A' }, { environment: {} }, { account: 'example.invalid' }, { role: 'bad role' },
    { tokenType: 'BASIC' }, { sql: 'SHOW USERS' }, { request: () => {} }])
    await assert.rejects(browsePersonalSnowflake({ ...snow, ...change }, 'test', {}, mock([], [])), { code: 'SNOWFLAKE_SETTINGS_INVALID' });
  await assert.rejects(browsePersonalSnowflake({ ...snow, database: 'D', schema: 'A";DROP' }, 'tables', {}, mock([], [])),
    { code: 'SNOWFLAKE_SETTINGS_INVALID' });
  assert.equal(calls.length, 0);
  await assert.rejects(browsePersonalSnowflake(snow, 'test', {}, mock(['ROLE_NAME', 'WAREHOUSE_NAME'], [['OTHER', 'COMPUTE']])),
    { code: 'SNOWFLAKE_STATEMENT_FAILED' });
  await assert.rejects(browsePersonalSnowflake({ ...snow, database: 'D' }, 'schemas', {}, mock(['name', 'database_name'], [['PUBLIC', 'OTHER']])),
    { code: 'SNOWFLAKE_CONNECTION_FAILED' });
  for (const rows of [[['A'], ['A']], [['A', 'extra']], Array.from({ length: 202 }, (_, i) => ['DB' + i])])
    await assert.rejects(browsePersonalSnowflake(snow, 'databases', {}, mock(['name'], rows)), { code: 'SNOWFLAKE_CONNECTION_FAILED' });
  const listing = await browsePersonalSnowflake(snow, 'databases', {}, mock(['name'], Array.from({ length: 201 }, (_, i) => ['DB' + i])));
  assert.equal(listing.items.length, 200);
  assert.equal(listing.truncated, true);
  const unsupported = await browsePersonalSnowflake(snow, 'databases', {}, mock(['name'], [['Mixed'], ['GOOD']]));
  assert.deepEqual(unsupported, { items: [{ name: 'GOOD' }], truncated: true });
});
