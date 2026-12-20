import { diagnosePrepJoinDuckDb } from './prep-executor.js';
import { PrepJoinBudget } from './prep-join-diagnostics.js';
import { streamPrepDuckDb, withPrepTables, type PrepSink, type PrepReadLimits, type PrepMemoryTable } from './prep-stream.js';
import { previewPrepDuckDb, type PrepPreview, type PrepPreviewOptions } from './prep-executor.js';
import type { PrepSource } from './prep.js';
import { randomUUID } from 'node:crypto';
import { mkdir, chmod } from 'node:fs/promises';
import { dirname } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import * as XLSX from 'xlsx';
import { validateConnectorConfig } from './connectors.js';
import { quoteIdentifier as q } from './validation.js';

export type UploadType = 'INTEGER' | 'DECIMAL' | 'STRING' | 'DATETIME' | 'BOOLEAN';
export interface UploadColumn { name: string; type: UploadType }
export interface UploadRequest { config: unknown; data: Uint8Array; columns?: readonly UploadColumn[] }
export interface UploadSummary { id: string; rowCount: number; columns: readonly UploadColumn[]; delimiter?: string; sheet?: string; expiresAt?: string }
export interface UploadLifetime { ttlMs: number; now?: () => number }
type Cell = string | number | boolean | null;
export class UploadError extends Error {
  constructor(readonly code: 'INVALID_UPLOAD' | 'UPLOAD_SCHEMA_MISMATCH' | 'UPLOAD_LIMIT_EXCEEDED' | 'UPLOAD_NOT_FOUND' | 'UPLOAD_STAGING_FAILED', readonly path: string, message: string) {
    super(`${path}: ${message}`); this.name = 'UploadError';
  }
}
const invalid = (path: string, message: string): never => { throw new UploadError('INVALID_UPLOAD', path, message); };
const mismatch = (path: string, message: string): never => { throw new UploadError('UPLOAD_SCHEMA_MISMATCH', path, message); };
export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_ROWS = 100_000, MAX_COLUMNS = 256, MAX_BYTES = MAX_UPLOAD_BYTES;
/** Declared and actual uncompressed-size ceilings for XLSX (ZIP) members,
 * enforced before SheetJS parses anything — the same ceilings as
 * ZIP_LIMITS in @opensight/bundle-parser (member 16 MiB / total 64 MiB / 1000). */
const XLSX_MEMBER_BYTES = 16 * 1024 * 1024, XLSX_TOTAL_BYTES = 64 * 1024 * 1024, XLSX_MEMBERS = 1000;
const limit = (message: string): never => { throw new UploadError('UPLOAD_LIMIT_EXCEEDED', '$.data', message); };
interface XlsxZipEntry {
  name: Uint8Array; flags: number; method: number; crc: number;
  compressed: number; uncompressed: number;
}
const zip64Limit = (): never => limit('Excel workbook uses unsupported ZIP64 size fields');
/** SheetJS honors ZIP64 extras even without sentinels. Only redundant, bounded
 * values may pass; decode as bigint so high words cannot lose precision. */
function checkXlsxExtra(view: DataView, start: number, end: number, compressed: number, uncompressed: number, local?: number): void {
  let zip64 = false;
  while (start < end) {
    if (start + 4 > end) invalid('$.data', 'Invalid Excel workbook: truncated ZIP extra field');
    const type = view.getUint16(start, true), size = view.getUint16(start + 2, true);
    start += 4;
    if (start + size > end) invalid('$.data', 'Invalid Excel workbook: truncated ZIP extra field');
    if (type === 0x0001) {
      // Both sizes are required: partial extras are ambiguous to SheetJS.
      if (zip64 || !(size === 16 || local !== undefined && (size === 24 || size === 28))) invalid('$.data', 'Invalid Excel workbook: ambiguous ZIP64 extra field');
      zip64 = true;
      const actualUncompressed = view.getBigUint64(start, true), actualCompressed = view.getBigUint64(start + 8, true);
      if (actualUncompressed > BigInt(XLSX_MEMBER_BYTES) || actualCompressed > BigInt(MAX_BYTES)) limit('Excel workbook ZIP64 extra field exceeds the byte limits');
      if (actualUncompressed !== BigInt(uncompressed) || actualCompressed !== BigInt(compressed) ||
          size >= 24 && view.getBigUint64(start + 16, true) !== BigInt(local!) ||
          size === 28 && view.getUint32(start + 24, true) !== 0) invalid('$.data', 'Invalid Excel workbook: ZIP64 extra field contradicts header');
    }
    start += size;
  }
}
/** Cheap declared-size rejection precedes bounded inflation. Return the checked
 * directory so every local member can be matched before SheetJS sees the ZIP.
 * ZIP64 sentinels remain over-limit; contradictory metadata is invalid. */
