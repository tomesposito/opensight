import * as XLSX from 'xlsx';
import { renderDashboardPdf } from './dashboard-pdf.js';
import { compileVisual } from '@opensight/web/compiler';
import { rowsToCsv, sanitizeSheetName, tableToCsv, type ExportTable } from '@opensight/web/exports';
import { assembleReport } from './reports.js';
import { embedVisuals } from './embed-content.js';
import { dashboardVersion, type DashboardBackend, type DashboardRecord } from './dashboard-model.js';
import { dashboardControls } from './dashboard-controls.js';
import type { EmbedInteractionFeatures } from './embed-sessions.js';
import { MetadataError } from './metadata-db.js';

export const DASHBOARD_EXPORT_KINDS = ['current-controls', 'whole-dashboard-legacy'] as const;
export type DashboardExportKind = typeof DASHBOARD_EXPORT_KINDS[number];
/** Match the query engine's result cap per compiled table, excluding its header. */
export const DASHBOARD_XLSX_MAX_DATA_ROWS = 100_000;
const MAX_EXPORT_BYTES = 16 * 1024 * 1024;

interface VisualTable { sheetId: string; visualId: string; table: ExportTable }

export function validateDashboardExportFormat(format: unknown): void {
  if (format !== 'csv' && format !== 'pdf' && format !== 'xlsx') throw new MetadataError('DASHBOARD_EXPORT_FORMAT_INVALID', 422);
}

export interface DashboardExportOptions {
  /** Raw `{ controlValues }` request object, validated by dashboardControls. Ignored for the legacy kind. */
  controls?: unknown;
  /** `current-controls` (default) exports what the reader sees; `whole-dashboard-legacy` is the pre-#469 shape. */
  exportKind?: string;
  /** Verified embed session features, when the export runs inside an embed (#391 control gates). */
  features?: EmbedInteractionFeatures;
}

/**
 * One rectangular CSV from the compiled visual tables (#469). A single visual
 * exports exactly its table — the same table the web visual download emits.
 * Several visuals share one file only as a rectangular union: leading
 * sheetId/visualId provenance columns, every visual's columns in first-seen
 * order, and empty cells where a visual has no such column. No values are
 * invented; an absent column is not a zero.
 */
export function rectangularCsv(tables: VisualTable[]): string {
  if (tables.length === 1) return tableToCsv(tables[0]!.table);
  const columns: string[] = [];
  for (const { table } of tables) for (const column of table.columns) if (!columns.includes(column)) columns.push(column);
  const rows: ExportTable['rows'] = [];
  for (const { sheetId, visualId, table } of tables) {
    // Map each union column to its position in this visual's table (-1 = absent).
    const index = columns.map(column => table.columns.indexOf(column));
    for (const cells of table.rows) rows.push([sheetId, visualId, ...index.map(i => (i < 0 ? null : cells[i] ?? null))]);
  }
  return tableToCsv({ columns: ['sheetId', 'visualId', ...columns], rows });
}

// SpreadsheetML decodes _xHHHH_ as a character. Match the leading underscore
// alone because the trailing underscore can start another escape.
const XLSX_ESCAPE_PREFIX = /_(?=x[0-9a-f]{4}_)/gi;

/** Excel compares worksheet names case-insensitively, including after truncation. */
function worksheetName(sheetId: string, visualId: string, used: Set<string>): string {
  // Prevent decoded names from colliding or introducing forbidden characters.
  const base = sanitizeSheetName(`${sheetId}-${visualId}`).replace(XLSX_ESCAPE_PREFIX, '-');
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) {
    const suffix = `-${n}`;
    name = base.slice(0, 31 - suffix.length) + suffix;
  }
  used.add(name.toLowerCase());
  return name;
}

function xlsxRow(row: ExportTable['rows'][number]) {
  if (row.length > 16_384) throw new MetadataError('DASHBOARD_EXPORT_TOO_LARGE', 413);
  return row.map(cell => {
    if (typeof cell !== 'string') return cell;
    // Escape a literal underscore before an Excel escape. SheetJS checks
    // the length of the encoded string before it writes the shared strings.
    const text = cell.replace(XLSX_ESCAPE_PREFIX, '_x005F_');
    if (text.length > 32_767) throw new MetadataError('DASHBOARD_EXPORT_TOO_LARGE', 413);
    return text;
  });
}

