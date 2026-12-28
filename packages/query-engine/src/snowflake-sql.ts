import { prepFail, type PrepColumn } from '@opensight/bundle-parser/prep';
import { validDateTime, type ParameterValue } from './parameters.js';
import { normalizePrepScalar } from './prep-executor.js';
import type { PrepReadLimits, PrepScalar } from './prep-stream.js';
import type { RowPredicate } from './security.js';
import { resolveSourceRead, type SourceRead } from './source-read.js';
import { fail, quoteIdentifier as quote } from './validation.js';

const resultError = (): never => prepFail('PREP_EXECUTION_FAILED', '$.source', 'Unexpected Snowflake result');
const timestamp = 'YYYY-MM-DD"T"HH24:MI:SS.FF3';
export const snowflakeParameters = {
  multi_statement_count: '1', timezone: 'UTC', rows_per_resultset: 0, client_result_chunk_size: 16,
  date_output_format: 'YYYY-MM-DD', timestamp_ntz_output_format: timestamp + '"Z"',
  timestamp_ltz_output_format: timestamp + '"Z"', timestamp_tz_output_format: timestamp + 'TZH:TZM',
};
type Binding = { type: 'TEXT' | 'FIXED' | 'REAL' | 'TIMESTAMP_NTZ'; value: string };
function bound(value: ParameterValue, type: string): Binding {
  if (type === 'datetime') return { type: 'TIMESTAMP_NTZ', value: String(BigInt(Date.parse(String(value))) * 1_000_000n) };
  if (type === 'boolean') fail('INVALID_SECURITY_POLICY', '$.security', 'Boolean predicates require a null check');
  if (typeof value === 'number') return { type: Number.isSafeInteger(value) ? 'FIXED' : 'REAL', value: String(value) };
  return { type: 'TEXT', value };
}
function name(value: unknown): string {
  // QUOTED_IDENTIFIERS_IGNORE_CASE can redirect a mixed-case quoted name to a
  // different object. The SQL API cannot pin that session setting. Never fold a grant.
  if (typeof value !== 'string' || !value.trim() || value.length > 255 || /[^\x20-\x7e]|[a-z]/.test(value))
    fail('INVALID_INPUT', '$.source', 'Expected an uppercase ASCII Snowflake identifier');
  return quote(value);
}
export interface SnowflakeTarget { schema: string; table: string; columns: readonly { name: string }[] }
export function validateSnowflakeTarget(target: SnowflakeTarget): void {
  name(target.schema);
  name(target.table);
  for (const column of target.columns) name(column.name);
}

