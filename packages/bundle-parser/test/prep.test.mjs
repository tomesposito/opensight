import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePrepPipeline, PrepError, parseBundleResource, parseQsBundle } from '../dist/index.js';
import { assembleQsBundle } from '../dist/browser.js';
const pipeline = { version: 1, input: 'source', steps: [{ id: 'rename', kind: 'rename', config: { column: 'old', name: 'new' } }] };
test('prep model validates typed steps and rejects unsupported configurations by name', () => {
  assert.deepEqual(validatePrepPipeline(pipeline), pipeline);
  for (const value of [{ ...pipeline, version: 2 }, { ...pipeline, extra: true }, { ...pipeline, steps: [...pipeline.steps, ...pipeline.steps] }, { ...pipeline, steps: [{ id: 's', kind: 'sql', config: {} }] }, { ...pipeline, steps: [{ id: 's', kind: 'rename', config: { column: 'x', name: 'y', ignored: true } }] }]) assert.throws(() => validatePrepPipeline(value), PrepError);
});
test('optional step names accept valid boundaries and leave absent names absent', () => {
  for (const name of ['A', 'Product Join', '2023 & 2024 Union', 'Calc – Clean Zip', 'x'.repeat(128)]) {
    const named = { ...pipeline, steps: [{ ...pipeline.steps[0], name }] };
    assert.deepEqual(validatePrepPipeline(named), named);
  }
  const parsed = validatePrepPipeline(pipeline);
  assert.equal(Object.hasOwn(parsed.steps[0], 'name'), false);
  assert.equal(Object.hasOwn(pipeline.steps[0], 'name'), false);
});
test('step names reject empty, padded, oversized, control-containing and non-string values at the name path', () => {
  for (const name of ['', ' ', ' Product Join', 'Product Join ', 'x'.repeat(129), 'Bad\0name', 'Bad\nname', 'Bad\tname', 'Bad\x1fname', null, 42, false, {}, undefined]) {
    assert.throws(() => validatePrepPipeline({ ...pipeline, steps: [{ ...pipeline.steps[0], name }] }),
      e => e instanceof PrepError && e.code === 'INVALID_PREP_PIPELINE' && e.path === '$.opensightPrep.steps[0].name');
  }
});
test('bundle import/export preserves step names and omitted names together', async () => {
  const p = { ...pipeline, steps: [
    { ...pipeline.steps[0], name: 'Clean region' },
    { id: 'select', kind: 'select', config: { columns: ['new'] } },
  ] };
  const resource = { resourceType: 'dataset', dataSetId: 'prepared', name: 'Prepared', physicalTableMap: {}, importMode: 'DIRECT_QUERY', opensightPrep: p };
  assert.deepEqual(parseBundleResource(resource), resource);
  const bundle = { members: [{ path: 'dataset/prepared.json', resource }] };
  const result = await parseQsBundle(await assembleQsBundle(bundle));
  assert.deepEqual(result, bundle);
  const steps = result.members[0].resource.opensightPrep.steps;
  assert.equal(steps[0].name, 'Clean region');
  assert.equal(Object.hasOwn(steps[1], 'name'), false);
});
test('dataset prep survives resource and ZIP import/export without losing ordered configuration', async () => {
  const resource = { resourceType: 'dataset', dataSetId: 'prepared', name: 'Prepared', physicalTableMap: {}, importMode: 'DIRECT_QUERY', opensightPrep: pipeline };
  assert.deepEqual(parseBundleResource(resource), resource);
  const bundle = { members: [{ path: 'dataset/prepared.json', resource }] };
  assert.deepEqual(await parseQsBundle(await assembleQsBundle(bundle)), bundle);
  assert.throws(() => parseBundleResource({ ...resource, opensightPrep: { ...pipeline, steps: [{ id: 's', kind: 'sql', config: {} }] } }), /UNSUPPORTED|unsupported/);
});

