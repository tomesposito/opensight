import mysql from 'mysql2';
import type { PrepColumn, PrepType } from '@opensight/bundle-parser/prep';
import { prepColumns } from './prep.js';
import { normalizePrepScalar } from './prep-executor.js';
import { boundedPrepSql, type ExecutionControl, type PrepReadLimits, type PrepSink } from './prep-stream.js';
import { planSourceRead, type SourceRead } from './source-read.js';
import { quoteIdentifier } from './validation.js';
import { redshiftType } from './redshift-sql.js';
import { executeRelational, type WireField } from './relational-driver.js';
import { catalogLimit as pageSize, type CatalogPhase, type CatalogResult } from './cloud-catalog.js';
import { mysqlFamily, relationalSettings, validName, RelationalError,
  type RelationalId, type RelationalSettings } from './relational-endpoint.js';

const failed = (): never => { throw new RelationalError('RELATIONAL_QUERY_FAILED'); };
const unsupported = (): never => { throw new RelationalError('RELATIONAL_UNSUPPORTED_COLUMNS'); };
const dialect = (id: RelationalId) => mysqlFamily(id) ? 'mysql' : id === 'postgresql' ? 'postgres' : 'redshift';

function catalog(c: RelationalSettings, phase: CatalogPhase): { sql: string; parameters?: string[] } {
  const limit = ' ORDER BY 1 LIMIT ' + (pageSize + 1);
  switch (phase) {
    case 'test': return { sql: 'SELECT 1' };
    case 'databases':
      if (mysqlFamily(c.id)) return { sql: 'SELECT schema_name FROM information_schema.schemata' + limit };
      if (c.id === 'redshift-manual') return { sql: 'SELECT database_name FROM svv_redshift_databases' + limit };
      return { sql: "SELECT datname FROM pg_catalog.pg_database WHERE datallowconn AND NOT datistemplate AND pg_catalog.has_database_privilege(datname, 'CONNECT')" + limit };
    case 'schemas': return { sql: 'SELECT schema_name FROM information_schema.schemata' + limit };
    case 'tables': return {
      sql: 'SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = '
        + (mysqlFamily(c.id) ? '?' : '$1') + " AND table_type IN ('BASE TABLE', 'VIEW')" + limit,
      parameters: [c.schema],
    };
    default: throw new RelationalError('RELATIONAL_SETTINGS_INVALID');
  }
}

export async function browsePersonalRelational(id: string, input: unknown, phase: CatalogPhase, control: ExecutionControl): Promise<CatalogResult> {
  const c = relationalSettings(id, input, phase);
  const items: CatalogResult['items'] = [];
  let count = 0;
  const fields = await executeRelational(c, { ...catalog(c, phase), row(values) {
    const [name, kind] = values;
    if (++count > pageSize + 1 || values.length !== (phase === 'tables' ? 2 : 1)) return failed();
    if (phase === 'test') {
      if (count !== 1 || name !== '1' && name !== 1) return failed();
      return;
    }
    if (!validName(c.id, name)) return failed();
    if (phase === 'tables' && kind !== 'VIEW' && kind !== 'BASE TABLE') return failed();
    if (count <= pageSize) items.push(phase === 'tables' ? { name, kind: kind === 'VIEW' ? 'view' : 'table' } : { name });
  } }, control);
  if (fields.length !== (phase === 'tables' ? 2 : 1) || phase === 'test' && count !== 1) return failed();
  return { items, truncated: count > pageSize };
}

function fieldType(id: RelationalId, field: WireField): PrepType {
  if (!Number.isInteger(field.type)) return unsupported();
  if (!mysqlFamily(id)) {
    if (id === 'postgresql' && field.type === 2950) return 'STRING'; // UUID
    try { return redshiftType(field.type); } catch { return unsupported(); }
  }
  const t = mysql.Types;
  switch (field.type) {
    case t.TINY: case t.SHORT: case t.INT24: case t.LONG: case t.LONGLONG: case t.YEAR: return 'INTEGER';
    case t.FLOAT: case t.DOUBLE: case t.DECIMAL: case t.NEWDECIMAL: return 'DECIMAL';
    case t.DATE: case t.TIMESTAMP: case t.DATETIME: return 'DATETIME';
    case t.TIME: return 'STRING';
    case t.STRING: case t.VAR_STRING: case t.VARCHAR: case t.ENUM: case t.SET:
    case t.TINY_BLOB: case t.MEDIUM_BLOB: case t.LONG_BLOB: case t.BLOB:
      return field.binary ? unsupported() : 'STRING'; // TEXT and BLOB share a type code.
    default: return unsupported();
  }
}

/** Read metadata directly from the chosen relation's zero-row projection.
 * This checks SELECT access even if its catalog entry is visible. */
export async function discoverPersonalRelational(id: string, input: unknown, control: ExecutionControl): Promise<PrepColumn[]> {
  const c = relationalSettings(id, input, 'source');
  const quote = (name: string) => quoteIdentifier(name, dialect(c.id));
  const sql = 'SELECT * FROM ' + quote(c.schema) + '.' + quote(c.table!) + ' LIMIT 0';
  const fields = await executeRelational(c, { sql, row: failed }, control);
  if (!fields.length || fields.length > 256) return unsupported();
  try {
    return prepColumns(fields.map(field => ({
      name: validName(c.id, field.name) ? field.name : unsupported(), type: fieldType(c.id, field),
    })), '$.columns');
  } catch { return unsupported(); }
}

/** Use only the sealed target. Resolve policy before DNS, then stream the
 * same quoted projection and overflow sentinel as operator-owned reads. */
export async function streamPersonalRelational(id: string, input: unknown, read: SourceRead, limits: PrepReadLimits,
  sink: PrepSink, control: ExecutionControl = {}): Promise<void> {
  const c = relationalSettings(id, input, 'source');
  const mysql = mysqlFamily(c.id);
  const source = { ...read.source, connectorId: c.id, schema: c.schema, table: c.table! };
  const plan = planSourceRead({ ...read, source }, limits, dialect(c.id), mysqlFamily(c.id) ? { mysqlVariant: c.id } : {});
  const sql = boundedPrepSql(plan, limits, dialect(c.id));
  let count = 0;
  sink.start(plan.columns);
  const fields = await executeRelational(c, { sql, parameters: plan.parameters, row(raw) {
    if (raw.length !== plan.columns.length + 1) return failed();
    const guard = raw[plan.columns.length];
    if (++count > limits.maxRows + (limits.allowProbeRow ? 1 : 0)
      || (mysql ? guard === 1 || guard === '1' : guard === 't')) sink.oversized();
    if (mysql ? guard !== 0 && guard !== '0' : guard !== 'f') return failed();
    const values = plan.columns.map((column, i) => normalizePrepScalar(raw[i], column));
    if (values.reduce<number>((size, value) => size + String(value ?? '').length, 0) > limits.cellChars) sink.oversized();
    sink.row(values);
  } }, control);
  if (fields.length !== plan.columns.length + 1) return failed();
  fields.forEach((field, i) => {
    const target = plan.columns[i];
    if (field.name !== (target ? 'v' + i : 'oversized')) return failed();
    const expected = target ? target.type === 'DATETIME' ? 'STRING' : target.type : mysql ? 'INTEGER' : 'BOOLEAN';
    if (fieldType(c.id, field) !== expected) return failed();
  });
}
