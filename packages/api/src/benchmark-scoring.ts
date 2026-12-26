import { AIError } from './ai-providers.js';
import type { BenchmarkDataset, BenchmarkRow, BenchmarkSet } from './benchmark-model.js';
import type { HostedAISettings } from './hosted-ai-settings.js';
import { MetadataError } from './metadata-db.js';

export type BenchmarkConfiguration = Awaited<ReturnType<HostedAISettings['configurationIdentity']>>;
export type BenchmarkOutcome = { question: string } & (
  { passed: true } |
  { passed: false; expectedRows: BenchmarkRow[]; actualRows: BenchmarkRow[] } |
  { passed: false; errorCode: string }
);
export interface BenchmarkResult extends BenchmarkDataset {
  setId: string; setVersion: number; timestamp: string; configuration: BenchmarkConfiguration;
  total: number; passed: number; accuracy: number; outcomes: BenchmarkOutcome[];
}

// Compare decimal displays exactly. Converting arbitrary strings to Number
// would silently equate nearby large identifiers and round small differences.
function normalized(value: BenchmarkRow[string]) {
  if (value === null || typeof value === 'boolean') return value;
  const text = String(value).trim().normalize('NFC');
  const decimal = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d{1,6}))?$/.exec(text);
  if (!decimal) return text;
  const fraction = decimal[3] ?? '';
  const digits = (decimal[2]! + fraction).replace(/^0+/, '');
  if (!digits) return ['0', 0];
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  const significant = digits.slice(0, end);
  return [decimal[1]! + significant, Number(decimal[4] ?? 0) - fraction.length + digits.length - significant.length];
}
function rowKey(row: BenchmarkRow): string {
  return JSON.stringify(Object.keys(row).sort().map(key => [key, normalized(row[key]!)]));
}
export function rowsMatch(expected: BenchmarkRow[], actual: BenchmarkRow[], orderSignificant = false): boolean {
  if (expected.length !== actual.length) return false;
  const left = expected.map(rowKey), right = actual.map(rowKey);
  if (!orderSignificant) { left.sort(); right.sort(); }
  return left.every((row, i) => row === right[i]);
}

export const MAX_RUN_BYTES = 2 * 1024 * 1024;

export async function scoreBenchmark(set: BenchmarkSet, configuration: BenchmarkConfiguration,
  execute: (question: string) => Promise<BenchmarkRow[]>): Promise<BenchmarkResult> {
  const outcomes: BenchmarkOutcome[] = [];
  let passed = 0, bytes = 0;
  for (const { question, expectedRows, orderSignificant } of set.questions) {
    let outcome: BenchmarkOutcome;
    try {
      const actualRows = await execute(question);
      if (rowsMatch(expectedRows, actualRows, orderSignificant)) {
        outcome = { question, passed: true };
        passed++;
      } else outcome = { question, passed: false, expectedRows, actualRows };
    } catch (error) {
      // A bad interpretation is a failed question. Authority changes, budget
      // denials, cancellation and infrastructure failures abort the run.
      if (!(error instanceof AIError) || !['O_UNSUPPORTED_QUESTION', 'O_INVALID_PROVIDER_RESPONSE', 'AI_INVALID_RESPONSE'].includes(error.code)) throw error;
      outcome = { question, passed: false, errorCode: error.code };
    }
    bytes += Buffer.byteLength(JSON.stringify(outcome));
    if (bytes > MAX_RUN_BYTES) throw new MetadataError('BENCHMARK_RUN_TOO_LARGE', 413);
    outcomes.push(outcome);
  }
  return { datasetId: set.datasetId, datasetKind: set.datasetKind, setId: set.id, setVersion: set.version, timestamp: new Date().toISOString(),
    configuration, total: outcomes.length, passed, accuracy: passed / outcomes.length, outcomes };
}