function checkXlsxDeclaredSizes(b: Uint8Array): { centralStart: number; entries: Map<number, XlsxZipEntry> } {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  let end = b.byteLength - 22;
  while (end >= Math.max(0, b.byteLength - 65557) && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== b.byteLength)) end--;
  if (end < 0 || end < b.byteLength - 65557) invalid('$.data', 'Invalid Excel workbook: missing ZIP end of central directory');
  const count = u16(end + 10), centralSize = u32(end + 12), centralStart = u32(end + 16);
  if (count === 65535 || u16(end + 8) === 65535 || centralSize === 0xffffffff || centralStart === 0xffffffff) zip64Limit();
  if (u16(end + 4) || u16(end + 6) || u16(end + 8) !== count) invalid('$.data', 'Multi-disk Excel workbooks are unsupported');
  if (count > XLSX_MEMBERS) limit('Excel workbook exceeds the 1000-member ZIP limit');
  if (centralStart + centralSize !== end) invalid('$.data', 'Invalid Excel workbook: central directory size mismatch');
  // SheetJS searches backwards for the last signature, including inside comments.
  for (let i = end + 4; i + 4 <= b.byteLength; i++) {
    if (u32(i) === 0x06054b50) invalid('$.data', 'Invalid Excel workbook: ambiguous ZIP end of central directory');
  }
  const entries = new Map<number, XlsxZipEntry>();
  let offset = centralStart, total = 0;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || u32(offset) !== 0x02014b50) invalid('$.data', 'Invalid Excel workbook: central directory entry');
    const flags = u16(offset + 8), method = u16(offset + 10), crc = u32(offset + 16);
    const compressed = u32(offset + 20), uncompressed = u32(offset + 24), local = u32(offset + 42);
    const nameEnd = offset + 46 + u16(offset + 28);
    const next = nameEnd + u16(offset + 30) + u16(offset + 32);
    if (next > end) invalid('$.data', 'Invalid Excel workbook: truncated central directory');
    if (compressed === 0xffffffff || uncompressed === 0xffffffff || local === 0xffffffff || u16(offset + 34) === 65535) zip64Limit();
    if (u16(offset + 34)) invalid('$.data', 'Multi-disk Excel workbooks are unsupported');
    if (flags & 0x2041) invalid('$.data', 'Encrypted Excel workbooks are unsupported');
    if (method !== 0 && method !== 8) invalid('$.data', 'Unsupported Excel ZIP compression method');
    if (uncompressed > XLSX_MEMBER_BYTES) limit('Excel workbook member exceeds the 16 MiB uncompressed limit');
    total += uncompressed;
    if (total > XLSX_TOTAL_BYTES) limit('Excel workbook exceeds the 64 MiB total uncompressed limit');
    checkXlsxExtra(view, nameEnd, nameEnd + u16(offset + 30), compressed, uncompressed, local);
    if (local >= centralStart || entries.has(local)) invalid('$.data', 'Invalid Excel workbook: duplicate or invalid local header offset');
    entries.set(local, { name: b.subarray(offset + 46, nameEnd), flags, method, crc, compressed, uncompressed });
    offset = next;
  }
  if (offset !== end) invalid('$.data', 'Invalid Excel workbook: central directory count mismatch');
  return { centralStart, entries };
}
/** Walk local headers in physical order, validating every member (including
 * unused sheets) under actual output caps before the permissive SheetJS parser. */
