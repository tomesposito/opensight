import test from 'node:test';
import assert from 'node:assert/strict';
import { GetWorkGroupCommand, StartQueryExecutionCommand, GetQueryExecutionCommand, GetQueryResultsCommand, StopQueryExecutionCommand } from '@aws-sdk/client-athena';
import { streamSourceAthena, validateAthenaConnection, executeAthena } from '@opensight/query-engine';
import { request } from './helpers.mjs';

const config = { regionEnv: 'REGION', databaseEnv: 'DATABASE', workGroupEnv: 'GROUP', outputLocationEnv: 'OUTPUT' };
const environment = { REGION: 'us-east-1', DATABASE: 'public', GROUP: 'reporting', OUTPUT: 's3://example-results/queries/', CATALOG: 'report-catalog' };
const federated = { ...config, catalogEnv: 'CATALOG' };
const settings = { BytesScannedCutoffPerQuery: 10_000_000, EnforceWorkGroupConfiguration: true, ResultConfiguration: { OutputLocation: environment.OUTPUT } };
const group = { State: 'ENABLED', Name: environment.GROUP, Configuration: settings };
const limits = { maxRows: 2, cellChars: 120 };
const columns = ['tenant', 'tag', 'qty', 'amount', 'day', 'paid'].map((name, i) => ({ name, type: ['STRING', 'STRING', 'INTEGER', 'DECIMAL', 'DATETIME', 'BOOLEAN'][i] }));
const source = { id: 'input', connectorId: 'athena', table: 'items', schema: 'public', columns, security: 'protected' };
const principals = [{ type: 'user', id: 'author' }];
const policy = { namespaceId: 'ns', dataSetArn: 'input', rowLevel: true, rowRules: [
  { id: 'one', principals, predicate: { column: 'day', operator: 'gte', value: '2026-01-02T00:00:00Z' } },
  { id: 'two', principals, predicate: { column: 'amount', operator: 'gt', value: 10 } },
] };
const security = { namespaceId: 'ns', userId: 'author', users: [{ id: 'author', namespaceId: 'ns' }], groups: [], policy };
const read = { source, columns: columns.slice(1).map(c => c.name), security, tenantPredicate: { column: 'tenant', operator: 'eq', value: "x' OR true --" } };
const metadata = ['varchar', 'bigint', 'decimal(8,2)', 'varchar', 'boolean', 'boolean'].map((Type, i) => ({ Name: i === 5 ? 'oversized' : 'v' + i, Type }));
const row = ['one', '9007199254740993', '20.3', '2026-01-01T12:00:00.000Z', 'true', 'false'];
const wire = values => ({ Data: values.map(v => v === null ? {} : { VarCharValue: v }) });
function result(rows = [row], fields = metadata, header = true) {
  return { ResultSet: { ResultSetMetadata: { ColumnInfo: fields }, Rows: [...(header ? [wire(fields.map(c => c.Name))] : []), ...rows.map(wire)] } };
}
function setup(handlers = {}) {
  const calls = [];
  let created = 0, destroyed = 0;
  const sink = { rows: [], start(columns) { this.columns = columns; }, row(values) { this.rows.push(values); }, oversized() { throw new Error('OVERFLOW'); } };
  const client = {
    async send(command, { abortSignal }) {
      calls.push(command);
      const handler = handlers[command.constructor.name];
      if (handler) return handler(command.input, abortSignal);
      if (command instanceof GetWorkGroupCommand) return { WorkGroup: group };
      if (command instanceof StartQueryExecutionCommand) return { QueryExecutionId: 'test-query' };
      if (command instanceof GetQueryExecutionCommand) return { QueryExecution: { Status: { State: 'SUCCEEDED' } } };
      if (command instanceof GetQueryResultsCommand) return result();
      if (command instanceof StopQueryExecutionCommand) return {};
      throw new Error('unexpected command');
    },
    destroy() { destroyed++; },
  };
  const connection = { config, environment, clientFactory({ region }) { assert.equal(region, 'us-east-1'); created++; return client; } };
  const run = (r = read, c = {}, l = limits, control) => streamSourceAthena(r, { ...connection, ...c }, l, sink, control);
  return { run, calls, sink, connection, get created() { return created; }, get destroyed() { return destroyed; } };
}

