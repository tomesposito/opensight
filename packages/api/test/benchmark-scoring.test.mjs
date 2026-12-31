import test from 'node:test';
import assert from 'node:assert/strict';
import { rowsMatch, scoreBenchmark, MAX_RUN_BYTES, UnsupportedBenchmarkQuestion } from '../dist/benchmark-scoring.js';
import { AIError } from '../dist/ai-providers.js';

const config = { mode: 'managed', model: 'persona-grounded', provider: 'stub', version: 1 };
const provider = { kind: 'provider' };
const verified = { kind: 'verified', verifiedAnswerId: 'total', version: 2 };
const question = { question: 'Revenue', expectedRows: [{ amount: 10 }] };
const set = { name: 'Totals', datasetId: 'sales', datasetKind: 'prepared-dataset', id: 'daily', version: 2, questions: [question] };
test('#520 scoring normalizes displays without losing type, column identity or decimal precision', () => {
  assert.ok(rowsMatch([{ a: ' 1.000e1 ', b: ' Café ', c: true, d: null }], [{ b: 'Cafe\u0301', a: 10, c: true, d: null }]));
  assert.ok(rowsMatch([{ x: '-0.0' }, { x: '-0.1200' }, { x: '1e-9' }], [{ x: 0 }, { x: -0.12 }, { x: 0.000000001 }]));
  for (const [a, b] of [[null, 'null'], [0, false], [true, 'true'], ['', 0], ['001', 1], ['A', 'a'],
    ['9007199254740992', '9007199254740993'], [1, '1.0000000000000001']]) assert.equal(rowsMatch([{ a }], [{ a: b }]), false);
  assert.equal(rowsMatch([{ x: 1 }], [{ y: 1 }]), false);
  assert.equal(rowsMatch([{ x: 1 }], [{ x: 1, y: null }]), false);
});
test('#520 scoring compares multisets including duplicates, optional ordering and empty answers', () => {
  const a = { x: 1 }, b = { x: 2 };
  assert.ok(rowsMatch([], []));
  assert.ok(!rowsMatch([], [a]));
  assert.ok(!rowsMatch([a], []));
  assert.ok(rowsMatch([a, a, b], [b, a, a]));
  assert.ok(!rowsMatch([a, a, b], [b, a, b]));
  assert.ok(!rowsMatch([a, a, b], [b, a, a], true));
  assert.ok(rowsMatch([a, b], [a, b], true));
});
test('#520 run keeps mismatch evidence, scores unsupported questions as failures and executes the rest', async () => {
  const questions = [question, { ...question, question: 'Unknown' }, { ...question, question: 'Empty', expectedRows: [] }];
  const run = await scoreBenchmark({ ...set, questions }, config, async text => {
    if (text === 'Unknown') throw new AIError(422, 'O_UNSUPPORTED_QUESTION', 'private details');
    return text === 'Empty' ? { rows: [], provenance: provider } : { rows: [{ amount: '12.00' }], provenance: verified };
  });
  assert.deepEqual(run.outcomes, [
    { question: 'Revenue', passed: false, expectedRows: [{ amount: 10 }], actualRows: [{ amount: '12.00' }], provenance: verified },
    { question: 'Unknown', passed: false, errorCode: 'O_UNSUPPORTED_QUESTION', provenance: provider },
    { question: 'Empty', passed: true, provenance: provider },
  ]);
  assert.equal(run.accuracy, 1 / 3);
  assert.equal(run.total, 3);
  assert.equal(run.passed, 1);
  assert.equal(run.setVersion, 2);
  assert.equal(run.configuration, config);
  assert.equal(new Date(run.timestamp).toISOString(), run.timestamp);
});
test('#570 an unsupported verified interpretation retains its source without error details', async () => {
  const run = await scoreBenchmark(set, config, async () => { throw new UnsupportedBenchmarkQuestion('private details', verified); });
  assert.deepEqual(run.outcomes, [{ question: 'Revenue', passed: false, errorCode: 'O_UNSUPPORTED_QUESTION', provenance: verified }]);
});
test('#520 denial and oversized evidence abort scoring without partial results', async () => {
  await assert.rejects(scoreBenchmark(set, config, async () => { throw new AIError(403, 'SECURITY_REJECTED', 'denied'); }), { code: 'SECURITY_REJECTED' });
  await assert.rejects(scoreBenchmark(set, config, async () => ({ rows: [{ text: 'é'.repeat(MAX_RUN_BYTES / 2) }], provenance: provider })), { code: 'BENCHMARK_RUN_TOO_LARGE' });
});
