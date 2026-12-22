import test from 'node:test';
import assert from 'node:assert/strict';
import { DuckDBInstance } from '@duckdb/node-api';
import { PGlite } from '@electric-sql/pglite';
import { compilePrep, compilePrepJoinSample, diagnosePrepJoinDuckDb, prepJoinSampleResult, prepPreviewResult, previewPrepDuckDb } from '../dist/index.js';

const pipeline = (...steps) => ({ version: 1, input: 'points', steps });
const spine = (start, end, grain = 'day', column = 'dt') => ({ id: 'calendar', kind: 'dateSpine', config: { start, end, grain, column } });
const range = { left: 'v', rightLow: 'lo', rightHigh: 'hi' };
const keys = [{ left: 'k', right: 'k' }];
const join = config => ({ id: 'j', kind: 'join', config: { source: 'bands', joinType: 'inner', range, columns: [{ column: 'tag', name: 'band' }], ...config } });
const source = (id, types) => ({ id, table: id, security: 'unrestricted', connectorId: 'file',
  columns: Object.entries(types).map(([name, type]) => ({ name, type })) });
const inputs = [source('points', { v: 'INTEGER', k: 'STRING' }), source('bands', { lo: 'INTEGER', hi: 'INTEGER', k: 'STRING', tag: 'STRING' })];
const postgres = inputs.map(s => ({ ...s, connectorId: 'postgresql' }));

test('spines and range joins fail closed on collisions, excessive rows, missing conditions and mixed types', () => {
  for (const step of [spine('2024-01-01', '2024-01-03', 'day', 'V'), join({ range: { ...range, rightLow: 'k' } }),
    join({ range: { ...range, left: 'k' } }), join({ range: { ...range, rightHigh: 'missing' } })]) {
    assert.throws(() => compilePrep(pipeline(step), inputs), { code: 'PREP_SCHEMA_MISMATCH' });
  }
  const decimal = source('bands', { lo: 'INTEGER', hi: 'DECIMAL', tag: 'STRING' });
  assert.throws(() => compilePrepJoinSample(pipeline(join()), [inputs[0], decimal], 'j'), { code: 'PREP_SCHEMA_MISMATCH' });
  assert.throws(() => compilePrep(pipeline(spine('2000-01-01', '2027-05-19')), inputs), { code: 'PREP_LIMIT_EXCEEDED' });
  assert.throws(() => compilePrep(pipeline(spine('2024-01-01', '2024-01-01')), [{ ...inputs[0], security: 'protected' }]), { code: 'PREP_SECURITY_REJECTED' });
  const empty = join({ keys: [] }); delete empty.config.range;
  assert.throws(() => compilePrepJoinSample(pipeline(empty), inputs, 'j'), { code: 'INVALID_PREP_PIPELINE' });
});

test('Postgres binds spine dates and reuses the exact quoted join predicate for sampling', () => {
  const options = { dialect: 'postgres' };
  const series = compilePrep(pipeline(spine('2024-01-31', '2024-04-30', 'month', 'd"t')), postgres, options);
  assert.deepEqual(series.parameters, ['2024-01-31', '2024-04-30']);
  assert.match(series.sql, /AS "d""t" FROM generate_series\(CAST\(\$1 AS TIMESTAMP\), CAST\(\$2 AS TIMESTAMP\), INTERVAL '1 month'\)/);
  assert.doesNotMatch(series.sql, /2024|CROSS JOIN/);
  const p = pipeline(join({ keys, range: { ...range, inclusive: 'low' } }));
  for (const plan of [compilePrep(p, postgres, options), compilePrepJoinSample(p, postgres, 'j', options)]) {
    assert.match(plan.sql, /ON l\."k" = r\."k" AND l\."v" >= r\."lo" AND l\."v" < r\."hi"/);
  }
});

