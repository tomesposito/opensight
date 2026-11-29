import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { planVisual } from '@opensight/query-engine';
import { boundResultCells, resultBudget } from '../dist/result-budget.js';
import { calculation, dimension, measure, request, wells } from './helpers.mjs';

for (const dialect of ['mysql', 'redshift']) test(`${dialect} bounds the final dimension aliases and repeats the grouped ordering`, () => {
  const r = request('sales-table');
  const delimiter = dialect === 'mysql' ? '`' : '"';
  wells(r).GroupBy = [dimension('region', `area${delimiter}1`), wells(request('revenue-trend')).Category[0]];
  wells(r).Values = [measure('region', 'DISTINCT_COUNT', 'count'), measure('revenue', 'MAX', 'peak')];
  const plan = planVisual(r, { dialect });
  const bounded = boundResultCells(plan, { maxCellBytes: 1 });
  const area = `${delimiter}area${delimiter}${delimiter}1${delimiter}`;
  const measured = dialect === 'mysql' ? `CONVERT(${area} USING utf8mb4)` : area;
  const passthrough = ['month', 'count', 'peak'].map(name => delimiter + name + delimiter);
  const ordering = dialect === 'mysql' ? '1 ASC, 2 ASC' : '1 ASC NULLS FIRST, 2 ASC NULLS FIRST';
  assert.equal(bounded.sql, `SELECT CASE WHEN OCTET_LENGTH(${measured}) > 1 THEN '[' ELSE ${area} END AS ${area}, ${passthrough.join(', ')}\n` +
    `FROM (${plan.sql}) AS ${delimiter}__opensight_bounded${delimiter}\nORDER BY ${ordering}`);
  assert.equal(bounded.parameters, plan.parameters);
});

test('post-processing projects permitted source columns and pushed row calculations in planner order', () => {
  const r = request('revenue-by-region');
  calculation(r, 'upper({region})', 'label');
  calculation(r, 'percentOfTotal(sum({revenue}))');
  wells(r).Category = [dimension('label')];
  r.security = { namespaceId: 'default', userId: 'reader', users: [{ id: 'reader', namespaceId: 'default' }], groups: [],
    policy: { namespaceId: 'default', dataSetArn: r.localData.dataSetArn, rowLevel: false, rowRules: [], protectedColumns: ['category'] } };
  const plan = planVisual(r, { dialect: 'redshift' });
  assert.equal(plan.postProcess, true);
  const region = 'CASE WHEN OCTET_LENGTH("region") > 16384 THEN \'[cell too large]\' ELSE "region" END AS "region"';
  const label = 'CASE WHEN OCTET_LENGTH("label") > 16384 THEN \'[cell too large]\' ELSE "label" END AS "label"';
  assert.equal(boundResultCells(plan, {}).sql,
    `SELECT "order_id", "order_date", ${region}, "revenue", "profit", ${label}\nFROM (${plan.sql}) AS "__opensight_bounded"`);
});

test('string MIN/MAX and string-valued aggregate calculations retain NULL and bound multibyte output by bytes', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE labels (region TEXT)');
  const plan = planVisual(request(), { dialect: 'redshift' });
  // Model extrema over a physical string, a row expression, and a pre-aggregated expression.
  const extrema = { ...plan, sql: 'SELECT MIN(region) AS lo, MAX(UPPER(region)) AS hi, MAX(region) AS agg FROM labels',
    calculations: [{ name: 'upper_region', expression: { level: 'row', scalarType: 'string' } },
      { name: 'aggregate_region', expression: { level: 'aggregate', scalarType: 'string' } }],
    measures: [{ outputName: 'lo', columnName: 'region', aggregation: 'MIN' },
      { outputName: 'hi', columnName: 'upper_region', aggregation: 'MAX' },
      { outputName: 'agg', columnName: 'aggregate_region', aggregation: 'SUM' }] };
  const statement = db.prepare(boundResultCells(extrema, { maxCellBytes: 4 }).sql);
  const insert = db.prepare('INSERT INTO labels VALUES (?)');
  assert.deepEqual({ ...statement.get() }, { lo: null, hi: null, agg: null });
  insert.run('😀');
  assert.deepEqual({ ...statement.get() }, { lo: '😀', hi: '😀', agg: '😀' });
  insert.run('😀x');
  assert.deepEqual({ ...statement.get() }, { lo: '😀', hi: '[cel', agg: '[cel' });
  db.exec("DELETE FROM labels WHERE region = '😀'");
  assert.deepEqual({ ...statement.get() }, { lo: '[cel', hi: '[cel', agg: '[cel' });
});

test('projection and intake reject the same invalid cell limits', () => {
  const plan = planVisual(request(), { dialect: 'redshift' });
  for (const maxCellBytes of [0, -1, 1.5, 16385, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '1', null]) {
    const diagnostic = { code: 'INVALID_INPUT', path: '$.options.maxCellBytes' };
    assert.throws(() => boundResultCells(plan, { maxCellBytes }), diagnostic);
    assert.throws(() => resultBudget({ maxCellBytes }, 'redshift'), diagnostic);
  }
});