/** Compile only the approved table and validated security predicates. Never accept SQL from the caller. */
export function snowflakeSourcePlan(read: SourceRead, limits: PrepReadLimits) {
  if (read.source.connectorId !== 'snowflake' || !read.source.schema) fail('INVALID_INPUT', '$.source', 'Expected a Snowflake source');
  for (const value of [limits.maxRows, limits.cellChars])
    if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) fail('INVALID_INPUT', '$.limits', 'Invalid source read limit');
  const { columns, physical, predicates } = resolveSourceRead(read);
  validateSnowflakeTarget({ ...read.source, schema: read.source.schema });
  const bindings: Record<string, Binding> = {};
  let count = 0;
  const predicate = (p: RowPredicate): string => {
    if ('all' in p) return '(' + p.all.map(predicate).join(' AND ') + ')';
    if ('any' in p) return '(' + p.any.map(predicate).join(' OR ') + ')';
    const type = physical.find(c => c.name === p.column)!.scalarType;
    const column = name(p.column) + (type === 'string' ? " COLLATE 'utf8'" : '');
    const bind = (v: ParameterValue): string => {
      if (++count > 4096) fail('INVALID_SECURITY_POLICY', '$.security', 'Too many Snowflake bindings');
      bindings[count] = bound(v, type);
      return '?';
    };
    if (p.operator === 'is-null' || p.operator === 'is-not-null') return column + (p.operator === 'is-null' ? ' IS NULL' : ' IS NOT NULL');
    // Bind each comparison separately so no server-side list binding is required.
    if (p.operator === 'in') return '(' + p.values.map(value => column + ' = ' + bind(value)).join(' OR ') + ')';
    if ('value' in p) return column + ' ' + ({ eq: '=', ne: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' })[p.operator] + ' ' + bind(p.value);
    return fail('INVALID_SECURITY_POLICY', '$.security', 'Unexpected predicate');
  };
  const maxRows = Math.min(100_000, limits.maxRows);
  const aliases = columns.map((_, i) => 'V' + i);
  const projection = columns.map((column, i) => name(column.name) + ' AS ' + aliases[i]).join(', ');
  const where = predicates.length ? ' WHERE ' + predicates.map(p => '(' + predicate(p) + ')').join(' AND ') : '';
  const source = 'SELECT ' + projection + ' FROM ' + name(read.source.schema) + '.' + name(read.source.table) + where + ' LIMIT ' + (maxRows + 1);
  // One guard expression for the whole row. Suppress oversized content before it reaches the transport.
  const lengths = aliases.map(a => 'COALESCE(LENGTH(TO_VARCHAR(' + a + ')), 0)').join(' + ');
  const guarded = 'SELECT ' + aliases.join(', ') + ', (' + lengths + ') > ' + limits.cellChars + ' AS OVERSIZED FROM (' + source + ') AS SOURCE_ROWS';
  const statement = 'SELECT ' + aliases.map(a => 'CASE WHEN OVERSIZED THEN NULL ELSE ' + a + ' END AS ' + a).join(', ')
    + ', OVERSIZED FROM (' + guarded + ') AS GUARDED_ROWS';
  return { columns, statement, bindings, maxRows };
}

/** Validate declared types on empty results too. The SQL API returns JSON strings or null. */
export function snowflakeTypes(raw: unknown, columns: PrepColumn[]): string[] {
  if (!Array.isArray(raw) || raw.length !== columns.length + 1) return resultError();
  return raw.map((field, i) => {
    if (field?.name !== (i === columns.length ? 'OVERSIZED' : 'V' + i) || typeof field.type !== 'string') return resultError();
    const type = field.type.toLowerCase();
    switch (columns[i]?.type ?? 'BOOLEAN') {
      case 'BOOLEAN': if (type !== 'boolean') return resultError(); break;
      case 'INTEGER': if (type !== 'fixed' || field.scale !== 0) return resultError(); break;
      case 'DECIMAL': if (type !== 'real' && type !== 'fixed') return resultError(); break;
      case 'STRING': if (type !== 'text') return resultError(); break;
      case 'DATETIME': if (!['date', 'timestamp_ntz', 'timestamp_ltz', 'timestamp_tz'].includes(type)) return resultError(); break;
    }
    return type;
  });
}
export function snowflakeScalar(value: unknown, column: PrepColumn, type: string): PrepScalar {
  if (value === null) return null;
  if (typeof value !== 'string') return resultError();
  switch (column.type) {
    case 'STRING': return value;
    case 'BOOLEAN': return value === 'true' ? true : value === 'false' ? false : resultError();
    case 'DATETIME': {
      const utc = type === 'timestamp_tz' ? value.replace(/[+-](?:0\d|1[0-4]):[0-5]\d$/, 'Z') : value;
      if ((type === 'date' ? utc.length !== 10 : utc.length !== 24) || !validDateTime(utc) ||
        (type === 'timestamp_tz' && utc === value) || !Number.isFinite(Date.parse(value))) return resultError();
      return new Date(value).toISOString();
    }
    case 'INTEGER':
      if (!/^-?\d{1,38}$/.test(value)) return resultError();
      break;
    case 'DECIMAL':
      if (value.length > 80 || !/^[+-]?\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?$/.test(value)) return resultError();
  }
  return normalizePrepScalar(value, column);
}