function checkXlsxInflation(b: Uint8Array): void {
  const { centralStart, entries } = checkXlsxDeclaredSizes(b);
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  let offset = 0, total = 0;
  while (offset < centralStart) {
    const entry = entries.get(offset);
    if (!entry || offset + 30 > centralStart || u32(offset) !== 0x04034b50) return invalid('$.data', 'Invalid Excel workbook: local header');
    entries.delete(offset);
    const flags = u16(offset + 6), method = u16(offset + 8), crc = u32(offset + 14);
    const compressed = u32(offset + 18), uncompressed = u32(offset + 22);
    if (compressed === 0xffffffff || uncompressed === 0xffffffff) zip64Limit();
    if (uncompressed > XLSX_MEMBER_BYTES) limit('Excel workbook member exceeds the 16 MiB uncompressed limit');
    const nameEnd = offset + 30 + u16(offset + 26), start = nameEnd + u16(offset + 28);
    const end = start + entry.compressed;
    if (end > centralStart) invalid('$.data', 'Invalid Excel workbook: truncated local member');
    const name = b.subarray(offset + 30, nameEnd), descriptor = Boolean(flags & 8);
    if (flags !== entry.flags || method !== entry.method || name.length !== entry.name.length || name.some((byte, i) => byte !== entry.name[i])) invalid('$.data', 'Invalid Excel workbook: local/central name, flags or method mismatch');
    if ((!descriptor || compressed !== 0) && compressed !== entry.compressed ||
        (!descriptor || uncompressed !== 0) && uncompressed !== entry.uncompressed ||
        (!descriptor || crc !== 0) && crc !== entry.crc) invalid('$.data', 'Invalid Excel workbook: local/central size or CRC32 mismatch');
    checkXlsxExtra(view, nameEnd, start, compressed, uncompressed);
    const cap = Math.min(XLSX_MEMBER_BYTES, XLSX_TOTAL_BYTES - total);
    const exceeded = (): never => limit(cap < XLSX_MEMBER_BYTES
      ? 'Excel workbook exceeds the 64 MiB total uncompressed limit'
      : 'Excel workbook member exceeds the 16 MiB uncompressed limit');
    let data: Uint8Array;
    if (method === 0) {
      if (entry.compressed > cap) exceeded();
      data = b.subarray(start, end);
    } else {
      try {
        // Node's types omit the info:true return shape. bytesWritten verifies
        // the stream ends at the declared boundary, not inside another member.
        const result = inflateRawSync(b.subarray(start, end), { maxOutputLength: Math.max(1, cap), info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
        data = result.buffer;
        if (data.length > cap) exceeded(); // A zero remaining budget permits only an empty stream.
        if (result.engine.bytesWritten !== entry.compressed) invalid('$.data', 'Invalid Excel workbook: deflate compressed size mismatch');
      } catch (error) {
        if (error instanceof UploadError) throw error;
        if (error instanceof Error && 'code' in error && error.code === 'ERR_BUFFER_TOO_LARGE') exceeded();
        return invalid('$.data', 'Invalid Excel workbook: invalid deflate stream');
      }
    }
    total += data.length;
    if (data.length !== entry.uncompressed) invalid('$.data', 'Invalid Excel workbook: actual uncompressed size mismatch');
    if (crc32(data) !== entry.crc) invalid('$.data', 'Invalid Excel workbook: member CRC32 mismatch');
    offset = end;
    if (descriptor) {
      // Both signed and unsigned classic descriptors are supported. Central
      // sizes govern zero local placeholders; descriptors must confirm them.
      if (offset + 12 > centralStart) invalid('$.data', 'Invalid Excel workbook: truncated data descriptor');
      // An unsigned descriptor's CRC can itself equal the optional signature.
      const unsigned = u32(offset) === entry.crc && u32(offset + 4) === entry.compressed && u32(offset + 8) === entry.uncompressed;
      if (!unsigned && u32(offset) === 0x08074b50) offset += 4;
      if (offset + 12 > centralStart) invalid('$.data', 'Invalid Excel workbook: truncated data descriptor');
      if (u32(offset + 4) === 0xffffffff || u32(offset + 8) === 0xffffffff) zip64Limit();
      if (u32(offset) !== entry.crc || u32(offset + 4) !== entry.compressed || u32(offset + 8) !== entry.uncompressed) invalid('$.data', 'Invalid Excel workbook: data descriptor mismatch');
      offset += 12;
    }
  }
  if (offset !== centralStart || entries.size) invalid('$.data', 'Invalid Excel workbook: local/central member count mismatch');
}
const numeric = /^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const date = /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d(?:\.\d{1,3})?Z)?$/;
function dateValue(value: string): boolean {
  if (!date.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value.slice(0, 10);
}
function checkNames(names: unknown[]): string[] {
  if (!names.length || names.length > MAX_COLUMNS) invalid('$.columns', 'Expected 1–256 columns');
  const seen = new Set<string>();
  return names.map((name, i) => {
    if (typeof name !== 'string' || !name.trim() || name !== name.trim() || name.length > 128 || /[\x00-\x1f]/.test(name)) invalid(`$.columns[${i}]`, 'Invalid column name');
    const value = name as string, folded = value.toLowerCase();
    if (seen.has(folded)) invalid(`$.columns[${i}]`, 'Duplicate or case-ambiguous column name');
    seen.add(folded); return value;
  });
}
/** Strict RFC-style quoting; newlines and escaped quotes inside cells are retained. */
function delimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], cell = '', quoted = false, closed = false, atStart = true;
  const field = () => { row.push(cell); if (row.length > MAX_COLUMNS) invalid('$.columns', 'Too many columns'); cell = ''; closed = false; atStart = true; };
  const record = () => { field(); rows.push(row); row = []; if (rows.length > MAX_ROWS + 1) throw new UploadError('UPLOAD_LIMIT_EXCEEDED', '$.data', 'Too many rows'); };
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quoted) { if (char === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else { quoted = false; closed = true; } } else cell += char; continue; }
    if (char === delimiter) { field(); continue; }
    if (char === '\n' || char === '\r') { if (char === '\r' && text[i + 1] === '\n') i++; record(); continue; }
    if (closed) invalid('$.data', 'Unexpected character after a closing quote');
    if (char === '"') { if (!atStart) invalid('$.data', 'Quote in an unquoted cell'); quoted = true; atStart = false; }
    else { cell += char; atStart = false; }
  }
  if (quoted) invalid('$.data', 'Unterminated quoted cell');
  if (cell || row.length || closed || !atStart) record();
  if (!rows.length) invalid('$.data', 'File is empty');
  if (rows.some(r => r.length !== rows[0]!.length)) invalid('$.data', 'Inconsistent row width');
  return rows;
}
function sniff(text: string, format: string, delimiter?: string): { rows: string[][]; delimiter: string } {
  if (delimiter || format === 'tsv') { const d = delimiter ?? '\t'; return { rows: delimited(text, d), delimiter: d }; }
  const candidates: { rows: string[][]; delimiter: string }[] = [];
  for (const d of [',', '\t', ';', '|']) {
    try { const rows = delimited(text, d); if (rows[0]!.length > 1) candidates.push({ rows, delimiter: d }); } catch { /* Try the other delimiters; never skip rows. */ }
  }
  if (candidates.length > 1) invalid('$.config.delimiter', 'Ambiguous delimiter; specify it explicitly');
  if (candidates.length) return candidates[0]!;
  if ([',', '\t', ';', '|'].some(d => { try { return delimited(text.split(/\r?\n/)[0]!, d)[0]!.length > 1; } catch { return false; } })) invalid('$.data', 'No delimiter produces consistent rows');
  return { rows: delimited(text, ','), delimiter: ',' };
}
function typeOf(value: Cell, text: boolean): UploadType | undefined {
  if (value === null) return undefined;
  if (typeof value === 'boolean') return 'BOOLEAN';
  if (typeof value === 'number') { if (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value)) mismatch('$.data', 'Nonfinite or unsafe numeric value'); return Number.isInteger(value) ? 'INTEGER' : 'DECIMAL'; }
  if (dateValue(value)) return 'DATETIME';
  if (text && numeric.test(value)) {
    const n = Number(value);
    if (!Number.isFinite(n) || Number.isInteger(n) && !Number.isSafeInteger(n)) mismatch('$.data', 'Numeric value exceeds safe precision; declare STRING to preserve it');
    return Number.isInteger(n) ? 'INTEGER' : 'DECIMAL';
  }
  if (text && /^(true|false)$/.test(value)) return 'BOOLEAN';
  return 'STRING';
}
function rejectDuplicateJsonKeys(text: string): void {
  const stack: { object: boolean; key: boolean; names: Set<string> }[] = [];
  for (const match of text.matchAll(/"(?:\\.|[^"\\])*"|[{}[\],:]/g)) {
    const token = match[0], top = stack.at(-1);
    if (token === '{' || token === '[') stack.push({ object: token === '{', key: token === '{', names: new Set() });
    else if (token === '}' || token === ']') stack.pop();
    else if (token === ',' && top?.object) top.key = true;
    else if (token.startsWith('"') && top?.object && top.key) {
      const key = JSON.parse(token) as string;
      if (top.names.has(key)) invalid('$.data', 'Duplicate JSON object key');
      top.names.add(key); top.key = false;
    }
  }
}
export function parseUpload(request: UploadRequest): { columns: UploadColumn[]; rows: Cell[][]; delimiter?: string; sheet?: string } {
  const config = validateConnectorConfig('file', request?.config);
  if (!(request.data instanceof Uint8Array) || !request.data.byteLength) invalid('$.data', 'Expected nonempty file bytes');
  if (request.data.byteLength > MAX_BYTES) throw new UploadError('UPLOAD_LIMIT_EXCEEDED', '$.data', 'File exceeds 8 MiB');
  let rawRows: unknown[][], names: string[], delimiter: string | undefined, sheet: string | undefined;
  const isText = config.format === 'csv' || config.format === 'tsv';
  if (config.format === 'xls' || config.format === 'xlsx') {
    // Prevent SheetJS's permissive text fallback from treating arbitrary text as Excel.
    const b = request.data;
    if (config.format === 'xlsx' ? !(b[0] === 0x50 && b[1] === 0x4b) : ![0xd0, 0x09].includes(b[0]!)) invalid('$.data', 'File does not match the selected Excel format');
    // Check declared metadata and bounded actual inflation before SheetJS (#221).
    if (config.format === 'xlsx') checkXlsxInflation(b);
    let workbook: XLSX.WorkBook;
    try { workbook = XLSX.read(b, { type: 'array', cellDates: true, cellFormula: true, sheetRows: MAX_ROWS + 2 }); }
    catch { return invalid('$.data', 'Unable to parse Excel workbook'); }
    sheet = config.sheet;
    if (!sheet) { if (workbook.SheetNames.length !== 1) invalid('$.config.sheet', 'Choose a worksheet for a multi-sheet workbook'); sheet = workbook.SheetNames[0]; }
    const worksheet = sheet ? workbook.Sheets[sheet] : undefined;
    if (!worksheet || !worksheet['!ref']) invalid('$.config.sheet', 'Worksheet is missing or empty');
    const ws = worksheet!;
    if (ws['!merges']?.length) invalid('$.data', 'Merged cells are unsupported');
    const range = XLSX.utils.decode_range(ws['!fullref'] ?? ws['!ref']!);
    if (range.e.r > MAX_ROWS || range.e.c >= MAX_COLUMNS) throw new UploadError('UPLOAD_LIMIT_EXCEEDED', '$.data', 'Worksheet exceeds staging limits');
    if (range.s.r !== 0 || range.s.c !== 0) invalid('$.data', 'Worksheet must start at A1 with a header');
    for (const [key, cell] of Object.entries(ws)) if (!key.startsWith('!') && (cell.f || cell.t === 'e')) invalid('$.data', 'Formula and error cells are unsupported; upload values only');
    rawRows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: null, blankrows: true, raw: true });
    names = checkNames(rawRows.shift() ?? []);
  } else {
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(request.data).replace(/^\uFEFF/, ''); } catch { return invalid('$.data', 'Expected UTF-8 data'); }
    if (text.includes('\0')) invalid('$.data', 'NUL characters are unsupported');
    if (isText) {
      const parsed = sniff(text, config.format!, config.delimiter); delimiter = parsed.delimiter;
      names = checkNames(parsed.rows[0]!); rawRows = parsed.rows.slice(1).map(row => row.map(v => v === '' ? null : v));
    } else {
      let records: unknown;
      try { records = JSON.parse(text) as unknown; } catch { return invalid('$.data', 'Invalid JSON'); }
      if (!Array.isArray(records) || !records.length) invalid('$.data', 'JSON must be a nonempty array of flat objects');
      rejectDuplicateJsonKeys(text);
      const array = records as unknown[];
      const first = array[0];
      if (!first || typeof first !== 'object' || Array.isArray(first)) invalid('$.data[0]', 'Expected a flat object');
      names = checkNames(Object.keys(first as object));
      rawRows = array.map((record, i) => {
        if (!record || typeof record !== 'object' || Array.isArray(record) || Object.keys(record).length !== names.length || names.some(n => !Object.hasOwn(record, n))) mismatch(`$.data[${i}]`, 'Every row must have exactly the same columns');
        return names.map(n => (record as Record<string, unknown>)[n]);
      });
    }
  }
  if (rawRows.length > MAX_ROWS) throw new UploadError('UPLOAD_LIMIT_EXCEEDED', '$.data', 'Too many rows');
  const rows: Cell[][] = rawRows.map((row, i) => {
    if (row.length !== names.length) mismatch(`$.data[${i}]`, 'Row width must match header');
    return row.map((value, j) => {
      if (value instanceof Date) { if (!Number.isFinite(value.getTime())) mismatch(`$.data[${i}][${j}]`, 'Invalid date'); return value.toISOString(); }
      if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value) || typeof value === 'string' && !value.includes('\0')) return value;
      return mismatch(`$.data[${i}][${j}]`, 'Expected a finite scalar or null');
    });
  });
  const declared = request.columns;
  if (declared !== undefined && (!Array.isArray(declared) || declared.length !== names.length || declared.some((c, i) => !c || Object.keys(c).some(k => !['name', 'type'].includes(k)) || c.name !== names[i] || !['INTEGER', 'DECIMAL', 'STRING', 'DATETIME', 'BOOLEAN'].includes(c.type)))) mismatch('$.columns', 'Declared schema must match names/order and supported types');
  const columns = names.map((name, j): UploadColumn => {
    let type = declared?.[j]?.type;
    if (!type) {
      const types = new Set(rows.map(row => typeOf(row[j]!, isText)).filter(t => t !== undefined));
      if (types.has('INTEGER') && types.has('DECIMAL')) types.delete('INTEGER');
      if (types.size > 1) mismatch(`$.columns[${j}]`, 'Mixed column types; supply a compatible explicit schema');
      type = [...types][0] ?? 'STRING';
    }
    rows.forEach((row, i) => {
      const v = row[j]!; if (v === null) return;
      const p = `$.data[${i}][${j}]`;
      if (type === 'STRING') { if (typeof v !== 'string') mismatch(p, 'Expected string'); }
      else if (type === 'DATETIME') { if (typeof v !== 'string' || !dateValue(v)) mismatch(p, 'Expected an ISO date or UTC timestamp'); }
      else if (type === 'BOOLEAN') { if (typeof v === 'boolean') return; if (!isText || !['true', 'false'].includes(String(v))) mismatch(p, 'Expected boolean'); row[j] = v === 'true'; }
      else {
        if (typeof v !== 'number' && !(isText && typeof v === 'string' && numeric.test(v))) mismatch(p, 'Expected number');
        const n = Number(v);
        if (!Number.isFinite(n) || Number.isInteger(n) && !Number.isSafeInteger(n) || type === 'INTEGER' && !Number.isSafeInteger(n)) mismatch(p, 'Invalid or unsafe number');
        row[j] = n;
      }
    });
    return { name, type };
  });
  return { columns, rows, ...(delimiter ? { delimiter } : {}), ...(sheet ? { sheet } : {}) };
}

