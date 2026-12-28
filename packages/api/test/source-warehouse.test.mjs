import test from 'node:test';
import assert from 'node:assert/strict';
import { streamSourceAthena, streamSourceSnowflake } from '@opensight/query-engine';
import { WarehouseSources } from '../dist/source-warehouse.js';
import { HostedSources } from '../dist/hosted-sources.js';
import { HostedData } from '../dist/hosted-data.js';
import { HostedPrep } from '../dist/hosted-prep.js';
import { sourceBody, sourceEndpoints } from '../dist/source-schema.js';
import { sourceFixture, policy } from './source-helpers.mjs';
import { authFixture } from './hosted-helpers.mjs';
import { serving } from './source-s3-helpers.mjs';

const configs = {
  athena: { databaseEnv: 'DB', regionEnv: 'REGION', workGroupEnv: 'GROUP', outputLocationEnv: 'OUTPUT' },
  snowflake: { databaseEnv: 'DB', accountEnv: 'ACCOUNT', warehouseEnv: 'WAREHOUSE', roleEnv: 'ROLE', tokenEnv: 'ACCESS' },
};
const columns = [{ name: 'TENANT', type: 'STRING' }, { name: 'REGION', type: 'STRING' }, { name: 'AMOUNT', type: 'INTEGER' }];
const query = { dimensions: [], measures: [{ fieldId: 'total', columnName: 'AMOUNT', aggregation: 'SUM' }], filters: [] };
const scope = { tenantId: 'tenant-one', namespaceId: 'one', userId: 'admin' };
const grant = (connectorId, patch = {}) => ({ ...scope, connectorId, id: 'approved', table: 'SALES', schema: connectorId === 'snowflake' ? 'REPORTS' : 'reports', columns,
  allowBillableReads: true, config: configs[connectorId], ...patch });
const environment = (...grants) => ({ DB: grants[0]?.connectorId === 'snowflake' ? 'REPORTS' : 'reports',
  REGION: 'us-east-1', GROUP: 'reporting', OUTPUT: 's3://example-results/queries/',
  ACCOUNT: 'example-warehouse', WAREHOUSE: 'SYNTHETIC_WH', ROLE: 'READER', ACCESS: 'synthetic-credential',
  OPENSIGHT_WAREHOUSE_SOURCES: JSON.stringify(grants) });
const register = (connectorId, p = policy) => ({ connectorId, grantId: 'approved', policy: p });
const denied = { code: 'SOURCE_ENDPOINT_DENIED' };
const invalid = { code: 'SOURCE_ENDPOINT_CONFIG_INVALID' };