test('Athena source binds tenant outside user OR rules, projects allowed values and streams each page', async () => {
  const f = setup({ GetQueryResultsCommand: ({ NextToken }) => {
    if (!NextToken) return { ...result(), NextToken: 'p2' };
    assert.equal(f.sink.rows.length, 1);
    return result([['two', '20', null, null, 'false', 'false']], metadata, false);
  } });
  await f.run();
  assert.deepEqual(f.sink.columns, columns.slice(1));
  assert.deepEqual(f.sink.rows, [['one', '9007199254740993', 20.3, row[3], true], ['two', 20, null, null, false]]);
  assert.deepEqual(f.calls[0].input, { WorkGroup: 'reporting' });
  const start = f.calls[1].input;
  assert.deepEqual(start.QueryExecutionContext, { Database: 'public' });
  assert.deepEqual(start.ResultConfiguration, settings.ResultConfiguration);
  assert.deepEqual(start.ExecutionParameters, ["'x'' OR true --'", "'2026-01-02T00:00:00Z'", '10']);
  assert.match(start.QueryString, /FROM "public"\."items" WHERE \("tenant" = \?\) AND \(\("day" >= CAST\(REPLACE/);
  assert.match(start.QueryString, /OR "amount" > \?\)\) LIMIT 3/);
  assert.match(start.QueryString, /to_iso8601\(CAST\("day" AS TIMESTAMP\)\)/);
  assert.doesNotMatch(start.QueryString, /"tenant" AS|x' OR true|2026-/);
  assert.equal(f.calls[4].input.NextToken, 'p2'); assert.equal(f.destroyed, 1);
});

test('Athena federation passes the exact catalog, unquotes only safe identifiers, and never retries a failed query on the default catalog', async () => {
  const f = setup();
  await f.run(read, { config: federated });
  const start = f.calls[1].input;
  assert.deepEqual(start.QueryExecutionContext, { Database: 'public', Catalog: 'report-catalog' });
  assert.doesNotMatch(start.QueryString, /"|x' OR true/);
  assert.match(start.QueryString, /FROM public\.items WHERE \(tenant = \?\)/);
  assert.match(start.QueryString, /REPLACE\(REPLACE\(\?, 'T', ' '\), 'Z', ''\)/);
  assert.match(start.QueryString, /to_iso8601\(CAST\(day AS TIMESTAMP\)\) \|\| 'Z'/);
  const failed = setup({ StartQueryExecutionCommand() { throw new Error('private catalog name'); } });
  await assert.rejects(failed.run(read, { config: federated }), { code: 'EXECUTION_ERROR', message: '$.athena: Athena connection or query failed' });
  assert.equal(failed.calls.filter(c => c instanceof StartQueryExecutionCommand).length, 1);
  const visual = setup();
  await assert.rejects(executeAthena(request(), { ...visual.connection, config: federated }), { code: 'INVALID_CONNECTOR_CONFIG' });
  assert.equal(visual.created, 0);
});

test('Athena grants validate offline. Unsafe identifiers, wrong database, endpoint overrides and unresolved catalog fail before client construction', async () => {
  validateAthenaConnection(federated, environment, source);
  const f = setup();
  for (const [name, value] of [['OUTPUT', 'https://invalid.example/'], ['OUTPUT', 's3://u:p@bucket/'], ['REGION', 'us-east-1.example.org'], ['GROUP', '..//bad'], ['CATALOG', undefined], ['CATALOG', 'abc;DROP'], ['DATABASE', 'other']]) {
    const bad = { ...environment, [name]: value };
    assert.throws(() => validateAthenaConnection(federated, bad, source), /ConnectorError/);
    await assert.rejects(f.run(read, { config: federated, environment: bad }), /ConnectorError/);
  }
  for (const table of ['sales-data', 'orders;delete', 'a"b', 'a.b', 'CURRENT_USER', 'select']) {
    await assert.rejects(f.run({ ...read, source: { ...source, table } }, { config: federated }), { code: 'UNSUPPORTED_FEATURE' });
  }
  const bad = { ...source, columns: [...columns, { name: 'a"; --', type: 'STRING' }] };
  assert.throws(() => validateAthenaConnection(federated, environment, bad), { code: 'UNSUPPORTED_FEATURE' });
  await assert.rejects(f.run(read, { config: { ...config, endpoint: 'ENDPOINT' } }), { code: 'INVALID_CONNECTOR_CONFIG' });
  const denied = { ...policy, protectedColumns: ['qty'] };
  await assert.rejects(f.run({ ...read, security: { ...security, policy: denied } }), { code: 'COLUMN_ACCESS_DENIED' });
  await assert.rejects(f.run({ ...read, security: { ...security, policy: { ...policy, rowRules: [] } } }), { code: 'ROW_ACCESS_DENIED' });
  await assert.rejects(f.run(read, {}, limits, { signal: AbortSignal.abort() }), { code: 'EXECUTION_CANCELLED' });
  assert.equal(f.created, 0);
});

test('Athena source refuses a missing, disabled, uncapped, redirected or requester-pays workgroup before StartQueryExecution', async () => {
  const invalid = [undefined, { ...group, Name: 'other' }, { ...group, State: 'DISABLED' },
    ...[{}, { ...settings, BytesScannedCutoffPerQuery: 5 }, { ...settings, RequesterPaysEnabled: true },
      { ...settings, ResultConfiguration: { OutputLocation: 's3://another-bucket/' } },
      { ...settings, ManagedQueryResultsConfiguration: { Enabled: true } }].map(Configuration => ({ ...group, Configuration }))];
  for (const WorkGroup of invalid) {
    const f = setup({ GetWorkGroupCommand: () => ({ WorkGroup }) });
    await assert.rejects(f.run(), { code: 'INVALID_CONNECTOR_CONFIG' });
    assert.equal(f.calls.length, 1); assert.equal(f.destroyed, 1);
  }
});

test('Athena source stops on reported execution or destination drift before fetching results', async () => {
  for (const change of [
    { WorkGroup: 'other' }, { QueryExecutionContext: { Database: 'other' } },
    { QueryExecutionContext: { Catalog: 'AwsDataCatalog' } },
    { ResultConfiguration: { OutputLocation: 's3://example-results/queries-other/results.csv' } },
  ]) {
    const f = setup({ GetQueryExecutionCommand: () => ({ QueryExecution: { Status: { State: 'RUNNING' }, ...change } }) });
    await assert.rejects(f.run(read, { config: federated }), { code: 'EXECUTION_ERROR' });
    assert.ok(f.calls.at(-1) instanceof StopQueryExecutionCommand);
    assert.equal(f.calls.some(c => c instanceof GetQueryResultsCommand), false);
  }
});

test('Athena computes the row guard once for a 101-column projection with an existing opensight_guard column', async () => {
  const names = ['opensight_guard', ...Array.from({ length: 100 }, (_, i) => 'column_' + i)];
  const columns = names.map(name => ({ name, type: 'STRING' }));
  const fields = [...names.map((_, i) => ({ Name: 'v' + i, Type: 'varchar' })), metadata.at(-1)];
  const f = setup({ GetQueryResultsCommand: () => result([], fields) });
  await f.run({ ...read, source: { ...source, columns }, columns: names, security: { ...security, policy: { ...policy, rowLevel: false, rowRules: [] } }, tenantPredicate: undefined }, { config: federated });
  const sql = f.calls[1].input.QueryString;
  assert.match(sql, /CASE WHEN opensight_guard_ THEN NULL ELSE opensight_guard END AS v0/);
  assert.equal((sql.match(/COALESCE\(LENGTH/g) ?? []).length, 101);
  assert.ok(Buffer.byteLength(sql) < 262144);
});

test('Athena rejects schema drift even with no rows and refuses malformed guards, truncated pagination and oversize rows', async () => {
  for (const bad of [
    result([], [{ Name: 'v0', Type: 'bigint' }, ...metadata.slice(1)]),
    result([], [...metadata.slice(0, -1), { Name: 'overflow', Type: 'boolean' }]),
    result([[...row.slice(0, -1), null]]), { ...result(), NextToken: '' },
    result([[...row.slice(0, 3), '2026-02-30T00:00:00.000Z', 'false', 'false']]),
  ]) {
    const f = setup({ GetQueryResultsCommand: () => bad });
    await assert.rejects(f.run(), { code: 'EXECUTION_ERROR' }); assert.equal(f.destroyed, 1);
  }
  for (const rows of [[row, row, row], [[...row.slice(0, -1), 'true']], [['x'.repeat(130), ...row.slice(1)]]]) {
    const f = setup({ GetQueryResultsCommand: () => result(rows) });
    await assert.rejects(f.run(), /OVERFLOW/);
  }
  const sample = setup({ GetQueryResultsCommand: () => result([row, row, row]) });
  await sample.run(read, {}, { ...limits, allowProbeRow: true }); assert.equal(sample.sink.rows.length, 3);
  const extra = setup({ GetQueryResultsCommand: () => result([row, row, row, row]) });
  await assert.rejects(extra.run(read, {}, { ...limits, allowProbeRow: true }), /OVERFLOW/);
});

test('Athena hosted timeout aborts a stalled poll and attempts exactly one stop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const entered = Promise.withResolvers();
  const f = setup({ GetQueryExecutionCommand(input, signal) { entered.resolve(signal); return new Promise(() => {}); } });
  const pending = assert.rejects(f.run(read, {}, limits, { executionMs: 50_000 }), { code: 'EXECUTION_CANCELLED' });
  const transport = await entered.promise;
  t.mock.timers.tick(10_000); await pending;
  assert.equal(transport.aborted, true);
  assert.equal(f.calls.filter(c => c instanceof StopQueryExecutionCommand).length, 1);
  assert.equal(f.destroyed, 1);
});

test('Athena source preserves sink budget failures and stops a cancelled execution', async () => {
  const budget = new Error('budget exceeded'), f = setup();
  f.sink.row = () => { throw budget; };
  await assert.rejects(f.run(), e => e === budget); assert.equal(f.destroyed, 1);
  const controller = new AbortController();
  const cancelled = setup({ GetQueryExecutionCommand() { controller.abort(); return {}; } });
  await assert.rejects(cancelled.run(read, {}, limits, { signal: controller.signal }), { code: 'EXECUTION_CANCELLED' });
  assert.ok(cancelled.calls.at(-1) instanceof StopQueryExecutionCommand); assert.equal(cancelled.destroyed, 1);
});
