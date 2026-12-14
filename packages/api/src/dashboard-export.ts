import { renderDashboardPdf } from './dashboard-pdf.js';
import { compileVisual } from '@opensight/web/compiler';
import { rowsToCsv, tableToCsv, type ExportTable } from '@opensight/web/exports';
import { assembleReport } from './reports.js';
import { embedVisuals } from './embed-content.js';
import { dashboardVersion, type DashboardBackend, type DashboardRecord } from './dashboard-model.js';
import { dashboardControls } from './dashboard-controls.js';
import type { EmbedInteractionFeatures } from './embed-sessions.js';
import { MetadataError } from './metadata-db.js';

export const DASHBOARD_EXPORT_KINDS = ['current-controls', 'whole-dashboard-legacy'] as const;
export type DashboardExportKind = typeof DASHBOARD_EXPORT_KINDS[number];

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
function rectangularCsv(tables: { sheetId: string; visualId: string; table: ExportTable }[]): string {
  if (tables.length === 1) return tableToCsv(tables[0]!.table);
  const columns: string[] = [];
  for (const { table } of tables) for (const column of table.columns) if (!columns.includes(column)) columns.push(column);
  const rows: ExportTable['rows'] = [];
  for (const { sheetId, visualId, table } of tables) {
    const index = table.columns.map(column => columns.indexOf(column));
    for (const cells of table.rows) rows.push([sheetId, visualId, ...columns.map((_, i) => cells[index[i]!] ?? null)]);
  }
  return tableToCsv({ columns: ['sheetId', 'visualId', ...columns], rows });
}

/** No artifact store or report run is created. The browser profile is removed after rendering. */
export async function dashboardExport(backend: DashboardBackend, record: DashboardRecord, version: number, format: string, env: NodeJS.ProcessEnv, authorizeOnly = false, options: DashboardExportOptions = {}) {
  if (format !== 'csv' && format !== 'pdf') throw new MetadataError('DASHBOARD_EXPORT_FORMAT_INVALID', 422);
  const kind = options.exportKind ?? 'current-controls';
  if (!(DASHBOARD_EXPORT_KINDS as readonly string[]).includes(kind)) throw new MetadataError('DASHBOARD_EXPORT_FORMAT_INVALID', 422);
  const legacy = kind === 'whole-dashboard-legacy';
  const v = dashboardVersion(record, version);
  // The legacy export is the whole dashboard under default controls, exactly as
  // before #469; the default export runs under the caller's current controls,
  // so a download matches the table the reader is looking at.
  const definition = dashboardControls(v, legacy ? {} : options.controls ?? {}, options.features), compiled = [], tables: { sheetId: string; visualId: string; table: ExportTable }[] = [];
  const csv: Record<string, string | number | null>[] = [];
  let resultBytes = 0;
  for (const visual of embedVisuals(definition)) {
    const result = await backend.query(v, definition, visual.id);
    resultBytes += Buffer.byteLength(JSON.stringify(result));
    if (resultBytes > 16 * 1024 * 1024) throw new MetadataError('DASHBOARD_EXPORT_TOO_LARGE', 413);
    const output = compileVisual({ source: 'api', definition: visual.definition, path: visual.path, rows: result.rows, bindings: result.bindings, metrics: result.metrics });
    compiled.push(output);
    tables.push({ sheetId: visual.sheetId, visualId: visual.id, table: output.table });
    if (legacy) for (const [row, cells] of output.table.rows.entries()) for (const [column, value] of cells.entries()) csv.push({ sheetId: visual.sheetId, visualId: visual.id, row: row + 1, column: output.table.columns[column] ?? String(column + 1), value: value == null ? null : typeof value === 'number' ? value : String(value) });
  }
  const filename = `${record.id}-v${version}${legacy ? '-whole-dashboard-legacy' : ''}.${format}`;
  if (authorizeOnly) return { bytes: Buffer.alloc(0), contentType: '', filename };
  if (format === 'csv') {
    const bytes = Buffer.from(legacy ? rowsToCsv(csv) : rectangularCsv(tables));
    if (bytes.length > 16 * 1024 * 1024) throw new MetadataError('DASHBOARD_EXPORT_TOO_LARGE', 413);
    return { bytes, contentType: 'text/csv; charset=utf-8', filename };
  }
  const executable = env.OPENSIGHT_PDF_CHROMIUM;
  if (!executable) throw new MetadataError('DASHBOARD_PDF_RENDERER_REQUIRED', 503);
  const html = assembleReport({ dashboardId: record.id, title: v.name, capturedAt: new Date().toISOString(), visuals: compiled }).replace('Dashboard snapshot ·', `Dashboard export · version ${version} ·`);
  return { bytes: await renderDashboardPdf(executable, html), contentType: 'application/pdf', filename };
}
