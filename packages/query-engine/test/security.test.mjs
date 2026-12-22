import assert from 'node:assert/strict';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { executeLocal, planVisual, refreshLocal, validateGroupGraph } from '@opensight/query-engine';
import { evaluateSqlPlan } from '../dist/evaluate.js';
import { evaluatePlan } from '@opensight/query-engine/browser';
import { calculation, dimension, fixtureRoot, measure, read, request, wells } from './helpers.mjs';

export const rule = (id = 'east', predicate = { column: 'region', operator: 'eq', value: 'East' }, principals = [{ type: 'group', id: 'east-team' }]) => ({ id, predicate, principals });
export function secured() {
  const r = request('revenue-by-region'); r.analysis.Definition.FilterGroups = [];
  r.localData.security.dataset = 'protected';
  r.security = { namespaceId: 'default', userId: 'alice', users: ['alice', 'bob'].map(id => ({ id, namespaceId: 'default' })), groups: [{ id: 'east-team', namespaceId: 'default', userIds: ['alice'] }],
    policy: { namespaceId: 'default', dataSetArn: r.localData.dataSetArn, rowLevel: true, rowRules: [rule()] } };
  return r;
}
test('#515 a shared descendant is counted once, even in a deep group graph', () => {
  const namespaceId = 'default', depth = 15_000;
  const chain = Array.from({ length: depth }, (_, i) => ({
    namespaceId, id: String(i), userIds: [], groupIds: [String(i + 1)]
  }));
  chain.push({ namespaceId, id: String(depth), userIds: ['alice'] });
  chain.push({ namespaceId, id: 'second', userIds: ['bob'], groupIds: [String(depth)] });
  chain.push({ namespaceId, id: 'all', userIds: ['alice'], groupIds: ['0', 'second'] });
  const graph = validateGroupGraph(chain);
  assert.equal(graph.groupsForUser({ namespaceId, userId: 'alice' }).size, chain.length);
  assert.deepEqual(graph.groupsForUser({ namespaceId, userId: 'bob' }), new Set(['second', 'all']));
  assert.deepEqual(graph.usersInGroup(namespaceId, 'all'), new Set(['alice', 'bob']));
  assert.deepEqual(graph.usersInGroup(namespaceId, '0'), new Set(['alice']));
  chain[depth].groupIds = ['all'];
  assert.throws(() => validateGroupGraph(chain), { code: 'GROUP_MEMBERSHIP_CYCLE' });
});