test('multi-input joins round-trip typed references and output modes through .qs archives', async () => {
  const p = { version: 1, input: { dataset: 'base' }, steps: [
    { id: 'joined', kind: 'join', config: { source: 'uploaded', joinType: 'full', keys: [{ left: 'id', right: 'id' }], prefix: 'uploaded_' } },
    { id: 'reuse', kind: 'join', config: { source: { step: 'joined' }, joinType: 'inner', keys: [{ left: 'id', right: 'id' }], columns: [{ column: 'uploaded_value', name: 'copy' }] } },
    { id: 'lookup', kind: 'join', config: { source: { dataset: 'lookup' }, joinType: 'right', keys: [{ left: 'id', right: 'id' }], prefix: 'lookup_' } },
  ] };
  const bundle = { members: [{ path: 'dataset/joined.json', resource: { resourceType: 'dataset', dataSetId: 'joined', name: 'Joined', physicalTableMap: {}, importMode: 'DIRECT_QUERY', opensightPrep: p } }] };
  assert.deepEqual(await parseQsBundle(await assembleQsBundle(bundle)), bundle);
  assert.deepEqual(validatePrepPipeline(p), p);
});
test('join reference and output validation rejects ambiguous, forward, repeated and malformed configs', () => {
  const join = { id: 'j', kind: 'join', config: { source: 'right', joinType: 'left', keys: [{ left: 'id', right: 'id' }], prefix: 'r_' } };
  const p = config => ({ version: 1, input: 'left', steps: [{ ...join, config: { ...join.config, ...config } }] });
  for (const config of [
    { source: { step: 'j' } }, { source: { step: 'later' } }, { source: {} }, { source: { dataset: 'd', step: 'j' } },
    { source: { dataset: 'd', security: 'unrestricted' } }, { source: { dataset: '' } }, { source: { cached: 'd' } },
    { prefix: '' }, { prefix: 'r_', columns: [{ column: 'id', name: 'id' }] }, { keys: [] },
    { keys: [{ left: 'id', right: 'id' }, { left: 'id', right: 'id' }] },
  ]) assert.throws(() => validatePrepPipeline(p(config)), e => e.code === 'INVALID_PREP_PIPELINE');
  assert.throws(() => validatePrepPipeline({ ...p({}), input: { step: 'j' } }), e => e.code === 'INVALID_PREP_PIPELINE');
  const noOutputs = p({}); delete noOutputs.steps[0].config.prefix;
  assert.throws(() => validatePrepPipeline(noOutputs), e => e.code === 'INVALID_PREP_PIPELINE');
});
test('import step budget caps source reads at 32 per workflow with a named limit error', () => {
  const appends = n => Array.from({ length: n }, (_, i) => ({ id: `a${i}`, kind: 'append', config: { source: `table${i}` } }));
  const p = n => ({ version: 1, input: 'left', steps: appends(n) });
  validatePrepPipeline(p(31)); // 1 input + 31 appends = 32 import steps: allowed
  assert.throws(() => validatePrepPipeline(p(32)), e => e.code === 'PREP_LIMIT_EXCEEDED' && /At most 32 import steps/.test(e.message));
});
test('step references do not consume the import step budget', () => {
  const join = i => ({ id: `j${i}`, kind: 'join', config: { source: 'right', joinType: 'left', keys: [{ left: 'id', right: 'id' }], prefix: `r${i}_` } });
  const stepRef = i => ({ id: `s${i}`, kind: 'join', config: { source: { step: `j${i}` }, joinType: 'left', keys: [{ left: 'id', right: 'id' }], prefix: `s${i}_` } });
  const steps = [];
  for (let i = 0; i < 16; i++) { steps.push(join(i), stepRef(i)); } // 16 imports + 16 step refs
  const p = { version: 1, input: 'left', steps };
  validatePrepPipeline(p); // 17 import steps total: allowed
  assert.throws(() => validatePrepPipeline({ version: 1, input: 'left', steps: Array.from({ length: 32 }, (_, i) => join(i)) }), e => e.code === 'PREP_LIMIT_EXCEEDED');
});

