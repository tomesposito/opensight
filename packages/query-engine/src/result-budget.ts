import type { Measure, QueryPlan, ScalarType } from './types.js';
import { fail, QueryEngineError, quoteIdentifier, quoteLiteral } from './validation.js';

export interface ResultBudgetOptions {
  /** May only lower the hard 100,000-row result cap. Breaches fail, never truncate. */
  maxRows?: number;
  /** May only lower the hard 64 MiB cumulative raw-value cap. */
  maxBytes?: number;
  /** May only lower the hard 16 KiB per-cell raw-value cap. */
  maxCellBytes?: number;
}
function limit(value: number | undefined, maximum: number, path: string): number {
  if (value === undefined) return maximum;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) fail('INVALID_INPUT', path, 'Expected a positive integer within the execution limit');
  return value;
}
export function resolveResultLimits(options: ResultBudgetOptions): Required<ResultBudgetOptions> {
  return {
    maxRows: limit(options.maxRows, 100_000, '$.options.maxRows'),
    maxBytes: limit(options.maxBytes, 64 * 1024 * 1024, '$.options.maxBytes'),
    maxCellBytes: limit(options.maxCellBytes, 16 * 1024, '$.options.maxCellBytes'),
  };
}

const cellOverflowIndicator = '[cell too large]'; // ASCII so each character is one UTF-8 byte.

function measureType(plan: QueryPlan, measure: Measure): ScalarType {
  const calculation = plan.calculations.find(c => c.name === measure.columnName);
  if (calculation?.expression.level === 'aggregate') return calculation.expression.scalarType;
  if (measure.aggregation !== 'MIN' && measure.aggregation !== 'MAX') return 'number';
  return calculation?.expression.scalarType ?? plan.sourceColumns.find(c => c.name === measure.columnName)?.scalarType ?? 'unknown';
}

/** Bound only the final connector projection so grouping and numeric inputs see all rows. */
export function boundResultCells(plan: QueryPlan, options: ResultBudgetOptions): QueryPlan {
  const { maxCellBytes } = resolveResultLimits(options);
  const quote = (name: string) => quoteIdentifier(name, plan.dialect);
  const indicator = quoteLiteral(cellOverflowIndicator.slice(0, maxCellBytes));
  const project = (name: string, type: ScalarType) => {
    const column = quote(name);
    if (type !== 'string') return column;
    // mysql2 receives utf8mb4, which can use more bytes than the column's storage charset.
    const wireText = plan.dialect === 'mysql' ? `CONVERT(${column} USING utf8mb4)` : column;
    return `CASE WHEN OCTET_LENGTH(${wireText}) > ${maxCellBytes} THEN ${indicator} ELSE ${column} END AS ${column}`;
  };
  const projections = plan.postProcess ? [
    ...plan.sourceColumns.filter(c => !plan.deniedColumns?.includes(c.name)).map(c => project(c.name, c.scalarType)),
    ...plan.calculations.filter(c => c.expression.level === 'row').map(c => project(c.name, c.expression.scalarType)),
  ] : [
    ...plan.dimensions.map(d => project(d.outputName, d.scalarType)),
    ...plan.measures.map(m => project(m.outputName, measureType(plan, m))),
  ];
  const ordering = plan.postProcess ? [] : plan.dimensions.map((_, i) =>
    `${i + 1} ASC${plan.dialect === 'mysql' ? '' : ' NULLS FIRST'}`);
  const sql = `SELECT ${projections.join(', ')}\nFROM (${plan.sql}) AS ${quote('__opensight_bounded')}` +
    (ordering.length ? `\nORDER BY ${ordering.join(', ')}` : '');
  return { ...plan, sql };
}

/** Validate before connecting; charge each raw row before conversion or retention. */
export function resultBudget(options: ResultBudgetOptions, engine: 'redshift' | 'mysql'): (row: readonly unknown[]) => void {
  const { maxRows, maxBytes, maxCellBytes } = resolveResultLimits(options);
  let rows = 0, bytes = 0;
  const exceeded = (kind: string): never => { throw new QueryEngineError('EXECUTION_ERROR', `$.${engine}`, `${engine === 'redshift' ? 'Redshift' : 'MySQL'} result ${kind} limit exceeded`); };
  return raw => {
    if (++rows > maxRows) exceeded('row');
    for (const cell of raw) {
      const size = Buffer.isBuffer(cell) ? cell.byteLength : Buffer.byteLength(cell === null ? '' : String(cell), 'utf8');
      if (size > maxCellBytes) exceeded('cell byte');
      bytes += size;
      if (bytes > maxBytes) exceeded('byte');
    }
  };
}