// Use the real adapters behind HostedData, replacing only the SDK or HTTPS exchange.
function transport(requests) {
  const output = environment().OUTPUT;
  const wire = values => ({ Data: values.map(VarCharValue => ({ VarCharValue })) });
  const client = {
    async send(command) {
      switch (command.constructor.name) {
        case 'GetWorkGroupCommand': return { WorkGroup: { Name: 'reporting', State: 'ENABLED', Configuration: {
          EngineVersion: { EffectiveEngineVersion: 'Athena engine version 3' },
          BytesScannedCutoffPerQuery: 10_000_000, EnforceWorkGroupConfiguration: true, ResultConfiguration: { OutputLocation: output } } } };
        case 'StartQueryExecutionCommand': requests.push(command.input); return { QueryExecutionId: 'synthetic' };
        case 'GetQueryExecutionCommand': return { QueryExecution: {
          QueryExecutionId: 'synthetic', Status: { State: 'SUCCEEDED' }, WorkGroup: 'reporting',
          EngineVersion: { EffectiveEngineVersion: 'Athena engine version 3' },
          QueryExecutionContext: { Database: 'reports', Catalog: 'awsdatacatalog' },
          ResultConfiguration: { OutputLocation: output + 'synthetic.csv' } } };
        case 'GetQueryResultsCommand': {
          const fields = ['varchar', 'varchar', 'bigint', 'boolean'].map((Type, i) => ({ Type, Name: i === 3 ? 'oversized' : 'v' + i }));
          return { ResultSet: { ResultSetMetadata: { ColumnInfo: fields }, Rows: [wire(fields.map(c => c.Name)), wire(['tenant-one', 'east', '17', 'false'])] } };
        }
        default: throw new Error('unexpected call');
      }
    }, destroy() {},
  };
  const request = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    const rowType = ['text', 'text', 'fixed', 'boolean'].map((type, i) => ({ type, name: i === 3 ? 'OVERSIZED' : 'V' + i, scale: 0 }));
    return Response.json({ statementHandle: '00000000-0000-0000-0000-000000000001', code: '090001', sqlState: '00000',
      data: [['tenant-one', 'east', '17', 'false']], resultSetMetaData: { numRows: 1, format: 'jsonv2', rowType, partitionInfo: [{ rowCount: 1 }] } });
  };
  return {
    athena: (read, c, ...args) => streamSourceAthena(read, { ...c, clientFactory: () => client }, ...args),
    snowflake: (read, c, ...args) => streamSourceSnowflake(read, { ...c, request }, ...args),
  };
}
function hosted(f, grants, requests, cache) {
  const registry = new WarehouseSources(environment(...grants), transport(requests));
  return new HostedData(new HostedSources(f.metadata, f.key, [], f.clock, undefined, undefined, registry), undefined, f.budgets, cache);
}
for (const id of Object.keys(configs)) {
  test(id + ' grants pin scope, target and explicit cost consent before any provider access', async t => {
    const g = grant(id), env = environment(g);
    assert.throws(() => new WarehouseSources(environment(g, g)), invalid);
    for (const patch of [{ tenantId: undefined }, { namespaceId: '*' }, { userId: undefined }, { tenantColumn: 'AMOUNT' },
      { table: 'sales;DROP' }, { allowBillableReads: false }, { allowBillableReads: undefined }, { credentials: {} }, { config: {} }])
      assert.throws(() => new WarehouseSources(environment({ ...g, ...patch })), invalid);
    assert.throws(() => sourceEndpoints({ OPENSIGHT_SOURCE_ENDPOINTS: JSON.stringify([{ id: 'bypass', connectorId: id, host: 'example.invalid', database: 'reports', port: 443, tls: true }]) }), invalid);
    const grants = new WarehouseSources(env), binding = grants.binding(scope, id, g.id);
    const other = id === 'athena' ? 'snowflake' : 'athena';
    assert.throws(() => grants.binding(scope, other, g.id), denied);
    for (const key of Object.keys(scope)) assert.throws(() => grants.binding({ ...scope, [key]: 'other' }, id, g.id), denied);
    for (const patch of [{ target: '' }, { schema: 'other' }, { table: 'OTHER' }, { columns: columns.slice(1) }])
      assert.throws(() => grants.check(scope, { ...binding, ...patch }), denied);
    for (const patch of [{ endpointId: 'x' }, { version: 3 }, { state: 'expired' }, { credentials: {} }, { target: 'short' }])
      assert.throws(() => sourceBody({ binding: { ...binding, ...patch }, policy }));
    assert.throws(() => sourceBody({ binding, secretId: 'wrong', policy }));
    assert.throws(() => new WarehouseSources({ ...env, GROUP: 'changed', ROLE: 'CHANGED' }).check(scope, binding), denied);
    assert.doesNotThrow(() => new WarehouseSources({ ...env, ACCESS: 'rotated' }).check(scope, binding));
    assert.doesNotMatch(JSON.stringify({ grants, binding }), /synthetic-credential|example-warehouse|example-results/);
    const f = await sourceFixture(t), c = await f.login(), requests = [], data = hosted(f, [g], requests);
    for (const key of ['table', 'schema', 'columns', 'endpointId', 'config', 'role', 'credentials', 'sql', 'allowBillableReads'])
      await assert.rejects(data.createSource(c, 'denied', { ...register(id), [key]: 'x' }));
    await assert.rejects(data.createSource(c, 'denied', { ...register(id), policy: undefined }), { code: 'SOURCE_POLICY_REQUIRED' });
    await assert.rejects(data.createSource(await f.login('two'), 'denied', register(id)), denied);
    await assert.rejects(data.createSource(await f.login('one', 'other'), 'denied', register(id)), denied);
    assert.equal(requests.length, 0);
  });

  test(id + ' authorized source registration, direct query, prepared chart, cache and revocation', async t => {
    const f = await sourceFixture(t), c = await f.login(), requests = [], g = grant(id), data = hosted(f, [g], requests);
    const summary = await data.createSource(c, 'sales', register(id));
    assert.deepEqual(Object.keys(summary).sort(), ['columns', 'connectorId', 'id', 'state', 'version']);
    const stored = await data.sources.get(c, 'sales');
    assert.equal(stored.secretId, undefined);
    assert.equal((await data.discover(c))[0].available, true);
    await assert.rejects(data.sources.bind(c, 'sales', { expectedVersion: 1, table: 'OTHER' }), { code: 'SOURCE_BINDING_IMMUTABLE' });
    await assert.rejects(data.sources.rotate(c, 'sales', { expectedVersion: 1, credentials: {} }), { code: 'SOURCE_ROTATION_UNSUPPORTED' });
    assert.equal(requests.length, 0);
    const direct = await data.execute(c, 'sales', 'query', { query });
    assert.deepEqual(direct.rows, [{ total: 17 }]);
    await data.refresh(c, 'sales');
    const count = requests.length;
    assert.deepEqual(await data.execute(c, 'sales', 'query', { query, mode: 'BLAZE' }), direct);
    assert.equal(requests.length, count);
    const prep = new HostedPrep(data);
    await prep.save(c, 'prepared', { name: 'Report', pipeline: { version: 1, input: 'sales', steps: [] }, expectedVersion: 0 });
    assert.deepEqual((await prep.execute(c, 'prepared', 'query', query)).rows, direct.rows);
    const n = requests.length;
    for (const next of [[], [{ ...g, table: 'OTHER' }]]) {
      const revoked = hosted(f, next, requests, data.cache);
      assert.equal((await revoked.discover(c))[0].available, false);
      for (const mode of ['DIRECT_QUERY', 'BLAZE']) await assert.rejects(revoked.execute(c, 'sales', 'output', { mode }), denied);
      await assert.rejects(revoked.refresh(c, 'sales'), denied);
      await assert.rejects(new HostedPrep(revoked).execute(c, 'prepared', 'query', query));
    }
    assert.equal(requests.length, n);
    await data.sources.retire(c, 'sales', 1);
    await assert.rejects(data.schema(c, 'sales'), { code: 'SOURCE_RETIRED' });
  });

  test(id + ' source binds mandatory tenant and row filters and rejects protected column bypasses', async t => {
    const f = await sourceFixture(t), c = await f.login(), requests = [];
    const data = hosted(f, [grant(id, { tenantColumn: 'TENANT' })], requests);
    const restricted = { rowLevel: true, rowRules: [{ id: 'east', principals: [{ type: 'user', id: 'admin' }],
      predicate: { column: 'REGION', operator: 'eq', value: 'east' } }] };
    await data.createSource(c, 'filtered', register(id, restricted));
    await data.execute(c, 'filtered', 'output', {});
    const sql = requests[0].QueryString ?? requests[0].statement;
    assert.match(sql, /WHERE .*TENANT.* AND .*REGION/);
    assert.doesNotMatch(sql, /tenant-one|east/);
    const params = requests[0].ExecutionParameters ?? Object.values(requests[0].bindings).map(x => x.value);
    assert.deepEqual(params, id === 'athena' ? ["'tenant-one'", "'east'"] : ['tenant-one', 'east']);
    await data.sources.bind(c, 'filtered', { expectedVersion: 1, policy: { ...restricted, protectedColumns: ['AMOUNT'], columnGrants: [] } });
    await assert.rejects(data.execute(c, 'filtered', 'output', { columns: ['AMOUNT'] }), { code: 'COLUMN_ACCESS_DENIED' });
    await assert.rejects(data.admit(c, 'filtered', 'prep'), { code: 'PREP_SECURITY_REJECTED' });
    assert.equal(requests.length, 1);
  });
}

test('HTTP warehouse grant registration has no connection side effects or secret-bearing responses', async t => {
  const f = await authFixture(t), token = (await f.login()).token, actor = await f.auth.verify(token);
  const call = await serving(t, f, environment(grant('snowflake', { tenantId: f.tenant.tenantId, userId: actor.userId, namespaceId: actor.namespaceId })));
  const path = '/api/sources/warehouse';
  assert.equal((await call(path, 'PUT', register('snowflake'))).status, 401);
  assert.equal((await call(path, 'PUT', register('athena'), token)).status, 403);
  const result = await call(path, 'PUT', register('snowflake'), token);
  assert.equal(result.status, 201);
  const next = (await f.login()).token;
  const list = await call('/api/prep-sources', 'GET', undefined, next);
  assert.equal(list.body.find(s => s.id === 'warehouse').connectorId, 'snowflake');
  assert.doesNotMatch(JSON.stringify([list, result]), /grantId|example-warehouse|synthetic-credential|warehouseEnv|target|allowBillableReads/);
});