for (const dialect of ['duckdb', 'postgres']) test(`${dialect}: generated calendars, range joins and bounded match counts`, async t => {
  const duck = dialect === 'duckdb', sources = duck ? inputs : postgres;
  const instance = duck ? await DuckDBInstance.create(':memory:', { threads: '1' }) : new PGlite();
  const db = duck ? await instance.connect() : instance;
  t.after(async () => { if (duck) { db.closeSync(); instance.closeSync(); } else await db.close(); });
  const run = async sql => duck ? db.run(sql) : db.exec(sql);
  const preview = async (...steps) => {
    const p = pipeline(...steps);
    if (duck) return previewPrepDuckDb(db, p, sources);
    const plan = compilePrep(p, sources, { dialect });
    return prepPreviewResult(plan, (await db.query(plan.sql, plan.parameters)).rows);
  };
  const diagnose = async (...steps) => {
    const p = pipeline(...steps);
    if (duck) return diagnosePrepJoinDuckDb(db, p, sources, 'j');
    const plan = compilePrepJoinSample(p, sources, 'j', { dialect });
    return prepJoinSampleResult(plan, (await db.query(plan.sql, plan.parameters)).rows);
  };
  await run('CREATE TABLE points (v BIGINT, k VARCHAR); CREATE TABLE bands (lo BIGINT, hi BIGINT, k VARCHAR, tag VARCHAR)');
  await t.test('a spine replaces even empty input and steps from the previous calendar date at UTC midnight', async () => {
    for (const [grain, start, end, expected] of [
      ['day', '2024-02-28', '2024-03-01', ['2024-02-28', '2024-02-29', '2024-03-01']],
      ['day', '2026-03-01', '2026-03-01', ['2026-03-01']],
      ['week', '2025-12-24', '2026-01-08', ['2025-12-24', '2025-12-31', '2026-01-07']],
      ['month', '2024-01-31', '2024-04-28', ['2024-01-31', '2024-02-29', '2024-03-29']],
    ]) {
      const result = await preview(spine(start, end, grain));
      assert.deepEqual(result.columns, [{ name: 'dt', type: 'DATETIME' }]);
      assert.equal(result.totalRows, expected.length);
      assert.deepEqual(result.rows, expected.map(date => ({ dt: date + 'T00:00:00.000Z' })));
    }
    const count = { id: 'a', kind: 'aggregate', config: { groupBy: [], measures: [{ column: 'dt', aggregation: 'COUNT', name: 'n' }] } };
    assert.deepEqual((await preview(spine('2000-01-31', '2833-05-27', 'month'), count)).rows, [{ n: 10000 }]);
  });
  await run("INSERT INTO points VALUES (1,'a'),(2,'a'),(3,'b'),(4,'c'),(NULL,'a'); INSERT INTO bands VALUES (1,3,'a','A'),(NULL,4,'a','B'),(0,NULL,'c','C')");
  await t.test('inner, left and full range joins respect open and closed boundaries, keys and NULLs', async () => {
    for (const [inclusive, values] of [['both', [1,2,3]], ['low', [1,2]], ['high', [2,3]], ['neither', [2]]]) {
      const result = await preview(join({ keys: [], range: { ...range, inclusive } }));
      assert.deepEqual(result.rows.map(r => r.v).sort(), values);
      assert.ok(result.rows.every(r => r.band === 'A'));
    }
    const left = await preview(join({ joinType: 'left' }));
    assert.deepEqual(left.rows.map(r => `${r.v}:${r.band}`).sort(), ['1:A','2:A','3:A','4:null','null:null']);
    assert.deepEqual((await preview(join({ keys }))).rows.map(r => r.v).sort(), [1,2]);
    const full = await preview(join({ joinType: 'full' }));
    assert.equal(full.totalRows, 7);
    assert.deepEqual(full.rows.filter(r => r.v === null).map(r => r.band).sort(), ['B','C',null]);
  });
  await t.test('diagnostics distinguish fan-out in each direction, combined predicates and one-to-one matches', async () => {
    const manyLeft = await diagnose(join());
    assert.equal(manyLeft.maxLeftMultiplicity, 3); assert.equal(manyLeft.maxRightMultiplicity, 1); assert.equal(manyLeft.fanOut, true);
    await run("INSERT INTO bands VALUES (2,2,'b','D'),(1,2,'b','E'),(1,2,'b','E')");
    const onlyTwo = { id: 'f', kind: 'filter', config: { filters: [{ columnName: 'v', value: 2 }] } };
    assert.deepEqual(await diagnose(onlyTwo, join({ joinType: 'left' })), {
      basis: 'bounded-preview', sampleLimit: 10000, timedOut: false, matchedRows: 4, unmatchedLeft: 0, unmatchedRight: 2,
      fanOut: true, maxLeftMultiplicity: 1, maxRightMultiplicity: 4,
      leftRowsSampled: 1, rightRowsSampled: 6, leftTruncated: false, rightTruncated: false,
    });
    const unique = await diagnose(join({ keys, range: { ...range, inclusive: 'neither' } }));
    assert.equal(unique.matchedRows, 1); assert.equal(unique.unmatchedLeft, 4); assert.equal(unique.unmatchedRight, 5);
    assert.equal(unique.maxLeftMultiplicity, 1); assert.equal(unique.maxRightMultiplicity, 1); assert.equal(unique.fanOut, false);
    const empty = await diagnose({ ...onlyTwo, config: { filters: [{ columnName: 'v', values: [] }] } }, join());
    assert.equal(empty.matchedRows, 0); assert.equal(empty.unmatchedRight, 6); assert.equal(empty.maxLeftMultiplicity, 0); assert.equal(empty.fanOut, false);
  });
  await t.test('range probes are excluded and a generated calendar has its own truncation provenance', async () => {
    await run("DELETE FROM points; INSERT INTO points SELECT 2,'a' FROM generate_series(1,10001)");
    const d = await diagnose(join({ keys }));
    assert.equal(d.leftTruncated, true); assert.equal(d.leftRowsSampled, 10000); assert.equal(d.matchedRows, 10000);
    assert.equal(d.maxLeftMultiplicity, 10000); assert.equal(d.maxRightMultiplicity, 1);
    const dates = spine('2024-03-01','2024-03-03');
    const sameDate = { id: 'j', kind: 'join', config: { source: { step: dates.id }, joinType: 'left', prefix: 'match_',
      range: { left: 'dt', rightLow: 'dt', rightHigh: 'dt' } } };
    const generated = await diagnose(dates, sameDate);
    assert.equal(generated.leftTruncated, false); assert.equal(generated.rightTruncated, false);
    assert.equal(generated.matchedRows, 3); assert.equal(generated.fanOut, false);
    assert.equal((await preview(dates, sameDate)).totalRows, 3);
  });
});