test('branch references and output are optional, preserved and strictly topological', () => {
  const select = id => ({ id, kind: 'select', config: { columns: ['new'] } });
  const p = { ...pipeline, output: 'rename', steps: [...pipeline.steps, select('a'), { ...select('b'), from: 'rename' }, { ...select('c'), from: 'b' }] };
  assert.deepEqual(validatePrepPipeline(p), p);
  assert.equal(JSON.stringify(validatePrepPipeline(pipeline)), JSON.stringify(pipeline));
  for (const from of ['unknown', 'b', 'c', '', null, 3, undefined]) {
    const bad = structuredClone(p); bad.steps[2].from = from;
    assert.throws(() => validatePrepPipeline(bad), e => e.code === 'INVALID_PREP_PIPELINE' && e.path.endsWith('.steps[2].from'));
  }
  assert.throws(() => validatePrepPipeline({ ...p, steps: [{ ...p.steps[0], from: 'rename' }] }), e => e.code === 'INVALID_PREP_PIPELINE');
  for (const output of ['unknown', '', null, 3, undefined]) assert.throws(() => validatePrepPipeline({ ...p, output }), e => e.code === 'INVALID_PREP_PIPELINE' && e.path.endsWith('.output'));
  assert.throws(() => validatePrepPipeline({ version: 1, input: 'source', steps: [], output: 'rename' }), e => e.code === 'INVALID_PREP_PIPELINE');
});
test('five distinct downstream consumers include implicit left inputs and join right references', () => {
  const select = id => ({ id, kind: 'select', config: { columns: ['new'] } });
  const p = { ...pipeline, steps: [...pipeline.steps, select('implicit'), ...Array.from({ length: 4 }, (_, i) => ({ ...select(`b${i}`), from: 'rename' }))] };
  validatePrepPipeline(p);
  assert.throws(() => validatePrepPipeline({ ...p, steps: [...p.steps, { ...select('sixth'), from: 'rename' }] }), e => e.code === 'PREP_LIMIT_EXCEEDED');
  const join = { id: 'join', kind: 'join', config: { source: { step: 'rename' }, joinType: 'left', keys: [{ left: 'new', right: 'new' }], prefix: 'r_' } };
  assert.throws(() => validatePrepPipeline({ ...p, steps: [...p.steps, join] }), e => e.code === 'PREP_LIMIT_EXCEEDED');
  // A step using the same upstream result on both sides is still one consumer.
  validatePrepPipeline({ ...p, steps: [...p.steps.slice(0, -1), { ...join, from: 'rename' }] });
});
test('from reuse does not consume the 32-source import budget', () => {
  const steps = Array.from({ length: 31 }, (_, i) => ({ id: `a${i}`, kind: 'append', config: { source: 'source' } }));
  steps.push(...Array.from({ length: 19 }, (_, i) => ({ id: `b${i}`, from: `a${i}`, kind: 'select', config: { columns: ['new'] } })));
  validatePrepPipeline({ version: 1, input: 'source', steps });
});