/** Preserve each compiled table's own headers, column order and cell types. */
export function dashboardXlsx(tables: readonly VisualTable[]): Buffer {
  if (!tables.length) throw new MetadataError('DASHBOARD_EXPORT_NO_TABLES', 422);
  if (tables.some(({ table }) => table.rows.length > DASHBOARD_XLSX_MAX_DATA_ROWS)) throw new MetadataError('DASHBOARD_EXPORT_ROW_LIMIT', 413);
  const workbook = XLSX.utils.book_new(), used = new Set<string>();
  for (const { sheetId, visualId, table } of tables) {
    // SheetJS writes strings (even leading '=') as text and leaves nulls blank.
    const sheet = XLSX.utils.aoa_to_sheet([xlsxRow(table.columns), ...table.rows.map(xlsxRow)], { dense: true });
    XLSX.utils.book_append_sheet(workbook, sheet, worksheetName(sheetId, visualId, used));
  }
  // Shared strings are decoded once on read, preserving literal XML entities.
  const bytes: unknown = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx', bookSST: true, compression: true });
  if (!Buffer.isBuffer(bytes)) throw new MetadataError('DASHBOARD_EXPORT_FAILED', 503);
  if (bytes.length > MAX_EXPORT_BYTES) throw new MetadataError('DASHBOARD_EXPORT_TOO_LARGE', 413);
  return bytes;
}

/** No artifact store or report run is created. The browser profile is removed after rendering. */
export async function dashboardExport(backend: DashboardBackend, record: DashboardRecord, version: number, format: string, env: NodeJS.ProcessEnv, authorizeOnly = false, options: DashboardExportOptions = {}) {
  validateDashboardExportFormat(format);
  const kind = options.exportKind ?? 'current-controls';
  if (!(DASHBOARD_EXPORT_KINDS as readonly string[]).includes(kind)) throw new MetadataError('DASHBOARD_EXPORT_FORMAT_INVALID', 422);
  const legacy = kind === 'whole-dashboard-legacy';
  const v = dashboardVersion(record, version);
  // The legacy export is the whole dashboard under default controls, exactly as
  // before #469; the default export runs under the caller's current controls,
  // so a download matches the table the reader is looking at.
  const definition = dashboardControls(v, legacy ? {} : options.controls ?? {}, options.features), compiled = [], tables: VisualTable[] = [];
  const csv: Record<string, string | number | null>[] = [];
  let resultBytes = 0;
  for (const visual of embedVisuals(definition)) {
    const result = await backend.query(v, definition, visual.id);
    resultBytes += Buffer.byteLength(JSON.stringify(result));
    if (resultBytes > MAX_EXPORT_BYTES) throw new MetadataError('DASHBOARD_EXPORT_TOO_LARGE', 413);
    if (authorizeOnly && format === 'xlsx') continue;
    const output = compileVisual({ source: 'api', definition: visual.definition, path: visual.path, rows: result.rows, bindings: result.bindings, metrics: result.metrics });
    if (format === 'pdf') compiled.push(output);
    tables.push({ sheetId: visual.sheetId, visualId: visual.id, table: output.table });
    if (legacy && format === 'csv') for (const [row, cells] of output.table.rows.entries()) for (const [column, value] of cells.entries()) csv.push({ sheetId: visual.sheetId, visualId: visual.id, row: row + 1, column: output.table.columns[column] ?? String(column + 1), value: value == null ? null : typeof value === 'number' ? value : String(value) });
  }
  const filename = `${record.id}-v${version}${legacy ? '-whole-dashboard-legacy' : ''}.${format}`;
  if (authorizeOnly) return { bytes: Buffer.alloc(0), contentType: '', filename };
  if (format === 'xlsx') {
    return { bytes: dashboardXlsx(tables), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename };
  }
  if (format === 'csv') {
    const bytes = Buffer.from(legacy ? rowsToCsv(csv) : rectangularCsv(tables));
    if (bytes.length > MAX_EXPORT_BYTES) throw new MetadataError('DASHBOARD_EXPORT_TOO_LARGE', 413);
    return { bytes, contentType: 'text/csv; charset=utf-8', filename };
  }
  const executable = env.OPENSIGHT_PDF_CHROMIUM;
  if (!executable) throw new MetadataError('DASHBOARD_PDF_RENDERER_REQUIRED', 503);
  const html = assembleReport({ dashboardId: record.id, title: v.name, capturedAt: new Date().toISOString(), visuals: compiled }).replace('Dashboard snapshot ·', `Dashboard export · version ${version} ·`);
  return { bytes: await renderDashboardPdf(executable, html), contentType: 'application/pdf', filename };
}
