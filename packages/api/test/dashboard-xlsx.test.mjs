import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { dashboardExport, dashboardXlsx, DASHBOARD_XLSX_MAX_DATA_ROWS } from '../dist/dashboard-export.js';
import { MetadataError } from '../dist/metadata-db.js';

const visual = (visualId, rows = [], columns = ['amount']) => ({ sheetId: 'sheet', visualId, table: { columns, rows } });
const read = tables => XLSX.read(dashboardXlsx(tables), { type: 'buffer' });
const rejected = (code, status = 413) => error => error instanceof MetadataError && error.code === code && error.status === status;

test('#509 XLSX preserves literal text, numeric zero, nulls and headers without data', () => {
  const columns = ['=label', 'amount'], rows = [['=1+2', 0], ['0001', null], [null, -2.5]];
  const book = read([visual('details', rows, columns), visual('empty', [], columns)]);
  const sheet = book.Sheets['sheet-details'];
  assert.deepEqual(XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null }), [columns, ...rows]);
  assert.equal(sheet.A1.f, undefined);
  assert.equal(sheet.A2.f, undefined);
  assert.equal(sheet.B2.t, 'n');
  assert.equal(sheet.B3, undefined);
  assert.deepEqual(XLSX.utils.sheet_to_json(book.Sheets['sheet-empty'], { header: 1 }), [columns]);
  assert.throws(() => dashboardXlsx([]), rejected('DASHBOARD_EXPORT_NO_TABLES', 422));
});

test('#509 XLSX resolves sanitized, case-insensitive and truncated worksheet collisions in order', () => {
  const prefix = 'x'.repeat(25);
  const tables = ['a[]:*?/\\b', 'ab', 'AB', prefix + '1', prefix + '2'].map(id => visual(id));
  const expected = ['sheet-ab', 'sheet-ab-2', 'sheet-AB-3', 'sheet-' + prefix, 'sheet-' + prefix.slice(2) + '-2'];
  assert.deepEqual(read(tables).SheetNames, expected);
  assert.deepEqual(read(tables).SheetNames, expected);
});

test('#509 XLSX preserves literal Excel escapes and keeps decoded sheet names distinct', () => {
  const columns = ['_x0041_', '&amp;'], rows = [['_x005F_x0041_', '&#65;'], ['_x0041_x0042_', '_X002f_']];
  const book = read([visual('A', [[1]]), visual('_x0041_', rows, columns), visual('-x0041_'), visual('_x002F_')]);
  assert.deepEqual(book.SheetNames, ['sheet-A', 'sheet--x0041_', 'sheet--x0041_-2', 'sheet--x002F_']);
  assert.equal(book.Sheets['sheet-A'].A2.v, 1);
  assert.deepEqual(XLSX.utils.sheet_to_json(book.Sheets['sheet--x0041_'], { header: 1 }), [columns, ...rows]);
});

test('#509 XLSX counts data rows per worksheet, rejecting the entire workbook on overflow', () => {
  assert.equal(DASHBOARD_XLSX_MAX_DATA_ROWS, 100_000);
  // Reuse one empty row to exercise the actual boundary without a large fixture.
  const rows = Array(DASHBOARD_XLSX_MAX_DATA_ROWS).fill([null]);
  rows[rows.length - 1] = [42];
  const tables = [visual('first', [[1]]), visual('last', rows)];
  assert.equal(read(tables).Sheets['sheet-last'].A100001.v, 42);
  rows.push([43]);
  assert.throws(() => dashboardXlsx(tables), rejected('DASHBOARD_EXPORT_ROW_LIMIT'));
});

test('#509 XLSX rejects data that would exceed Excel column or text limits', () => {
  const tooLarge = rejected('DASHBOARD_EXPORT_TOO_LARGE');
  assert.throws(() => dashboardXlsx([visual('wide', [], Array(16_385).fill('n'))]), tooLarge);
  assert.throws(() => dashboardXlsx([visual('long', [['a'.repeat(32_768)]])]), tooLarge);
  assert.throws(() => dashboardXlsx([visual('escaped', [['_x0041_'.repeat(3000)]])]), tooLarge);
});

test('#509 XLSX authorizes every visual on replay without rendering and bounds cumulative query results', async () => {
  const wireDefinition = { Sheets: [{ SheetId: 'sheet', Visuals: ['a', 'b'].map(VisualId => ({ KPIVisual: { VisualId } })) }] };
  const record = { id: 'sales', versions: [{ version: 1, wireDefinition }] };
  const calls = [];
  const backend = { query: async (_v, _d, id) => { calls.push(id); return { rows: [] }; } };
  const check = () => dashboardExport(backend, record, 1, 'xlsx', {}, true);
  assert.deepEqual(await check(), { bytes: Buffer.alloc(0), contentType: '', filename: 'sales-v1.xlsx' });
  assert.deepEqual(calls, ['a', 'b']);
  const result = { rows: [{ value: 'a'.repeat(8 * 1024 * 1024) }] };
  backend.query = async () => result;
  await assert.rejects(check(), rejected('DASHBOARD_EXPORT_TOO_LARGE'));
});

test('#509 XLSX rejects a finished workbook larger than 16 MiB', () => {
  // Distinct strings keep the XML escapes from being deduplicated by the shared string table.
  const text = Array.from({ length: 6000 }, (_, i) => String.fromCharCode(0x4e00 + i) + '&').join('');
  const rows = Array.from({ length: 600 }, (_, i) => [text + i]);
  assert.throws(() => dashboardXlsx([visual('large', rows)]), rejected('DASHBOARD_EXPORT_TOO_LARGE'));
});