test('branch metadata round-trips through JSON and .qs without altering unrelated bundle content', async () => {
  const { parseBundleJson } = await import('../dist/browser.js');
  const p = { version: 1, input: 'unresolved-source', output: 'summary', steps: [
    { id: 'clean', name: 'Clean input', kind: 'select', config: { columns: ['region', 'amount'] } },
    { id: 'summary', kind: 'aggregate', config: { groupBy: ['region'], measures: [{ column: 'amount', name: 'total', aggregation: 'SUM' }] } },
    { id: 'detail', from: 'clean', kind: 'select', config: { columns: ['region'] } },
  ] };
  const resource = { resourceType: 'dataset', dataSetId: 'branches', name: 'Branches', physicalTableMap: {}, importMode: 'DIRECT_QUERY', opensightPrep: p, opaque: { keep: true } };
  const bundle = { members: [{ path: 'dataset/branches.json', resource }] };
  const parsed = parseBundleJson(new TextEncoder().encode(JSON.stringify(resource)));
  assert.deepEqual(parsed.members[0].resource, resource);
  assert.deepEqual(await parseQsBundle(await assembleQsBundle(bundle)), bundle);
  assert.equal(parsed.members[0].resource.opensightPrep.input, 'unresolved-source');
  assert.equal(Object.hasOwn(parsed.members[0].resource.opensightPrep.steps[1], 'from'), false);
});
test('JSON and .qs imports reject invalid branch references and output before granting any binding', async () => {
  const { parseBundleJson, parseQsBundle: parseBrowser } = await import('../dist/browser.js');
  const { zipSync } = await import('fflate');
  for (const p of [
    { ...pipeline, output: 'missing' },
    { ...pipeline, steps: [{ ...pipeline.steps[0], from: 'rename' }] },
    { ...pipeline, steps: [...pipeline.steps, { id: 'later', from: 'missing', kind: 'select', config: { columns: ['new'] } }] },
  ]) {
    const resource = { resourceType: 'dataset', dataSetId: 'invalid', name: 'Invalid', physicalTableMap: {}, opensightPrep: p };
    const bytes = new TextEncoder().encode(JSON.stringify(resource));
    assert.throws(() => parseBundleJson(bytes), e => /INVALID_PREP_PIPELINE/.test(e.code));
    for (const parse of [parseQsBundle, parseBrowser]) await assert.rejects(parse(zipSync({ 'dataset/invalid.json': bytes })), e => e.code === 'INVALID_PREP_PIPELINE');
  }
});

const windowPipeline = config => ({ version: 1, input: 'source', steps: [{ id: 'w', kind: 'window', config }] });
const windowBase = { name: 'position', function: 'rowNumber', partitionBy: [], orderBy: [{ column: 'id', direction: 'asc' }] };
test('window configs preserve structured functions, optional defaults and the separate advanced shape', () => {
  for (const config of [
    windowBase, { ...windowBase, orderBy: [] },
    ...['rank', 'denseRank'].map(fn => ({ ...windowBase, function: fn })),
    ...['runningTotal', 'runningAverage', 'movingSum', 'movingAverage', 'lag', 'lead'].map(fn => ({ ...windowBase, function: fn, valueColumn: 'amount' })),
    { ...windowBase, function: 'movingSum', valueColumn: 'amount', frameBefore: 0, frameAfter: 2 },
    { ...windowBase, function: 'lag', valueColumn: 'label', offset: 2 },
    { ...windowBase, function: 'ntile', buckets: 4 },
    { name: 'position', expression: 'ROW_NUMBER() OVER (ORDER BY id)' },
  ]) assert.deepEqual(validatePrepPipeline(windowPipeline(config)), windowPipeline(config));
});
test('window validation rejects unknown keys, mixed modes, malformed lists and function-specific settings', () => {
  const invalidConfigs = [
    { ...windowBase, function: 'median' }, { ...windowBase, name: ' bad' },
    { ...windowBase, sql: 'ignored' }, { ...windowBase, valueColumn: 'amount' },
    { ...windowBase, partitionBy: undefined }, { ...windowBase, orderBy: undefined },
    { ...windowBase, partitionBy: ['id', 'ID'] }, { ...windowBase, partitionBy: Array(257).fill('id') },
    { ...windowBase, orderBy: [{ column: 'id', direction: 'sideways' }] },
    { ...windowBase, orderBy: [{ column: 'id', direction: 'asc', nulls: 'first' }] },
    { ...windowBase, orderBy: [{ column: 'id', direction: 'asc' }, { column: 'ID', direction: 'desc' }] },
    { ...windowBase, orderBy: Array(257).fill({ column: 'id', direction: 'asc' }) },
    { ...windowBase, expression: 'ROW_NUMBER() OVER (ORDER BY id)' },
    { name: 'w', expression: '' }, { name: 'w', expression: 'x'.repeat(10001) },
    { name: 'w', expression: 'ROW_NUMBER() OVER ()', partitionBy: [] },
    { ...windowBase, function: 'ntile' }, { ...windowBase, function: 'runningTotal' },
    ...['frameBefore', 'frameAfter', 'offset', 'buckets'].map(key => ({ ...windowBase, [key]: 1 })),
  ];
  for (const [fn, key] of [['movingSum', 'frameBefore'], ['movingAverage', 'frameAfter'], ['ntile', 'buckets'], ['lag', 'offset'], ['lead', 'offset']]) {
    for (const value of [-1, 1.5, NaN, Infinity, 2147483648, '2', null, undefined, ...(key === 'buckets' || key === 'offset' ? [0] : [])]) {
      invalidConfigs.push({ ...windowBase, function: fn, ...(fn === 'ntile' ? {} : { valueColumn: 'amount' }), [key]: value });
    }
  }
  for (const config of invalidConfigs) assert.throws(() => validatePrepPipeline(windowPipeline(config)), e => e instanceof PrepError && e.code === 'INVALID_PREP_PIPELINE', JSON.stringify(config));
});