const sqlTypes: Record<UploadType, string> = { INTEGER: 'BIGINT', DECIMAL: 'DOUBLE', STRING: 'VARCHAR', DATETIME: 'TIMESTAMP', BOOLEAN: 'BOOLEAN' };
/** One staging session per owner. Only a trusted startup path can enable persistence. */
export class UploadStaging {
  private readonly uploads = new Map<string, UploadSummary>();
  private constructor(private readonly instance: DuckDBInstance, private readonly connection: DuckDBConnection, private readonly lifetime?: UploadLifetime, private readonly durable = false) {}
  static async create(lifetime?: UploadLifetime, databasePath?: string): Promise<UploadStaging> {
    if (lifetime && (!Number.isSafeInteger(lifetime.ttlMs) || lifetime.ttlMs <= 0)) throw new Error('Invalid upload lifetime');
    let instance: DuckDBInstance | undefined, connection: DuckDBConnection | undefined;
    try {
      if (databasePath) await mkdir(dirname(databasePath), { recursive: true, mode: 0o700 });
      instance = await DuckDBInstance.create(databasePath ?? ':memory:', { enable_external_access: 'false', autoinstall_known_extensions: 'false', autoload_known_extensions: 'false', threads: '1', memory_limit: '256MB', max_temp_directory_size: '0B' });
      connection = await instance.connect();
      const stage = new UploadStaging(instance, connection, lifetime, !!databasePath);
      if (databasePath) {
        await chmod(databasePath, 0o600);
        await connection.run('CREATE TABLE IF NOT EXISTS opensight_uploads (id VARCHAR PRIMARY KEY, summary VARCHAR NOT NULL)');
        const reader = await connection.runAndReadAll('SELECT id, summary FROM opensight_uploads');
        for (const row of reader.getRows()) {
          const summary = JSON.parse(String(row[1])) as UploadSummary;
          if (summary.id !== row[0] || !/^upload_[a-f0-9]{32}$/.test(summary.id) || !summary.expiresAt || !Number.isFinite(Date.parse(summary.expiresAt))) throw new Error('Invalid stored upload');
          stage.uploads.set(summary.id, summary);
        }
        await stage.expire();
      }
      return stage;
    } catch {
      connection?.closeSync(); instance?.closeSync();
      throw new UploadError('UPLOAD_STAGING_FAILED', '$.uploads', 'Unable to open upload staging');
    }
  }
  private now(): number { return this.lifetime?.now?.() ?? Date.now(); }
  private expired(upload: UploadSummary): boolean { return !!upload.expiresAt && Date.parse(upload.expiresAt) <= this.now(); }
  async expire(): Promise<void> {
    for (const [id, upload] of this.uploads) if (this.expired(upload)) {
      await this.connection.run('BEGIN TRANSACTION');
      try {
        await this.connection.run(`DROP TABLE IF EXISTS ${q(id)}`);
        if (this.durable) await this.connection.run('DELETE FROM opensight_uploads WHERE id = ?', [id]);
        await this.connection.run('COMMIT');
      } catch (error) { await this.connection.run('ROLLBACK'); throw error; }
      this.uploads.delete(id);
    }
  }
  async ingest(request: UploadRequest): Promise<UploadSummary> {
    await this.expire();
    const parsed = parseUpload(request); // Validate every row before creating a table.
    if (this.uploads.size >= 20) throw new UploadError('UPLOAD_LIMIT_EXCEEDED', '$.uploads', 'Staging holds at most 20 uploads per session');
    const id = `upload_${randomUUID().replaceAll('-', '')}`;
    try {
      await this.connection.run('BEGIN TRANSACTION');
      await this.connection.run(`CREATE TABLE ${q(id)} (${parsed.columns.map(c => `${q(c.name)} ${sqlTypes[c.type]}`).join(', ')})`);
      // Bound batches avoid per-row SQL calls and never interpret file values as SQL.
      for (let i = 0; i < parsed.rows.length; i += 100) {
        const rows = parsed.rows.slice(i, i + 100), values = rows.flat();
        await this.connection.run(`INSERT INTO ${q(id)} VALUES ${rows.map(row => `(${row.map(() => '?').join(', ')})`).join(', ')}`, values);
      }
      const reader = await this.connection.runAndReadAll(`SELECT COUNT(*) FROM ${q(id)}`);
      const rowCount = Number(reader.getRows()[0]![0]);
      const summary: UploadSummary = { id, rowCount, columns: parsed.columns, ...(parsed.delimiter ? { delimiter: parsed.delimiter } : {}), ...(parsed.sheet ? { sheet: parsed.sheet } : {}), ...(this.lifetime ? { expiresAt: new Date(this.now() + this.lifetime.ttlMs).toISOString() } : {}) };
      if (this.durable) await this.connection.run('INSERT INTO opensight_uploads VALUES (?, ?)', [id, JSON.stringify(summary)]);
      await this.connection.run('COMMIT');
      this.uploads.set(id, structuredClone(summary)); return summary;
    } catch {
      await this.connection.run('ROLLBACK').catch(() => undefined);
      throw new UploadError('UPLOAD_STAGING_FAILED', '$.data', 'DuckDB staging failed; no upload was published');
    }
  }
  async preview(id: string): Promise<{ upload: UploadSummary; rows: Record<string, string | number | boolean | null>[] }> {
    await this.expire();
    const upload = this.uploads.get(id);
    if (!upload) throw new UploadError('UPLOAD_NOT_FOUND', '$.id', 'Upload not found or expired; upload the file again');
    const projection = upload.columns.map(c => c.type === 'DATETIME' ? `strftime(${q(c.name)}, '%Y-%m-%dT%H:%M:%S.%gZ') AS ${q(c.name)}` : q(c.name)).join(', ');
    const reader = await this.connection.runAndReadAll(`SELECT ${projection} FROM ${q(id)} LIMIT 20`);
    return { upload: structuredClone(upload), rows: reader.getRows().map(row => Object.fromEntries(upload.columns.map((c, i) => [c.name, typeof row[i] === 'bigint' ? Number(row[i]) : row[i]]))) as Record<string, string | number | boolean | null>[] };
  }
  prepSources(): PrepSource[] {
    return [...this.uploads.values()].filter(upload => !this.expired(upload)).map(upload => ({ id: upload.id, connectorId: 'file', table: upload.id, columns: structuredClone(upload.columns), security: 'unrestricted' }));
  }
  async joinDiagnostics(raw: unknown, step: string, options: PrepPreviewOptions = {}, tables: readonly PrepMemoryTable[] = [], budget = new PrepJoinBudget()) {
    await this.expire(); budget.check();
    const timer = setTimeout(() => this.connection.interrupt(), budget.remaining());
    try { return await withPrepTables(this.connection, tables, () => diagnosePrepJoinDuckDb(this.connection, raw, [...this.prepSources(), ...tables.map(t => t.source)], step, options, budget), () => budget.check()); }
    finally { clearTimeout(timer); }
  }
  async previewPrep(raw: unknown, options: PrepPreviewOptions = {}, tables: readonly PrepMemoryTable[] = []): Promise<PrepPreview> {
    await this.expire();
    return withPrepTables(this.connection, tables, () => previewPrepDuckDb(this.connection, raw, [...this.prepSources(), ...tables.map(t => t.source)], options));
  }
  async streamPrep(raw: unknown, options: PrepPreviewOptions, limits: PrepReadLimits, sink: PrepSink, tables: readonly PrepMemoryTable[] = [], signal?: AbortSignal): Promise<void> {
    await this.expire();
    return withPrepTables(this.connection, tables, () => streamPrepDuckDb(this.connection, raw, [...this.prepSources(), ...tables.map(t => t.source)], options, limits, sink, signal), () => signal?.throwIfAborted());
  }
  close(): void { this.connection.closeSync(); this.instance.closeSync(); this.uploads.clear(); }
}
