import { formatNumber } from '@opensight/query-engine/browser';
import type { Cell } from './model.js';
import type { VisualKind } from './visual-catalog.js';

/** Kinds with exact detailed tooltips, either per-row or from compiled datums.
 *  scatter, funnel, heatmap, filledMap and pointMap build their series with rows.map
 *  (index-preserving); gauge renders a single datum from the single aggregate row.
 *  treemap and wordCloud retain leaf/word source indices for extra fields;
 *  box/histogram resolve compiled statistics/bins, radar resolves polygons and
 *  sankey resolves links (nodes stay basic), all without source-row extras;
 *  waterfall delta bars retain their source row, while subtotal/Other/Total
 *  bars (compiled aggregates) keep the basic tooltip. */
const DETAILED_TOOLTIP_KINDS = ['bar', 'line', 'pie', 'combo', 'area', 'bar100', 'scatter', 'funnel', 'gauge', 'heatmap', 'filledMap', 'pointMap', 'treemap', 'wordCloud', 'box', 'histogram', 'waterfall', 'radar', 'sankey'];
/** All config-accepting kinds now render detailed tooltips. */
export const detailedTooltipKinds = (kind: VisualKind): boolean => DETAILED_TOOLTIP_KINDS.includes(kind);

/** Escape richText markup characters in dynamic tooltip text (display encoding; table data stays exact). */
export const richTextEscape = (value: string): string => value.replace(/[{}]/g, ch => ch === '{' ? '｛' : '｝');

export const TOOLTIP_AGGREGATION_WORD: Record<'SUM' | 'AVG' | 'MIN' | 'MAX' | 'COUNT', string> =
  { SUM: 'Sum', AVG: 'Avg', MIN: 'Min', MAX: 'Max', COUNT: 'Count' };

export function displayCell(value: Cell): string {
  return value === null ? '(null)' : typeof value === 'number' ? formatNumber(value) : String(value);
}