test('#515 planners enforce nested groups within a namespace and reject malformed or cyclic contexts', () => {
  const r = secured();
  r.security.users.push({ id: 'alice', namespaceId: 'other' });
  r.security.groups = [
    { id: 'east-team', namespaceId: 'default', userIds: [], groupIds: ['child'] },
    { id: 'child', namespaceId: 'default', userIds: ['bob'] },
    { id: 'child', namespaceId: 'other', userIds: ['alice'] },
    { id: 'foreign', namespaceId: 'other', userIds: ['alice'] }
  ];
  for (const dialect of ['duckdb', 'postgres', 'mysql']) {
    const nested = structuredClone(r);
    assert.throws(() => planVisual(nested, { dialect }), { code: 'ROW_ACCESS_DENIED' });
    nested.security.userId = 'bob';
    assert.match(planVisual(nested, { dialect }).sql, /__opensight_security/);
    for (const [groupIds, code] of [
      [['east-team'], 'GROUP_MEMBERSHIP_CYCLE'], [['child'], 'GROUP_MEMBERSHIP_CYCLE'],
      [['foreign'], 'UNKNOWN_PRINCIPAL'], [['missing'], 'UNKNOWN_PRINCIPAL'],
      [null, 'INVALID_SECURITY_POLICY'], [['child', 'child'], 'INVALID_SECURITY_POLICY'],
      [Array.from({ length: 257 }, (_, i) => String(i)), 'INVALID_SECURITY_POLICY']
    ]) {
      nested.security.groups[1].groupIds = groupIds;
      assert.throws(() => planVisual(nested, { dialect }), { code });
    }
  }
});
for (const dialect of ['duckdb', 'postgres', 'mysql']) test(`#180 ${dialect} denied and missing columns have identical planner diagnostics`, () => {
  for (const expression of [undefined, '{revenue}', 'sumOver({revenue}, [], PRE_FILTER)']) {
    const denied = secured();
    if (expression) calculation(denied, expression);
    const missing = structuredClone(denied);
    denied.security.policy.protectedColumns = ['revenue'];
    const table = missing.dataSet.DataSet.PhysicalTableMap.sales.RelationalTable;
    table.InputColumns = table.InputColumns.filter(c => c.Name !== 'revenue');
    missing.dataSet.DataSet.OutputColumns = missing.dataSet.DataSet.OutputColumns.filter(c => c.Name !== 'revenue');
    let absent;
    assert.throws(() => planVisual(missing, { dialect }), error => {
      assert.equal(error.code, 'UNRESOLVED_BINDING');
      assert.equal(error.message, `${error.path}: unknown column: revenue`);
      absent = { code: error.code, message: error.message, path: error.path };
      return true;
    });
    assert.throws(() => planVisual(denied, { dialect }), absent);
  }
});
test('#420 execution: a calculation named after a denied column returns calculated values, never the denied column', async () => {
  const run = async (name, dependent = false) => {
    const r = secured();
    r.security.policy.protectedColumns = ['profit'];
    calculation(r, '{revenue} * 2', name);
    if (dependent) {
      r.analysis.Definition.CalculatedFields.push({ Name: 'double_it', DataSetIdentifier: 'sales_data', Expression: `{${name}} * 2` });
      wells(r).Values = [measure('double_it')];
    }
    return (await executeLocal(r, { dataRoot: fixtureRoot })).rows;
  };
  // East revenue sums to 500, so the row calculation sums to 1000 and a
  // dependent calculation to 2000; the denied physical profit column sums to
  // 65 and must never surface through the shared name.
  assert.deepEqual(await run('profit'), [{ region: 'East', profit: 1000 }]);
  assert.deepEqual(await run('missing'), [{ region: 'East', missing: 1000 }]);
  assert.deepEqual(await run('profit', true), [{ region: 'East', double_it: 2000 }]);
});
test('#429 execution: a text calculation named after a denied datetime column keeps its text value through post-processing', async () => {
  const run = async (name, expression) => {
    const r = secured();
    r.security.policy.protectedColumns = ['order_date'];
    r.analysis.Definition.CalculatedFields.push(
      { Name: name, DataSetIdentifier: 'sales_data', Expression: expression },
      // A table calculation forces postProcess, so the SQL-projected rows pass
      // through the shared evaluator that used to coerce by physical schema.
      { Name: 'window_total', DataSetIdentifier: 'sales_data', Expression: 'sumOver({revenue}, [], PRE_FILTER)' },
    );
    // The text value itself is a dimension, so a silent rewrite is visible in
    // the output (a strlen measure would be computed by SQL before the
    // evaluator ever sees the row, hiding the rewrite).
    wells(r).Category = [dimension('region'), dimension(name)];
    wells(r).Values = [measure('window_total')];
    assert.equal(planVisual(r).postProcess, true);
    return (await executeLocal(r, { dataRoot: fixtureRoot })).rows;
  };
  // East revenue sums to 500 pre-filter, so each row's window total is 500:
  // the Hardware group (3 rows) measures 1500, Software (2 rows) 1000, and
  // the single literal group (5 rows) 2500. Coercion by the physical
  // datetime schema throws on the concat text and silently rewrites the
  // date-shaped literal to a 24-char ISO timestamp. Denied and missing
  // names must behave the same.
  assert.deepEqual(await run('order_date', "concat({region}, ' / ', {category})"), [
    { region: 'East', order_date: 'East / Hardware', window_total: 1500 },
    { region: 'East', order_date: 'East / Software', window_total: 1000 },
  ]);
  assert.deepEqual(await run('missing', "concat({region}, ' / ', {category})"), [
    { region: 'East', missing: 'East / Hardware', window_total: 1500 },
    { region: 'East', missing: 'East / Software', window_total: 1000 },
  ]);
  assert.deepEqual(await run('order_date', "'2025-01-01'"), [{ region: 'East', order_date: '2025-01-01', window_total: 2500 }]);
  assert.deepEqual(await run('missing', "'2025-01-01'"), [{ region: 'East', missing: '2025-01-01', window_total: 2500 }]);
});
test('RLS executes in DuckDB and PostgreSQL before aggregates, with OR rules and AND predicates', async t => {
  const pg = new PGlite(); t.after(() => pg.close());
  await pg.exec('CREATE TABLE sales (order_id BIGINT, order_date TIMESTAMP, region TEXT, category TEXT, revenue DOUBLE PRECISION, profit DOUBLE PRECISION)');
  for (const line of read('sales.csv').trim().split('\n').slice(1)) await pg.query('INSERT INTO sales VALUES ($1,$2,$3,$4,$5,$6)', line.split(',').map(v => v === '' ? null : v));
  const run = async r => {
    const duck = await executeLocal(r, { dataRoot: fixtureRoot });
    const plan = planVisual(r, { dialect: 'postgres' });
    assert.match(plan.sql, /__opensight_security.*SELECT \* FROM "public"\."sales" WHERE/s);
    assert.doesNotMatch(plan.sql, /East|West|Hardware/);
    const pgRows = (await pg.query(plan.sql, [...plan.parameters])).rows;
    assert.deepEqual(plan.postProcess ? evaluateSqlPlan(plan, pgRows) : pgRows, duck.rows);
    return duck.rows;
  };
  const r = secured();
  assert.deepEqual(await run(r), [{ region: 'East', revenue: 500 }]);
  r.security.policy.rowRules.push(rule('west-hardware', { all: [{ column: 'region', operator: 'eq', value: 'West' }, { column: 'category', operator: 'in', values: ['Hardware'] }] }, [{ type: 'user', id: 'alice' }]));
  assert.deepEqual(await run(r), [{ region: 'East', revenue: 500 }, { region: 'West', revenue: 350 }]);
  r.security.policy.rowRules.push(rule('overlap'));
  assert.deepEqual(await run(r), [{ region: 'East', revenue: 500 }, { region: 'West', revenue: 350 }]);
  r.security.policy.rowRules = [rule('quoted', { column: 'region', operator: 'eq', value: "East' OR TRUE --" })];
  assert.deepEqual(await run(r), []);
  r.security.policy.rowRules = [rule('null', { any: [{ column: 'revenue', operator: 'is-null' }, { all: [{ column: 'order_date', operator: 'gte', value: '2025-04-01' }, { column: 'revenue', operator: 'gt', value: 0 }] }] })];
  await run(r);
  r.security.policy.rowRules = [rule()];
  calculation(r, 'sumOver({revenue}, [], PRE_FILTER)');
  assert.deepEqual(await run(r), [{ region: 'East', calculated: 2500 }]);
});
for (const dialect of ['duckdb', 'postgres', 'mysql']) test(`${dialect} RLS denies missing/unknown principals, unmatched policies and unresolved groups`, () => {
  for (const [change, code] of [
    [r => { delete r.security.userId; }, 'PRINCIPAL_REQUIRED'], [r => { r.security.userId = 'forged'; }, 'UNKNOWN_PRINCIPAL'],
    [r => { r.security.userId = 'bob'; }, 'ROW_ACCESS_DENIED'], [r => { r.security.policy.rowRules = []; }, 'ROW_ACCESS_DENIED'],
    [r => { r.security.groups[0].userIds.push('unknown'); }, 'UNKNOWN_PRINCIPAL'],
    [r => { r.security.policy.namespaceId = 'other'; }, 'NAMESPACE_ACCESS_DENIED'],
    [r => { r.security.policy.rowRules[0].principals[0].id = 'missing'; }, 'UNKNOWN_PRINCIPAL'],
  ]) { const r = secured(); change(r); assert.throws(() => planVisual(r, { dialect }), { code }); }
});
test('RLS precedes PRE_FILTER and cannot be evaluated or refreshed over unfiltered input', async () => {
  const r = secured(); calculation(r, 'sumOver({revenue}, [], PRE_FILTER)');
  assert.deepEqual((await executeLocal(r, { dataRoot: fixtureRoot })).rows, [{ region: 'East', calculated: 2500 }]);
  const plan = planVisual(r); assert.equal(plan.postProcess, true); assert.match(plan.sql, /__opensight_security/);
  assert.throws(() => evaluatePlan(plan, []), { code: 'SECURITY_REJECTED' });
  await assert.rejects(refreshLocal(r, { dataRoot: '/absent' }), { code: 'SECURITY_REJECTED' });
});