test('append duplicates is opt-in, strictly validated and absent on legacy pipelines', () => {
  const p = config => ({ version: 1, input: 'source', steps: [{ id: 'a', kind: 'append', config }] });
  for (const config of [{ source: 'other' }, { source: 'other', duplicates: 'keep' }, { source: 'other', duplicates: 'dedupe' }]) {
    assert.deepEqual(validatePrepPipeline(p(config)), p(config));
  }
  for (const duplicates of ['distinct', true, 0, null, undefined]) assert.throws(() => validatePrepPipeline(p({ source: 'other', duplicates })), e => e.code === 'INVALID_PREP_PIPELINE');
});

test('date spines require real ISO dates, ordered endpoints and a strict configuration', () => {
  const spine = config => ({ ...pipeline, steps: [{ id: 'calendar', kind: 'dateSpine', config: {
    column: 'day', start: '2024-02-29', end: '2024-02-29', grain: 'day', ...config,
  } }] });
  assert.deepEqual(validatePrepPipeline(spine({})), spine({}));
  for (const bad of [
    { start: '2023-02-29' }, { start: '0000-01-01' }, { start: '2024-2-28' }, { start: '2024-02-28T00:00:00Z' },
    { end: '2024-04-31' }, { end: '2024-02-28' }, { end: null }, { grain: 'hour' }, { column: ' date' }, { extra: true },
  ]) assert.throws(() => validatePrepPipeline(spine(bad)), { code: 'INVALID_PREP_PIPELINE' });
});
test('the spine limit permits exactly 10,000 rows at each grain including monthly clamping', () => {
  for (const [grain, start, last, excess] of [
    ['day', '2000-01-01', '2027-05-18', '2027-05-19'],
    ['week', '2000-01-01', '2191-08-26', '2191-08-27'],
    ['month', '2000-01-31', '2833-05-27', '2833-05-28'],
  ]) {
    const spine = end => ({ ...pipeline, steps: [{ id: 'calendar', kind: 'dateSpine', config: { start, end, grain, column: 'dt' } }] });
    validatePrepPipeline(spine(last));
    assert.throws(() => validatePrepPipeline(spine(excess)), { code: 'PREP_LIMIT_EXCEEDED' });
  }
});
test('join conditions accept a range alone or with keys and reject incomplete or unknown fields', () => {
  const join = config => ({ ...pipeline, steps: [{ id: 'j', kind: 'join', config: { source: 'right', prefix: 'r_', joinType: 'left', ...config } }] });
  const range = { left: 'n', rightLow: 'lo', rightHigh: 'hi' }, keys = [{ left: 'k', right: 'k' }];
  for (const config of [{ range }, { range, keys: [] }, { range, keys }, { keys }]) {
    assert.deepEqual(validatePrepPipeline(join(config)), join(config));
  }
  for (const bad of [{}, { keys: [] }, { range: null }, { range, keys: null }, { range, keys: [{ left: 'k' }] },
    { keys, range: { ...range, inclusive: 'yes' } }, { keys, range: { ...range, extra: true } },
    { range: { ...range, left: '' } }, { range: { ...range, rightLow: null } }, { range: { left: 'n', rightLow: 'lo' } }]) {
    assert.throws(() => validatePrepPipeline(join(bad)), { code: 'INVALID_PREP_PIPELINE' });
  }
});
