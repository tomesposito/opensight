import type { BenchmarkEvidence, BenchmarkProvenance, BenchmarkResult } from './benchmark-scoring.js';
import { MetadataError } from './metadata-db.js';
import { identifier, object } from './metadata-resources.js';

export type BenchmarkRow = Record<string, string | number | boolean | null>;
export interface BenchmarkQuestion {
  question: string;
  expectedRows: BenchmarkRow[];
  orderSignificant?: boolean;
  notes?: string;
}
export interface BenchmarkInput { name: string; questions: BenchmarkQuestion[] }
export interface BenchmarkDataset { datasetId: string; datasetKind: 'dataset' | 'prepared-dataset' }
export interface BenchmarkSet extends BenchmarkInput, BenchmarkDataset { id: string; version: number }

function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw new MetadataError('BENCHMARK_TEXT_INVALID', 400);
  return value;
}

/** Column order is immaterial, but every row must describe the same columns.
 * Keep numeric, boolean and null cells intact through storage and reporting. */
export function benchmarkRows(value: unknown): BenchmarkRow[] {
  if (!Array.isArray(value) || value.length > 10000) throw new MetadataError('BENCHMARK_ROWS_INVALID', 400);
  let columns: string | undefined;
  for (const item of value) {
    const row = object(item), keys = Object.keys(row).sort();
    if (!keys.length || keys.length > 100) throw new MetadataError('BENCHMARK_ROWS_INVALID', 400);
    const signature = JSON.stringify(keys);
    columns ??= signature;
    if (signature !== columns) throw new MetadataError('BENCHMARK_ROWS_INVALID', 400);
    for (const key of keys) {
      text(key, 512);
      const cell = row[key];
      if (cell !== null && typeof cell !== 'string' && typeof cell !== 'boolean' && !Number.isFinite(cell)) {
        throw new MetadataError('BENCHMARK_CELL_INVALID', 400);
      }
    }
  }
  return value as BenchmarkRow[];
}

export function benchmarkInput(raw: unknown): BenchmarkInput {
  const body = object(raw, ['name', 'questions']);
  if (!Array.isArray(body.questions) || !body.questions.length || body.questions.length > 50) throw new MetadataError('BENCHMARK_QUESTIONS_INVALID', 400);
  const questions = body.questions.map((item: unknown) => {
    const q = object(item, ['question', 'expectedRows', 'orderSignificant', 'notes']);
    if (q.orderSignificant !== undefined && typeof q.orderSignificant !== 'boolean') throw new MetadataError('BENCHMARK_ORDER_INVALID', 400);
    return { question: text(q.question, 2000), expectedRows: benchmarkRows(q.expectedRows),
      ...(q.orderSignificant === undefined ? {} : { orderSignificant: q.orderSignificant }),
      ...(q.notes === undefined ? {} : { notes: text(q.notes, 2000) }) };
  });
  return { name: text(body.name, 256), questions };
}

export function benchmarkRecord(raw: unknown): BenchmarkInput & BenchmarkDataset {
  const { datasetKind, datasetId, ...input } = object(raw);
  if (datasetKind !== 'dataset' && datasetKind !== 'prepared-dataset') throw new MetadataError('BENCHMARK_DATASET_INVALID', 400);
  return { datasetKind, datasetId: identifier(datasetId), ...benchmarkInput(input) };
}

export interface StoredBenchmarkRun extends Omit<BenchmarkResult, 'outcomes'> {
  authorization: number; policy: number;
  outcomes: (BenchmarkEvidence & { provenance?: BenchmarkProvenance })[];
}
function invalidRun(): never { throw new MetadataError('BENCHMARK_RUN_INVALID', 400); }
function positive(value: unknown) { return Number.isSafeInteger(value) && Number(value) > 0; }

function validateProvenance(raw: unknown) {
  const source = object(raw, ['kind', 'verifiedAnswerId', 'version']);
  if (source.kind === 'provider') {
    object(source, ['kind']);
  } else if (source.kind === 'verified' && positive(source.version)) {
    identifier(source.verifiedAnswerId);
  } else invalidRun();
}

/** Persist only the public provider identity and result evidence. No provider
 * payload, credentials, prompts, raw errors or server-selected principals. */
export function benchmarkRunRecord(raw: unknown): StoredBenchmarkRun {
  const run = object(raw, ['setId', 'setVersion', 'datasetKind', 'datasetId', 'timestamp', 'configuration',
    'authorization', 'policy', 'total', 'passed', 'accuracy', 'outcomes']);
  identifier(run.setId); identifier(run.datasetId);
  if (!positive(run.setVersion) || !positive(run.authorization) || !positive(run.policy)
    || run.datasetKind !== 'dataset' && run.datasetKind !== 'prepared-dataset'
    || typeof run.timestamp !== 'string' || new Date(run.timestamp).toJSON() !== run.timestamp
    || !Array.isArray(run.outcomes) || !run.outcomes.length || run.outcomes.length > 50 || run.total !== run.outcomes.length) invalidRun();
  const config = object(run.configuration, ['mode', 'provider', 'model', 'version']);
  if (config.mode !== 'managed' && config.mode !== 'byo' || !Number.isSafeInteger(config.version) || Number(config.version) < 0) invalidRun();
  text(config.model, 2048); text(config.provider, 64);
  let passed = 0, sources = 0;
  for (const item of run.outcomes) {
    const outcome = object(item);
    text(outcome.question, 2000);
    if (Object.hasOwn(outcome, 'provenance')) {
      validateProvenance(outcome.provenance);
      sources++;
    }
    if (outcome.passed === true) { object(item, ['question', 'passed', 'provenance']); passed++; }
    else if (outcome.passed !== false) invalidRun();
    else if (outcome.errorCode !== undefined) {
      object(item, ['question', 'passed', 'errorCode', 'provenance']); identifier(outcome.errorCode);
    } else {
      object(item, ['question', 'passed', 'expectedRows', 'actualRows', 'provenance']);
      benchmarkRows(outcome.expectedRows); benchmarkRows(outcome.actualRows);
    }
  }
  // Legacy runs have no source information on any question.
  if (sources !== 0 && sources !== run.outcomes.length) invalidRun();
  if (run.passed !== passed || run.accuracy !== passed / run.outcomes.length) invalidRun();
  return raw as StoredBenchmarkRun;
}