for (const dialect of ['duckdb', 'postgres', 'mysql']) test(`${dialect} CLS deny wins over user/group allows and checks every reachable dependency`, () => {
  const r = secured();
  r.security.policy.protectedColumns = ['revenue', 'profit'];
  r.security.policy.columnGrants = [
    { id: 'revenue', column: 'revenue', effect: 'allow', principals: [{ type: 'group', id: 'east-team' }] },
    { id: 'profit', column: 'profit', effect: 'allow', principals: [{ type: 'user', id: 'alice' }] },
    { id: 'deny', column: 'profit', effect: 'deny', principals: [{ type: 'group', id: 'east-team' }] },
  ];
  assert.doesNotThrow(() => planVisual(r, { dialect }));
  calculation(r, '{Indirect}');
  r.analysis.Definition.CalculatedFields.push({ Name: 'Indirect', DataSetIdentifier: 'sales_data', Expression: '{profit} + 1' });
  assert.throws(() => planVisual(r, { dialect }), { code: 'UNRESOLVED_BINDING' }); // #180: planner conceals denied-column existence.
  r.analysis.Definition.CalculatedFields.at(-1).Expression = 'sumOver({profit}, [], PRE_FILTER)';
  assert.throws(() => planVisual(r, { dialect }), { code: 'UNRESOLVED_BINDING' }); // #180: planner conceals denied-column existence.
  r.security.policy.columnGrants = r.security.policy.columnGrants.filter(g => g.id !== 'deny');
  assert.doesNotThrow(() => planVisual(r, { dialect }));
  r.security.policy.columnGrants = [];
  assert.throws(() => planVisual(r, { dialect }), { code: 'UNRESOLVED_BINDING' }); // #180: planner conceals denied-column existence.
});
for (const dialect of ['duckdb', 'postgres', 'mysql']) test(`${dialect} CLS rejects denied filters, dimensions, partitions and parameter filters`, () => {
  for (const change of [
    r => { r.security.policy.protectedColumns = ['region']; },
    r => { r.analysis.Definition.FilterGroups = request().analysis.Definition.FilterGroups; r.security.policy.protectedColumns = ['region']; r.visualId = 'total-revenue'; },
    r => { calculation(r, 'sumOver({revenue}, [{category}], PRE_FILTER)'); },
    r => { r.parameterDeclarations = [{ name: 'c', type: 'string', multiple: false }]; r.parameterBindings = { c: ['Hardware'] }; r.parameterFilters = [{ columnName: 'category', parameterName: 'c' }]; },
  ]) {
    const r = secured(); r.security.policy.protectedColumns = ['category']; change(r);
    assert.throws(() => planVisual(r, { dialect }), { code: 'UNRESOLVED_BINDING' }); // #180: planner conceals denied-column existence.
  }
});
test('CLS excludes unrequested denied physical columns from SQL multirow projections without dropping requested fields', async () => {
  const r = secured(); r.security.policy.protectedColumns = ['profit'];
  calculation(r, 'percentOfTotal(sum({revenue}))');
  for (const dialect of ['duckdb', 'postgres', 'mysql']) {
    const plan = planVisual(r, { dialect });
    assert.equal(plan.postProcess, true);
    assert.doesNotMatch(plan.sql, /"profit"/);
  }
  assert.deepEqual((await executeLocal(r, { dataRoot: fixtureRoot })).rows, [{ region: 'East', calculated: 1 }]);
});

test('both executors deny forged, omitted and unsupported security before file/connection access', async t => {
  const { Client } = await import('pg'); const { executePostgres } = await import('@opensight/query-engine');
  const connect = t.mock.method(Client.prototype, 'connect', () => { throw new Error('Must not connect'); });
  for (const [mutate, code] of [
    [r => { delete r.security; }, 'SECURITY_REJECTED'], [r => { delete r.security.userId; }, 'PRINCIPAL_REQUIRED'],
    [r => { r.security.userId = 'forged'; }, 'UNKNOWN_PRINCIPAL'], [r => { r.security.userId = 'bob'; }, 'ROW_ACCESS_DENIED'],
    [r => { r.security.policy.rowLevel = false; r.security.policy.rowRules = []; }, 'SECURITY_REJECTED'],
    [r => { r.security.policy.protectedColumns = ['revenue']; }, 'UNRESOLVED_BINDING'], // #180: planner conceals denied-column existence.
    [r => { r.security.policy.rowRules[0].predicate = { sql: 'TRUE' }; }, 'INVALID_SECURITY_POLICY'],
    [r => { r.security.policy.rowRules[0].predicate.value = null; }, 'INVALID_SECURITY_POLICY'],
    [r => { r.dataSet.DataSet.RowLevelPermissionDataSet = {}; }, 'SECURITY_REJECTED'],
    [r => { r.dataSource.DataSource.Permissions = []; }, 'SECURITY_REJECTED'],
  ]) {
    const r = secured(); mutate(r);
    await assert.rejects(executeLocal(r, { dataRoot: '/deliberately-absent' }), { code });
    await assert.rejects(executePostgres(r, { connectionString: 'postgres://unused.invalid/test' }), { code });
  }
  assert.equal(connect.mock.callCount(), 0);
});
test('Postgres executor sends the secured SQL and parameters to the driver', async t => {
  const { Client, types } = await import('pg'); const { executePostgres } = await import('@opensight/query-engine');
  t.mock.method(Client.prototype, 'connect', async () => {});
  const query = t.mock.method(Client.prototype, 'query', async config => typeof config === 'string' ? { rows: [] } : {
    fields: [{ name: 'region', dataTypeID: types.builtins.TEXT }, { name: 'revenue', dataTypeID: types.builtins.FLOAT8 }], rows: [['East', '500']],
  });
  const end = t.mock.method(Client.prototype, 'end', async () => {});
  const result = await executePostgres(secured(), { connectionString: 'postgres://unused.invalid/test' });
  const config = query.mock.calls[1].arguments[0];
  assert.match(config.text, /FROM "public"\."sales" WHERE \("region" = \$1\)/);
  assert.deepEqual(config.values, ['East']); assert.deepEqual(result.rows, [{ region: 'East', revenue: 500 }]); assert.equal(end.mock.callCount(), 1);
});
for (const dialect of ['duckdb', 'postgres', 'mysql']) test(`${dialect} malformed optional policies, excess nesting and unknown policy fields cannot disable protection`, () => {
  for (const mutate of [
    r => { r.security.policy.columnGrants = null; }, r => { r.security.policy.protectedColumns = null; },
    r => { r.security.policy.rowRules[0].predicate = { column: 'order_id', operator: 'eq', value: 1.5 }; },
    r => { r.security.policy.rowLevel = null; }, r => { r.security.policy.bypass = true; },
    r => { r.security.policy.rowRules.push(structuredClone(r.security.policy.rowRules[0])); },
    r => { for (let i = 0; i < 18; i++) r.security.policy.rowRules[0].predicate = { all: [r.security.policy.rowRules[0].predicate] }; },
  ]) {
    const r = secured(); mutate(r); assert.throws(() => planVisual(r, { dialect }), { code: 'INVALID_SECURITY_POLICY' });
  }
});
