import { validOProvenance, oTitle, type OProvenance } from './o-provenance.js';
import { parseKpiOptions, type KpiOptions, metricColumn, parseMetricReference, resolveMetricPublication, type PublishedMetric } from '@opensight/query-engine/browser';
import { metricFormatting, validMetricFormat } from './governed-metrics.js';
import { defaultTextStyle, sheetObjectValid, serializeObjects, objectElementType, type SheetObject, type TextObject, type TextStyle } from './sheet-objects.js';
import { rebindInsight, topBottomMoversTimeColumn, validateInsightConfiguration } from './insight-configuration.js';
import { paletteValid, themeValid, type AnalysisTheme } from './themes.js';
import { formattingValid, gaugeValid, binsValid, legendPositionValid, legendTitleValid, groupTitleValid, altTextValid, cleanAltText, legendTextStyleValid, dataLabelsValid, cardStyleValid, cardLayoutValid, rowGroupPathValid, type LegendPosition, type LegendTitle, type GroupTitle, type LegendTextStyle, type DataLabels, type CardStyle, type CardLayout, type VisualFormatting } from './formatting.js';
import type { Cell, MultiplesOptions } from './model.js';
import { SORT_AGGREGATIONS, type AggregationSort, type PivotColumnSort, type PivotRowSort } from './model.js';
import { EXTRA_VISUALS, extraKind, type VisualKind } from './visual-catalog.js';
export type { VisualKind } from './visual-catalog.js';
import { unresolvedFieldDiagnostics } from './unresolved-fields.js';
export { unresolvedFieldDiagnostics } from './unresolved-fields.js';
import { parseExpression } from '@opensight/query-engine/browser';
import { serializeInteractions } from './bundle-interactions.js';
import { hierarchyError, type DimensionHierarchy, type DateGrain } from './drill.js';
import { forecastConfigValid, type ForecastConfig } from './forecast.js';
export type { ForecastConfig } from './forecast.js';
import { visualActionsValid, resolveNavigationAction, type NavigationAction, type Selection, type UrlAction, type FilterAction, type InteractionFilter } from './interactions.js';
import { serializeControl, serializeFilter } from './bundle-controls.js';
import { controlError, validateControls, type AuthorControl } from './controls.js';
import { parameterError, parameterValueError, validateAuthorParameters, serializeParameter } from './parameters.js';
import type { AuthorParameter, ParameterValue } from './parameters.js';
import type { BundleAnalysis, BundleColumnField, BundleDimensionField, BundleMeasureField, BundleResource, BundleVisual, BundleVisualBody, MigrationOutcome } from '@opensight/bundle-parser';
import { migrationCoverage, migrationFinding, summarizeQsBundle } from '@opensight/bundle-parser/browser';
import type { QsBundle } from '@opensight/bundle-parser';
import type { PrepColumn } from '@opensight/bundle-parser/prep';
import { normalizeVisual, tooltipDetailKinds } from './compiler.js';
import { FACETED_KINDS } from './facet-layout.js';
import { CATEGORY_LIMIT_KINDS } from './category-limit.js';

export const SALES_FIELDS = [
  { name: 'order_id', role: 'dimension', type: 'INTEGER' },
  { name: 'order_date', role: 'dimension', type: 'DATETIME' },
  { name: 'region', role: 'dimension', type: 'STRING' },
  { name: 'category', role: 'dimension', type: 'STRING' },
  { name: 'revenue', role: 'measure', type: 'DECIMAL', synonyms: ['sales'] },
  { name: 'profit', role: 'measure', type: 'DECIMAL' },
] as const;
export interface CalculatedField { name: string; expression: string; role: 'dimension' | 'measure' }
export const FIELD_GROUPS = ['Geography', 'Metadata', 'Sales', 'Columns', 'Calculated', 'Governed metrics'] as const;
export type FieldGroup = typeof FIELD_GROUPS[number];
export interface DataField { name: string; label?: string; metric?: PublishedMetric; role: 'dimension' | 'measure'; type: string; group?: FieldGroup; synonyms?: readonly string[] }
/** Presentation only: never persisted in a draft or bundle definition. */
export function fieldGroup(field: DataField): FieldGroup {
  if (field.group) return field.group;
  if (/^(region|country|state|city|postal_code|zip_code|latitude|longitude)$/i.test(field.name)) return 'Geography';
  if (field.type === 'DATETIME' || /(^id$|_id$)/i.test(field.name)) return 'Metadata';
  return 'Sales';
}
export interface AuthorDataset { metrics?: readonly PublishedMetric[]; id: string; name: string; columns: readonly (PrepColumn & Pick<DataField, 'synonyms'>)[] }
export const datasetFields = (dataset?: AuthorDataset): readonly DataField[] => dataset ? dataset.columns.map(c => ({ ...c, role: c.type === 'INTEGER' || c.type === 'DECIMAL' ? 'measure' : 'dimension' })) : SALES_FIELDS;
export function calculationInfo(name: string, calculations: readonly CalculatedField[], dataset?: AuthorDataset) {
  const visiting = new Set<string>();
  const bind = (name: string): { scalarType: 'number' | 'string' | 'datetime' | 'boolean' | 'unknown'; nullable: boolean; level?: 'row' | 'pre_filter' | 'pre_agg' | 'aggregate' | 'table' } => {
    const field = datasetFields(dataset).find(f => f.name === name);
    if (field) return { scalarType: field.type === 'STRING' ? 'string' : field.type === 'DATETIME' ? 'datetime' : field.type === 'BOOLEAN' ? 'boolean' : 'number', nullable: true };
    if (visiting.has(name)) throw new Error(`Calculated-field cycle through ${name}`);
    const c = calculations.find(c => c.name === name); if (!c) return { scalarType: 'unknown', nullable: true };
    visiting.add(name); const result = parseExpression(c.expression, '$.expression', { validationOnly: true, bind }); visiting.delete(name); return result;
  };
  return bind(name);
}
export const dataFields = (calculations: readonly CalculatedField[] = [], dataset?: AuthorDataset): DataField[] => [
  ...(dataset?.metrics ?? []).map(m => ({ name: metricColumn(m.id), label: m.name, metric: m, role: 'measure' as const, type: 'DECIMAL', group: 'Governed metrics' as const, synonyms: m.synonyms })),
  ...datasetFields(dataset).map(f => ({ ...f, group: dataset && fieldGroup(f) === 'Sales' ? 'Columns' as const : fieldGroup(f) })), ...calculations.map(f => {
    let type = f.role === 'measure' ? 'DECIMAL' : 'STRING';
    try { const info = calculationInfo(f.name, calculations, dataset); if (info.scalarType === 'datetime') type = 'DATETIME'; } catch { /* Invalid imported expressions remain in the import report. */ }
    return { name: f.name, role: f.role, type, group: 'Calculated' as const };
  }),
];
export const VISUAL_TYPES = [
  { kind: 'bar', label: 'Bar', icon: '▥' }, { kind: 'line', label: 'Line', icon: '⌁' },
  { kind: 'pie', label: 'Pie / donut', icon: '◔' }, { kind: 'kpi', label: 'KPI', icon: '123' },
  { kind: 'table', label: 'Table', icon: '▤' }, { kind: 'pivot', label: 'Pivot', icon: '▦' },
  ...Object.entries(EXTRA_VISUALS).map(([kind, type]) => ({ kind: kind as VisualKind, label: type.label, icon: type.icon })),
] as const;
export type Well = 'dimension' | 'rows' | 'columns' | 'values' | 'smallMultiples' | 'breakdown' | 'trend' | 'target';
export interface CategoryFilter { columnName: string; values: string[]; parameterName?: string; operator?: 'EQUALS' | 'GREATER_THAN_OR_EQUAL_TO' | 'LESS_THAN_OR_EQUAL_TO' }
export interface ImportedVisual {
  visualId: string; variant: string; local: boolean; replaced?: boolean; remapped?: boolean;
  /** Copies export under visualId; this identifies their visual in the origin bundle. */
  sourceVisualId?: string;
  dataSets: { identifier: string; arn?: string }[];
  issues: string[]; unmappedFields: string[];
  baseline: Omit<AuthorVisual, 'imported'>;
  filterGroups: { id: string; columnName: string }[];
}
export interface ImportedSheet {
  memberPath: string; sheetId: string; name: string; layout: Placement[]; controls?: AuthorControl[]; objects?: SheetObject[];
  /** Copies export under sheetId; this identifies their sheet in memberPath. */
  sourceSheetId?: string;
}
export type { ImportResult } from '@opensight/bundle-parser';
import type { ImportResult } from '@opensight/bundle-parser';
export interface BundleOrigin {
  original: QsBundle; primaryPath: string; title: string;
  report: ImportResult[]; calculations: CalculatedField[]; emptySheetId?: string;
  /** Server-resolved binding recorded only by the hosted reopen path (#396): the
   * original declaration keeps its source ARN for round-trip export, while this
   * triple ties that declaration to the remapped prepared dataset the server
   * resolved. validateDraft accepts the source ARN only when all three match. */
  hostedBinding?: { identifier: string; dataSetArn: string; datasetId: string };
}
export interface ReferenceLine { id: string; value: number; label: string; color: string }
export function referenceLineValid(value: unknown): value is ReferenceLine {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).id === 'string' && /^refline-[1-9][0-9]*$/.test((value as Record<string, unknown>).id as string) &&
    typeof (value as Record<string, unknown>).value === 'number' && Number.isFinite((value as Record<string, unknown>).value) &&
    typeof (value as Record<string, unknown>).label === 'string' && ((value as Record<string, unknown>).label as string).length <= 128 &&
    typeof (value as Record<string, unknown>).color === 'string' && /^#[0-9a-f]{6}$/i.test((value as Record<string, unknown>).color as string);
}
export interface AuthorVisual {
  o?: OProvenance;
  palette?: string[];
  formatting?: VisualFormatting;
  gauge?: { min: number; max: number };
  bins?: number;
  insightConfiguration?: Record<string, unknown>;
  /** Imported measure identities keep custom field references intact in author wells. */
  insightMeasureIds?: Record<string, string>;
  referenceLines?: ReferenceLine[];
  /** Statistical forecast overlay config (line/area charts with a date dimension; issue #235). */
  forecast?: ForecastConfig;
  id: string; kind: VisualKind; title: string;
  subtitle?: string; subtitleVisible?: boolean;
  dimension: string | null; measures: string[]; rows: string[]; columns: string[];
  trendField?: string;
  targetField?: string;
  /** Explicit imported governed-metric target binding; ordinary targets default to SUM. */
  targetAggregation?: 'SUM' | 'AVG' | 'COUNT' | 'MIN' | 'MAX' | 'DISTINCT_COUNT';
  kpiTrendSort?: KpiTrendSort;
  kpiOptions?: KpiOptions;
  smallMultiples?: string[];
  /** Waterfall breakdown field (QuickSight Breakdowns well). At most one. */
  breakdowns?: string[];
  /** Multiples Options panel state (pie small multiples). Inert until a facet is set. */
  multiplesOptions?: MultiplesOptions;
  /** Group/Color or table row sort by one bound field. Renders through sortConfiguration. */
  groupSort?: GroupSort;
  aggregationSort?: AggregationSort;
  /** Sort each pivot row/column dimension by its own values. */
  pivotFieldSorts?: GroupSort[];
  /** Native row-only label sorts; take precedence over flat field sorts. */
  pivotRowLabelSorts?: GroupSort[];
  /** Native column-only label sorts; take precedence over flat field sorts. */
  pivotColumnLabelSorts?: GroupSort[];
  pivotColumnSort?: PivotColumnSort;
  pivotRowSort?: PivotRowSort;
  /** Category limit: top-N categories with an optional "Other" bucket. Renders through sortConfiguration. */
  sliceLimit?: SliceLimit;
  /** Small multiples panel limit, applied before the layout's panel cap. */
  facetLimit?: FacetLimit;
  /** Order Small multiples panels by their assigned facet field. */
  facetSort?: GroupSort;
  /** Waterfall breakdown limit: top-N breakdown values with an optional per-category
   *  "Other" delta bar. Renders through sortConfiguration. Waterfall only. */
  breakdownLimit?: BreakdownLimit;
  donut: boolean; titleVisible: boolean; legend: boolean; labels: boolean; tooltipVisible: boolean;
  /** Interactions-tab tooltip detail (QuickSight SelectedTooltipType / FieldBasedTooltip parity). */
  tooltipType: 'basic' | 'detailed'; tooltipTitleType: 'primaryValue' | 'fieldId';
  tooltipAggregations: boolean; tooltipHiddenFields: string[];
  /** Dataset measure fields added to the detailed tooltip via "Add field to tooltip". Measures only:
   *  extra measures aggregate at the visual's existing grain, while a dimension would change the grouping. */
  tooltipExtraFields: TooltipExtraField[];
  horizontal: boolean; stacked: boolean; totals: boolean; subtotals: boolean;
  filters: CategoryFilter[];
  filterActions?: FilterAction[];
  urlActions?: UrlAction[];
  navigationActions?: NavigationAction[];
  hierarchy?: DimensionHierarchy;
  dateGrain?: DateGrain;
  interactionFilters?: InteractionFilter[];
  imported?: ImportedVisual;
}
export interface Placement { i: string; x: number; y: number; w: number; h: number }
export interface SheetLayoutSettings { rowHeight: number; margin: number; optimizeWidth?: number }
export const DEFAULT_LAYOUT_SETTINGS = (): SheetLayoutSettings => ({ rowHeight: 42, margin: 12, optimizeWidth: 1600 });
export function layoutSettingsValid(value: unknown): value is SheetLayoutSettings {
  const record = value as Record<string, unknown>;
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Number.isInteger(record.rowHeight) && Number(record.rowHeight) >= 20 && Number(record.rowHeight) <= 120 &&
    Number.isInteger(record.margin) && Number(record.margin) >= 0 && Number(record.margin) <= 48 &&
    (record.optimizeWidth === undefined || (Number.isInteger(record.optimizeWidth) && Number(record.optimizeWidth) >= 480 && Number(record.optimizeWidth) <= 4000));
}
export interface AuthorSheet { objects?: SheetObject[]; controls: AuthorControl[]; id: string; name: string; visuals: AuthorVisual[]; layout: Placement[]; selectedId: string | null; imported?: ImportedSheet; layoutSettings?: SheetLayoutSettings }
export interface AuthorDraft {
  description?: string;
  dataset?: AuthorDataset;
  /** Explicit removal; absent preserves the legacy implicit-sample behavior. */
  noDataset?: true;
  theme?: AnalysisTheme; chrome?: 'light' | 'dark';
  version: 2; parameters: AuthorParameter[]; title: string; sheets: AuthorSheet[]; activeSheetId: string; calculatedFields: CalculatedField[]; bundle?: BundleOrigin;
}
export const GRID_COLUMNS = 12;
const newSheet = (id: string, name: string): AuthorSheet => ({ id, name, controls: [], visuals: [], layout: [], selectedId: null });
export const emptyDraft = (): AuthorDraft => ({ version: 2, parameters: [], title: 'Untitled analysis', sheets: [newSheet('sheet-1', 'Sheet 1')], activeSheetId: 'sheet-1', calculatedFields: [] });
export const activeSheet = (draft: AuthorDraft): AuthorSheet => draft.sheets.find(s => s.id === draft.activeSheetId)!;
export const sheetParameters = (draft: AuthorDraft, sheet = activeSheet(draft)): AuthorParameter[] => draft.parameters.filter(p => !p.memberPath || p.memberPath === (sheet.imported?.memberPath ?? draft.bundle?.primaryPath));
export const dimensionLabel = (kind: VisualKind): string => kind === 'waterfall' ? 'Categories' : kind === 'sankey' ? 'Source' : kind === 'line' ? 'X-axis' : kind === 'table' ? 'Group-by' : kind === 'pivot' ? 'Rows' : 'Category';
export const singleMeasure = (kind: VisualKind): boolean => ['waterfall', 'sankey', 'pie', 'kpi', 'funnel', 'gauge', 'treemap', 'heatmap', 'box', 'wordCloud', 'histogram', 'filledMap', 'pointMap'].includes(kind);
export const noDimensions = (kind: VisualKind): boolean => kind === 'kpi' || kind === 'gauge';
export const grouped = (kind: VisualKind): boolean => ['table', 'pivot', 'treemap', 'heatmap', 'box', 'pointMap', 'radar', 'sankey'].includes(kind);
export const splitDimensions = (kind: VisualKind): boolean => ['pivot', 'heatmap', 'pointMap', 'radar', 'sankey'].includes(kind);
export const hasSmallMultiplesWell = (kind: VisualKind): boolean => ['bar', 'bar100', 'line', 'area', 'combo', 'pie'].includes(kind);
export const hasBreakdownWell = (kind: VisualKind): boolean => kind === 'waterfall';
export const capabilityNote = (kind: VisualKind): string => extraKind(kind) ? EXTRA_VISUALS[kind].note : kind === 'kpi' ? 'One SUM measure; optional target value and date or categorical trend group.' : tabular(kind) ? 'Additive SUM totals over supplied groups; nulls remain null.' : 'One category dimension; measures use SUM. Pie requires nonnegative values.';
export const tabular = (kind: VisualKind): boolean => kind === 'table' || kind === 'pivot';
/** A target may use the same source column as the value, but its field ID is distinct. */
export const kpiTargetFieldId = (visual: AuthorVisual): string | undefined => visual.targetField && (visual.measures.includes(visual.targetField) ? `target:${visual.targetField}` : visual.targetField);
/** Effective aggregation of one author measure binding: a governed metric
 *  contributes its declared default aggregation; any other field is SUM. */
export const authorMeasureAggregation = (name: string, dataset?: AuthorDataset): string =>
  (dataset?.metrics ? resolveMetricPublication(name, dataset.metrics)?.defaultAggregation : undefined) ?? 'SUM';
/** A trended KPI groups its measures by period, so the primary measure and
 *  the target must both aggregate as SUM — the restriction the native planner
 *  and the compiler already enforce. One shared eligibility check for
 *  assignment, draft validation and query construction (#318): returns a
 *  specific diagnostic, or undefined when the bindings are eligible. */
export function kpiTrendAggregationProblem(visual: AuthorVisual, dataset?: AuthorDataset): string | undefined {
  if (visual.kind !== 'kpi' || !visual.trendField) return undefined;
  const primary = visual.measures[0];
  if (primary !== undefined && authorMeasureAggregation(primary, dataset) !== 'SUM')
    return `KPI_TREND_AGGREGATION: A trended KPI requires a SUM primary measure; ${primary} aggregates as ${authorMeasureAggregation(primary, dataset)}. Remove the trend group or choose a SUM measure.`;
  if (visual.targetField && (visual.targetAggregation ?? authorMeasureAggregation(visual.targetField, dataset)) !== 'SUM')
    return `KPI_TREND_AGGREGATION: A trended KPI requires a SUM target; ${visual.targetField} aggregates as ${visual.targetAggregation ?? authorMeasureAggregation(visual.targetField, dataset)}. Remove the trend group or choose a SUM target.`;
  return undefined;
}
export const visualDimensions = (visual: AuthorVisual): string[] => visual.kind === 'kpi' && visual.trendField ? [visual.trendField] : noDimensions(visual.kind) ? [] : grouped(visual.kind)
  ? [...visual.rows, ...visual.columns] : visual.dimension === null ? [] : [visual.dimension];
const originalIds = (draft: AuthorDraft, visual: boolean): string[] => (draft.bundle?.original.members ?? []).flatMap(({ resource }) => resource.resourceType === 'analysis' || resource.resourceType === 'dashboard' ? (resource.definition.sheets ?? []).flatMap(s => visual ? (s.visuals ?? []).map(v => Object.values(v)[0]!.visualId) : [s.sheetId]) : []);
const nextId = (prefix: string, ids: string[]): string => {
  let n = 1;
  while (ids.includes(`${prefix}-${n}`)) n++;
  return `${prefix}-${n}`;
};
export const defaults = () => ({ rows: [] as string[], columns: [] as string[], titleVisible: true, legend: true, labels: false, tooltipVisible: true,
  tooltipType: 'basic' as const, tooltipTitleType: 'primaryValue' as const, tooltipAggregations: true, tooltipHiddenFields: [] as string[],
  tooltipExtraFields: [] as TooltipExtraField[],
  horizontal: false, stacked: false, totals: false, subtotals: false, filters: [] as CategoryFilter[] });
/** Defaults for the Multiples Options panel: today's automatic behavior
 *  (auto grid, 20-panel cap, small centered titles, no panel chrome). */
export const defaultMultiplesOptions = (): MultiplesOptions => ({
  visibleRows: 'auto', visibleColumns: 'auto', panelCount: 20,
  title: { size: 'small', bold: false, italic: false, underline: false, align: 'center' },
  border: { enabled: false, widthPx: 1, style: 'solid', color: '#9aa3b2' },
  gutter: false, background: false,
});
/** Fail-closed structural validation for the Multiples Options panel state
 *  (localStorage drafts are untrusted; the compiler's parser is the lenient
 *  counterpart for foreign bundles). Requires the complete shape. */
export function multiplesOptionsValid(value: unknown): value is MultiplesOptions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const autoOrInt = (x: unknown): boolean => x === 'auto' || (typeof x === 'number' && Number.isInteger(x) && x >= 1);
  if (!autoOrInt(v.visibleRows) || !autoOrInt(v.visibleColumns)) return false;
  if (typeof v.panelCount !== 'number' || !Number.isInteger(v.panelCount) || v.panelCount < 1 || v.panelCount > 20) return false;
  const title = v.title as Record<string, unknown> | undefined;
  if (!title || typeof title !== 'object' || Array.isArray(title)) return false;
  if (title.size !== 'small' && title.size !== 'medium' && title.size !== 'large') return false;
  if (typeof title.bold !== 'boolean' || typeof title.italic !== 'boolean' || typeof title.underline !== 'boolean') return false;
  if (title.align !== 'left' && title.align !== 'center' && title.align !== 'right') return false;
  const border = v.border as Record<string, unknown> | undefined;
  if (!border || typeof border !== 'object' || Array.isArray(border)) return false;
  if (typeof border.enabled !== 'boolean') return false;
  if (typeof border.widthPx !== 'number' || !Number.isFinite(border.widthPx) || border.widthPx <= 0) return false;
  if (border.style !== 'solid' && border.style !== 'dashed' && border.style !== 'dotted') return false;
  if (typeof border.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(border.color)) return false;
  if (typeof v.gutter !== 'boolean' || typeof v.background !== 'boolean') return false;
  // No unknown keys at any level.
  return Object.keys(v).length === 7 && Object.keys(title).length === 5 && Object.keys(border).length === 4;
}
/** Group/Color sort for one visual: sort the slices/segments by one bound field. */
export interface GroupSort { fieldId: string; direction: 'ASC' | 'DESC' }
/** Fail-closed structural validation for the Group/Color sort (field membership is enforced where the visual is known). */
export function groupSortValid(value: unknown): value is GroupSort {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 2 && typeof v.fieldId === 'string' && !!v.fieldId && !v.fieldId.includes('\0') && (v.direction === 'ASC' || v.direction === 'DESC');
}
/** Aggregation sorts store draft column names, with membership checked separately. */
export function aggregationSortValid(value: unknown): value is AggregationSort {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 4 && groupSortValid({ fieldId: v.fieldId, direction: v.direction }) &&
    typeof v.measureFieldId === 'string' && !!v.measureFieldId.trim() && !v.measureFieldId.includes('\0') &&
    typeof v.aggregation === 'string' && (SORT_AGGREGATIONS as readonly string[]).includes(v.aggregation);
}
function cleanAggregationSort(visual: AuthorVisual): AuthorVisual {
  const sort = visual.aggregationSort;
  if (!sort || ['bar', 'bar100', 'pie'].includes(visual.kind) && sort.fieldId === visual.dimension && visual.measures.includes(sort.measureFieldId)) return visual;
  const next = { ...visual };
  delete next.aggregationSort;
  return next;
}
/** Facet sorts share the field-sort shape; callers also check facet membership. */
export function facetSortValid(value: unknown): value is GroupSort {
  return groupSortValid(value);
}
/** Pivot sorts require unique, explicit field/direction pairs. */
export function pivotFieldSortsValid(value: unknown): value is GroupSort[] {
  return Array.isArray(value) && value.every(sort => groupSortValid(sort) && !!sort.fieldId.trim() && sort.fieldId === sort.fieldId.trim()) &&
    new Set(value.map(sort => sort.fieldId)).size === value.length;
}
/** Native row-label sorts share the explicit field/direction shape. */
export function pivotRowLabelSortsValid(value: unknown): value is GroupSort[] {
  return pivotFieldSortsValid(value);
}
function cleanPivotRowLabelSorts(visual: AuthorVisual): AuthorVisual {
  if (!visual.pivotRowLabelSorts) return visual;
  const sorts = visual.kind === 'pivot' ? visual.pivotRowLabelSorts.filter(sort => visual.rows.includes(sort.fieldId)) : [];
  if (visual.kind === 'pivot' && sorts.length === visual.pivotRowLabelSorts.length) return visual;
  const next: AuthorVisual = { ...visual, pivotRowLabelSorts: sorts };
  if (!sorts.length) delete next.pivotRowLabelSorts;
  return next;
}
/** Native column-label sorts share the explicit field/direction shape. */
export function pivotColumnLabelSortsValid(value: unknown): value is GroupSort[] {
  return pivotFieldSortsValid(value);
}
function cleanPivotColumnLabelSorts(visual: AuthorVisual): AuthorVisual {
  if (!visual.pivotColumnLabelSorts) return visual;
  const sorts = visual.kind === 'pivot' ? visual.pivotColumnLabelSorts.filter(sort => visual.columns.includes(sort.fieldId)) : [];
  if (visual.kind === 'pivot' && sorts.length === visual.pivotColumnLabelSorts.length) return visual;
  const next: AuthorVisual = { ...visual, pivotColumnLabelSorts: sorts };
  if (!sorts.length) delete next.pivotColumnLabelSorts;
  return next;
}
/** Column sorts store a bound draft measure and the shared aggregation enum. */
export function pivotColumnSortValid(value: unknown): value is PivotColumnSort {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 3 && aggregationSortValid({ ...v, fieldId: 'column' });
}
function cleanPivotColumnSort(visual: AuthorVisual): AuthorVisual {
  const sort = visual.pivotColumnSort;
  if (!sort || visual.kind === 'pivot' && visual.columns.length > 0 && visual.measures.includes(sort.measureFieldId)) return visual;
  const next = { ...visual };
  delete next.pivotColumnSort;
  return next;
}
/** Row sorts share the column-sort shape; the draft measure is bound the same way. */
export function pivotRowSortValid(value: unknown): value is PivotRowSort {
  return pivotColumnSortValid(value);
}
/** Trend sorts keep field sorts unchanged and add a paired measure/aggregation. */
export interface KpiTrendSort extends GroupSort {
  measureFieldId?: string;
  aggregation?: AggregationSort['aggregation'];
}
export function kpiTrendSortValid(value: unknown): value is KpiTrendSort {
  return (groupSortValid(value) || aggregationSortValid(value) && value.measureFieldId === value.measureFieldId.trim()) &&
    !!value.fieldId.trim() && value.fieldId === value.fieldId.trim();
}
function cleanKpiTrend(visual: AuthorVisual): AuthorVisual {
  const dropOptions = visual.kind !== 'kpi' && Object.hasOwn(visual, 'kpiOptions');
  const dropTarget = Object.hasOwn(visual, 'targetField') && (visual.kind !== 'kpi' || !visual.targetField);
  const dropTargetAggregation = Object.hasOwn(visual, 'targetAggregation') && (visual.kind !== 'kpi' || !visual.targetField || !visual.targetAggregation);
  const dropTrend = Object.hasOwn(visual, 'trendField') && (visual.kind !== 'kpi' || !visual.trendField);
  const dropSort = Object.hasOwn(visual, 'kpiTrendSort') && (!visual.kpiTrendSort || visual.kind !== 'kpi' || !visual.trendField || visual.kpiTrendSort.fieldId !== visual.trendField || !kpiTrendSortValid(visual.kpiTrendSort) || visual.kpiTrendSort.measureFieldId !== undefined && !visual.measures.includes(visual.kpiTrendSort.measureFieldId));
  if (!dropOptions && !dropTrend && !dropSort && !dropTarget && !dropTargetAggregation) return visual;
  const next = { ...visual };
  if (dropOptions) delete next.kpiOptions;
  if (dropTarget) delete next.targetField;
  if (dropTargetAggregation) delete next.targetAggregation;
  if (dropTrend) delete next.trendField;
  if (dropSort) delete next.kpiTrendSort;
  return next;
}
function cleanPivotRowSort(visual: AuthorVisual): AuthorVisual {
  const sort = visual.pivotRowSort;
  if (!sort || visual.kind === 'pivot' && visual.rows.length > 0 && visual.measures.includes(sort.measureFieldId)) return visual;
  const next = { ...visual };
  delete next.pivotRowSort;
  return next;
}
function cleanPivotFieldSorts(visual: AuthorVisual): AuthorVisual {
  if (!visual.pivotFieldSorts) return visual;
  const sorts = visual.kind === 'pivot' ? visual.pivotFieldSorts.filter(sort => [...visual.rows, ...visual.columns].includes(sort.fieldId)) : [];
  if (visual.kind === 'pivot' && sorts.length === visual.pivotFieldSorts.length) return visual;
  const next: AuthorVisual = { ...visual, pivotFieldSorts: sorts };
  if (!sorts.length) delete next.pivotFieldSorts;
  return next;
}
/** Category limit: show the top N categories, rolling the rest into an
 *  "Other" bucket (QuickSight CategoryItemsLimit parity). Unset means no limit. */
export interface SliceLimit { count: number; includeOther: boolean }
/** Fail-closed structural validation for the category limit. */
export function sliceLimitValid(value: unknown): value is SliceLimit {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 2 && Number.isInteger(v.count) && (v.count as number) >= 1 && (v.count as number) <= 100 && typeof v.includeOther === 'boolean';
}
/** Small multiples limit: first N facet groups and an optional "Other" panel. */
export interface FacetLimit { count: number; includeOther: boolean }
/** Fail-closed structural validation for the small multiples panel limit. */
export function facetLimitValid(value: unknown): value is FacetLimit {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 2 && Number.isInteger(v.count) && (v.count as number) >= 1 && (v.count as number) <= 100 && typeof v.includeOther === 'boolean';
}
/** Waterfall breakdown limit: show the top N breakdown values in first-appearance
 *  order, rolling the rest into a per-category "Other" delta bar
 *  (QuickSight BreakdownItemsLimit parity). Unset means no limit. */
export interface BreakdownLimit { count: number; includeOther: boolean }
/** Fail-closed structural validation for the waterfall breakdown limit. */
export function breakdownLimitValid(value: unknown): value is BreakdownLimit {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 2 && Number.isInteger(v.count) && (v.count as number) >= 1 && (v.count as number) <= 100 && typeof v.includeOther === 'boolean';
}
export const TOOLTIP_AGGREGATIONS = ['SUM', 'AVG', 'MIN', 'MAX', 'COUNT'] as const;
export type TooltipAggregation = typeof TOOLTIP_AGGREGATIONS[number];
/** A dataset measure field added to the detailed tooltip. Aggregation is per-field; label overrides the field name. */
export interface TooltipExtraField { field: string; label?: string; aggregation: TooltipAggregation }
/** Fail-closed structural validation for tooltip extra fields (dataset membership is enforced where the dataset is known). */
export function tooltipExtraFieldValid(value: unknown): value is TooltipExtraField {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (!Object.keys(v).every(k => ['field', 'label', 'aggregation'].includes(k))) return false;
  if (typeof v.field !== 'string' || !v.field.trim() || v.field !== v.field.trim() || v.field.includes('\0')) return false;
  if (v.label !== undefined && (typeof v.label !== 'string' || v.label.length > 128)) return false;
  return v.aggregation !== undefined && (TOOLTIP_AGGREGATIONS as readonly string[]).includes(v.aggregation as string);
}
export function tooltipExtraFieldsValid(value: unknown): value is TooltipExtraField[] {
  return Array.isArray(value) && value.every(tooltipExtraFieldValid) && new Set(value.map(v => (v as TooltipExtraField).field)).size === value.length;
}
/** Fail-closed validation for the Interactions-tab tooltip detail patch. */
export function tooltipPatchValid(patch: unknown): patch is Partial<Pick<AuthorVisual, 'tooltipType' | 'tooltipTitleType' | 'tooltipAggregations' | 'tooltipHiddenFields' | 'tooltipExtraFields'>> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return false;
  const p = patch as Record<string, unknown>;
  const keys = ['tooltipType', 'tooltipTitleType', 'tooltipAggregations', 'tooltipHiddenFields', 'tooltipExtraFields'];
  if (!Object.keys(p).every(k => keys.includes(k))) return false;
  if (p.tooltipType !== undefined && p.tooltipType !== 'basic' && p.tooltipType !== 'detailed') return false;
  if (p.tooltipTitleType !== undefined && p.tooltipTitleType !== 'primaryValue' && p.tooltipTitleType !== 'fieldId') return false;
  if (p.tooltipAggregations !== undefined && typeof p.tooltipAggregations !== 'boolean') return false;
  if (p.tooltipHiddenFields !== undefined && (!Array.isArray(p.tooltipHiddenFields) || !p.tooltipHiddenFields.every(n => typeof n === 'string' && !!n.trim() && n === n.trim() && !n.includes('\0')) || new Set(p.tooltipHiddenFields).size !== p.tooltipHiddenFields.length)) return false;
  if (p.tooltipExtraFields !== undefined && !tooltipExtraFieldsValid(p.tooltipExtraFields)) return false;
  return true;
}

/** Use the execution parser and retain expression text byte for byte. Persistence
 * may defer schema-dependent field types after replacement; literal types,
 * syntax and function restrictions still undergo the same validation. */
export function expressionError(expression: string, existing: readonly DataField[] = [], deferredFields: readonly string[] = []): string | undefined {
  try { parseExpression(expression, '$.expression', { validationOnly: true, bind: name => {
    const field = existing.find(f => f.name === name);
    return { scalarType: deferredFields.includes(name) || !field ? 'unknown' : field.type === 'DATETIME' ? 'datetime' : field.type === 'STRING' ? 'string' : 'number', nullable: true };
  } }); } catch (e) { return (e instanceof Error ? e.message : String(e)).replace(/^\$\.expression: /, ''); }
}
export function calculationError(field: CalculatedField, existing: readonly DataField[], deferredFields: readonly string[] = []): string | undefined {
  if (!/^[A-Za-z_][A-Za-z0-9_ ]{0,127}$/.test(field.name.trim())) return 'Use a field name starting with a letter or underscore (up to 128 characters).';
  if (existing.some(f => f.name.toLowerCase() === field.name.trim().toLowerCase())) return 'A field with that name already exists.';
  if (!field.expression.trim()) return 'Enter an expression.';
  if (field.expression.length > 10000 || /[;`\0]|--|\/\*|\*\/|=>|\b(?:eval|Function|fetch|require|import|exec|window|document|process|globalThis)\b/i.test(field.expression)) return 'Remove scripts, comments, or statement separators from the expression.';
  if (field.role !== 'dimension' && field.role !== 'measure') return 'Choose a field role.';
  return expressionError(field.expression, existing, deferredFields);
}
export type AuthorAction =
  | { type: 'object-add'; kind: 'text' }
  | { type: 'object-add'; kind: 'image'; dataUri: string; alt?: string; sheetId?: string }
  | { type: 'object-text'; id: string; content: string }
  | { type: 'object-style'; id: string; style: Partial<TextStyle> }
  | { type: 'object-image'; id: string; alt?: string; keepAspectRatio?: boolean; opacity?: number }
  | { type: 'object-link'; id: string; linkUrl: string }
  | { type: 'analysis-settings'; title: string; description: string; theme?: AnalysisTheme }
  | { type: 'theme'; theme: AnalysisTheme }
  | { type: 'chrome'; mode: 'light' | 'dark' }
  | { type: 'palette'; palette?: string[] }
  | { type: 'formatting'; formatting: VisualFormatting }
  | { type: 'pivot-row-group'; id: string; path: Cell[]; collapsed: boolean }
  | { type: 'gauge'; min: number; max: number }
  | { type: 'bins'; bins: number }
  | { type: 'insight'; configuration: Record<string, unknown> }
  | { type: 'hierarchy'; hierarchy: DimensionHierarchy | null }
  | { type: 'filter-actions'; actions: FilterAction[] }
  | { type: 'url-actions'; actions: UrlAction[] }
  | { type: 'navigation-actions'; actions: NavigationAction[] }
  | { type: 'navigate'; sourceId: string; actionId: string; selection: Selection }
  | { type: 'import'; draft: AuthorDraft }
  | { type: 'parameter-add'; parameter: Omit<AuthorParameter, 'id'> }
  | { type: 'parameter-value'; id: string; values: ParameterValue[] }
  | { type: 'parameter-default'; id: string; values: ParameterValue[] }
  | { type: 'remap'; id: string }
  | { type: 'sheet-remap'; id: string }
  | { type: 'analysis-title'; title: string }
  | { type: 'metrics'; metrics: readonly PublishedMetric[] }
  | { type: 'dataset'; dataset?: AuthorDataset }
  | { type: 'sheet-add'; name?: string; settings?: SheetLayoutSettings }
  | { type: 'control-add'; control: Omit<AuthorControl, 'id'> }
  | { type: 'control-remove'; id: string }
  | { type: 'control-move'; id: string; offset: -1 | 1 }
  | { type: 'control-bind'; id: string; parameterId: string }
  | { type: 'sheet-select' | 'sheet-delete'; id: string }
  | { type: 'sheet-duplicate'; id: string }
  | { type: 'sheet-rename'; id: string; name: string }
  | { type: 'sheet-title' | 'sheet-description' }
  | { type: 'sheet-layout-settings'; id: string; settings: SheetLayoutSettings }
  | { type: 'layout'; sheetId: string; layout: readonly Placement[] }
  | { type: 'calculation-add'; field: CalculatedField }
  | { type: 'o-replace'; id: string; visual: AuthorVisual; calculatedFields: CalculatedField[] }
  | { type: 'o-add-many'; target: { kind: 'new-sheet'; name: string } | { kind: 'sheet'; sheetId: string }; items: { visual: AuthorVisual; calculatedFields: CalculatedField[]; placement: Placement }[] }
  | { type: 'o-add'; visual: AuthorVisual; calculatedFields: CalculatedField[] }
  | { type: 'add'; kind: VisualKind; empty?: boolean }
  | { type: 'assign-with-no-selection'; field: string; well?: Well }
  | { type: 'select' | 'remove'; id: string }
  | { type: 'move'; id: string; offset: -1 | 1 }
  | { type: 'kind'; kind: VisualKind }
  | { type: 'measure-move'; index: number; offset: -1 | 1 }
  | { type: 'title'; title: string }
  | { type: 'subtitle'; subtitle: string; visible: boolean }
  | { type: 'legend-position'; position: LegendPosition }
  | { type: 'legend-title'; title: LegendTitle | undefined }
  | { type: 'group-title'; title: GroupTitle | undefined }
  | { type: 'group-sort'; sort: GroupSort | undefined }
  | { type: 'aggregation-sort'; sort: AggregationSort | undefined }
  | { type: 'pivot-column-sort'; sort: PivotColumnSort | undefined }
  | { type: 'kpi-trend-sort'; sort: KpiTrendSort | undefined }
  | { type: 'pivot-row-sort'; sort: PivotRowSort | undefined }
  | { type: 'pivot-field-sorts'; sorts: GroupSort[] | undefined }
  | { type: 'pivot-row-label-sorts'; sorts: GroupSort[] | undefined }
  | { type: 'pivot-column-label-sorts'; sorts: GroupSort[] | undefined }
  | { type: 'slice-limit'; limit: SliceLimit | undefined }
  | { type: 'facet-limit'; limit: FacetLimit | undefined }
  | { type: 'facet-sort'; sort: GroupSort | undefined }
  | { type: 'breakdown-limit'; limit: BreakdownLimit | undefined }
  | { type: 'legend-value-style'; style: LegendTextStyle | undefined }
  | { type: 'data-labels'; labels: DataLabels | undefined }
  | { type: 'card-style'; style: CardStyle | undefined }
  | { type: 'card-layout'; layout: CardLayout | undefined }
  | { type: 'alt-text'; altText: string | undefined }
  | { type: 'donut'; donut: boolean }
  | { type: 'display'; property: 'titleVisible' | 'legend' | 'labels' | 'tooltipVisible' | 'horizontal' | 'stacked' | 'totals' | 'subtotals'; value: boolean }
  | { type: 'tooltip'; patch: Partial<Pick<AuthorVisual, 'tooltipType' | 'tooltipTitleType' | 'tooltipAggregations' | 'tooltipHiddenFields' | 'tooltipExtraFields'>> }
  | { type: 'multiples-options'; options: MultiplesOptions }
  | { type: 'reference-line-add' }
  | { type: 'reference-line-update'; id: string; patch: Partial<Omit<ReferenceLine, 'id'>> }
  | { type: 'reference-line-remove'; id: string }
  | { type: 'forecast'; forecast: ForecastConfig | undefined }
  | { type: 'filter-parameter'; columnName: string; parameterName: string; operator?: CategoryFilter['operator'] }
  | { type: 'filter'; columnName: string; values: string[] | null }
  | { type: 'assign' | 'unassign'; field: string; well?: Well };

export function validLayout(layout: readonly Placement[], visuals: readonly { id: string }[]): boolean {
  return layout.length === visuals.length && new Set(layout.map(p => p.i)).size === layout.length && layout.every(p =>
    visuals.some(v => v.id === p.i) && [p.x, p.y, p.w, p.h].every(Number.isSafeInteger) && p.x >= 0 && p.y >= 0 &&
    p.w >= 3 && p.h >= 4 && p.x + p.w <= GRID_COLUMNS && p.y + p.h <= 10000);
}
const cleanLayout = (layout: readonly Placement[]): Placement[] => layout.map(({ i, x, y, w, h }) => ({ i, x, y, w, h }));
/** Remove one formatting key; drop the whole formatting object when nothing remains. */
const stripFormattingKey = (formatting: VisualFormatting | undefined, key: 'legendTitle' | 'legendValueStyle' | 'groupTitle' | 'altText' | 'dataLabels' | 'cardStyle' | 'cardLayout'): VisualFormatting | undefined => {
  if (!formatting) return undefined;
  const rest = { ...formatting };
  delete rest[key];
  return Object.keys(rest).length ? rest : undefined;
};

/** Immutable transitions shared by field buttons, pills, sheet tabs and drag/resize callbacks. */
export function authorReducer(draft: AuthorDraft, action: AuthorAction): AuthorDraft {
  if (action.type === 'analysis-settings') {
    if (analysisSettingsError(action)) return draft;
    return { ...draft, title: action.title.trim(),
      ...(action.description || draft.description !== undefined ? { description: action.description } : {}),
      ...(action.theme ? { theme: structuredClone(action.theme) } : {}) };
  }
  if (action.type === 'theme') return themeValid(action.theme) ? { ...draft, theme: structuredClone(action.theme) } : draft;
  if (action.type === 'chrome') return { ...draft, chrome: action.mode };
  if (action.type === 'import') { validateDraft(action.draft); return action.draft; }
  if (action.type === 'parameter-add') {
    const p = { ...action.parameter, id: nextId('parameter', draft.parameters.map(p => p.id)) };
    if (parameterError(p) || draft.parameters.some(e => e.name === p.name && (!e.memberPath || !p.memberPath || e.memberPath === p.memberPath))) return draft;
    return { ...draft, parameters: [...draft.parameters, p] };
  }
  if (action.type === 'parameter-value' || action.type === 'parameter-default') return { ...draft, parameters: draft.parameters.map(p => p.id !== action.id || parameterValueError(p, action.values) ? p : { ...p, [action.type === 'parameter-value' ? 'values' : 'defaultValues']: [...action.values] }) };
  if (action.type === 'navigate') {
    const source = activeSheet(draft).visuals.find(v => v.id === action.sourceId);
    const navigation = source?.navigationActions?.find(a => a.id === action.actionId);
    if (!source || !navigation) return draft;
    const result = resolveNavigationAction(draft, source, navigation, action.selection);
    if (result.problem !== undefined) return draft;
    const updated = result.value.parameters.reduce((next, parameter) => authorReducer(next, { type: 'parameter-value', ...parameter }), draft);
    return authorReducer(updated, { type: 'sheet-select', id: result.value.targetSheetId });
  }
  if (action.type === 'analysis-title') return { ...draft, title: action.title };
  // Manage data: swap or clear the analysis dataset while keeping sheets,
  // visuals, parameters and calculated fields. Unlike 'import' this is an
  // undoable edit, not a document boundary.
  if (action.type === 'metrics') return draft.dataset && JSON.stringify(draft.dataset.metrics ?? []) !== JSON.stringify(action.metrics) ? { ...draft, dataset: { ...draft.dataset, metrics: action.metrics } } : draft;
  if (action.type === 'dataset') {
    const { dataset: _dataset, noDataset: _noDataset, ...content } = draft;
    // The sample uses the existing implicit schema/query path, never a prepared
    // dataset named "sales" (which persisted draft validation deliberately rejects).
    return !action.dataset ? { ...content, noDataset: true }
      : action.dataset.id === 'sales' ? content : { ...content, dataset: action.dataset };
  }
  if (action.type === 'calculation-add') {
    if (calculationError(action.field, dataFields(draft.calculatedFields, draft.dataset))) return draft;
    return { ...draft, calculatedFields: [...draft.calculatedFields, { ...action.field, name: action.field.name.trim() }] };
  }
  if (action.type === 'sheet-add') {
    const id = nextId('sheet', [...draft.sheets.map(s => s.id), ...originalIds(draft, false), ...draft.sheets.flatMap(s => s.visuals.flatMap(v => (v.navigationActions ?? []).map(a => a.targetSheetId)))]);
    const sheet = newSheet(id, action.name?.trim() || `Sheet ${id.slice(6)}`);
    if (action.settings && layoutSettingsValid(action.settings)) sheet.layoutSettings = { ...action.settings };
    return { ...draft, sheets: [...draft.sheets, sheet], activeSheetId: id };
  }
  if (action.type === 'sheet-select') return draft.sheets.some(s => s.id === action.id) ? { ...draft, activeSheetId: action.id } : draft;
  if (action.type === 'sheet-remap') return { ...draft, sheets: draft.sheets.map(s => s.id === action.id
    ? { ...s, visuals: s.visuals.map(v => v.imported && !v.imported.local ? remapVisual(v) : v) } : s) };
  if (action.type === 'sheet-rename') return action.name.trim() ? { ...draft, sheets: draft.sheets.map(s => s.id === action.id ? { ...s, name: action.name.trim() } : s) } : draft;
  if (action.type === 'sheet-delete') {
    const index = draft.sheets.findIndex(s => s.id === action.id);
    if (index < 0 || draft.sheets.length === 1) return draft;
    const sheets = draft.sheets.filter(s => s.id !== action.id);
    return { ...draft, sheets, activeSheetId: draft.activeSheetId === action.id ? sheets[Math.min(index, sheets.length - 1)]!.id : draft.activeSheetId };
  }
  if (action.type === 'sheet-duplicate') {
    const source = draft.sheets.find(s => s.id === action.id);
    if (!source) return draft;
    const used = new Set([...draft.sheets.flatMap(s => [s.id,
      ...s.visuals.flatMap(v => [v.id, ...(v.filterActions ?? []).map(a => a.id), ...(v.urlActions ?? []).map(a => a.id), ...(v.navigationActions ?? []).map(a => a.id)]),
      ...s.controls.map(c => c.id), ...(s.objects ?? []).map(o => o.id)]), ...originalIds(draft, true), ...originalIds(draft, false)]);
    const remap = new Map<string, string>();
    const fresh = (prefix: string, old: string): string => {
      let id = remap.get(old);
      if (!id) { let n = 1; while (used.has(`${prefix}-${n}`)) n++; id = `${prefix}-${n}`; used.add(id); remap.set(old, id); }
      return id;
    };
    const copy: AuthorSheet = structuredClone(source);
    copy.id = fresh('sheet', source.id);
    copy.name = `${source.name} (copy)`;
    copy.selectedId = null;
    for (const visual of copy.visuals) {
      visual.id = fresh('visual', visual.id);
      for (const item of [...visual.filterActions ?? [], ...visual.urlActions ?? [], ...visual.navigationActions ?? []]) item.id = fresh('action', item.id);
      for (const nav of visual.navigationActions ?? []) if (nav.targetSheetId === source.id) nav.targetSheetId = copy.id;
    }
    for (const object of copy.objects ?? []) { object.id = fresh('object', object.id); delete object.importedId; }
    for (const control of copy.controls) control.id = fresh('control', control.id);
    // Every ID is allocated now, so rewrite intra-sheet references to the
    // copies. References that were never allocated (genuinely external
    // targets) are preserved as-is.
    for (const visual of copy.visuals) {
      for (const filter of visual.filterActions ?? []) {
        if (filter.targets !== 'all') filter.targets = filter.targets.map(id => remap.get(id) ?? id);
        filter.mappings = Object.fromEntries(Object.entries(filter.mappings).map(([id, field]) => [remap.get(id) ?? id, field]));
      }
    }
    for (const control of copy.controls) {
      if (control.cascade) control.cascade = control.cascade.map(parent => ({ ...parent, controlId: remap.get(parent.controlId) ?? parent.controlId }));
      // Like objects above: the copy is a new control identity, so an
      // importedId would collide with the original on export.
      delete control.importedId;
    }
    copy.layout = copy.layout.map(p => ({ ...p, i: remap.get(p.i) ?? p.i }));
    if (copy.imported) {
      copy.imported.sourceSheetId ??= copy.imported.sheetId;
      copy.imported.sheetId = copy.id;
      for (const visual of copy.visuals) if (visual.imported) {
        visual.imported.sourceVisualId ??= visual.imported.visualId;
        visual.imported.visualId = visual.id;
        // Bindings belong to the source sheet. The copy exports its own filters.
        visual.imported.filterGroups = [];
        const { imported, ...baseline } = visual;
        imported.baseline = structuredClone(baseline);
      }
    }
    if (source.selectedId && remap.has(source.selectedId)) copy.selectedId = remap.get(source.selectedId)!;
    return { ...draft, sheets: [...draft.sheets, copy], activeSheetId: copy.id };
  }
  if (action.type === 'sheet-layout-settings') {
    const target = draft.sheets.find(s => s.id === action.id);
    if (!target || !layoutSettingsValid(action.settings)) return draft;
    const settings = { ...action.settings };
    if (JSON.stringify(settings) === JSON.stringify(target.layoutSettings ?? DEFAULT_LAYOUT_SETTINGS())) return draft;
    return { ...draft, sheets: draft.sheets.map(s => s.id === action.id ? { ...s, layoutSettings: settings } : s) };
  }
  if (action.type === 'layout') {
    const sheet = draft.sheets.find(s => s.id === action.sheetId);
    const layout = cleanLayout(action.layout);
    if (!sheet || !validLayout(layout, [...sheet.visuals, ...sheet.objects ?? []]) || JSON.stringify(layout) === JSON.stringify(sheet.layout)) return draft;
    return { ...draft, sheets: draft.sheets.map(s => s === sheet ? { ...s, layout } : s) };
  }
  const sheet = action.type === 'object-add' && action.kind === 'image' && action.sheetId ? draft.sheets.find(s => s.id === action.sheetId) : activeSheet(draft);
  if (!sheet) return draft;
  const update = (changes: Partial<AuthorSheet>): AuthorDraft => ({ ...draft, sheets: draft.sheets.map(s => s === sheet ? { ...s, ...changes } : s) });
  const objects = sheet.objects ?? [];
  if (action.type === 'object-add') {
    const reserved = (draft.bundle?.original.members ?? []).flatMap(({ resource }) => resource.resourceType === 'analysis' || resource.resourceType === 'dashboard' ? (resource.definition.sheets ?? []).flatMap(s => [...(Array.isArray(s.textBoxes) ? s.textBoxes : []), ...(Array.isArray(s.images) ? s.images : [])].flatMap(o => isObject(o) ? [String(o.sheetTextBoxId ?? o.sheetImageId)] : [])) : []);
    const id = nextId('object', [...draft.sheets.flatMap(s => [...s.visuals, ...s.objects ?? []].flatMap(o => [o.id, 'importedId' in o ? o.importedId ?? '' : ''])), ...reserved, ...originalIds(draft, true)]);
    const object: SheetObject = action.kind === 'text' ? { id, kind: 'text', content: 'Add text', style: defaultTextStyle() }
      : { id, kind: 'image', dataUri: action.dataUri, alt: action.alt ?? 'Embedded image', keepAspectRatio: true, opacity: 1 };
    if (!sheetObjectValid(object)) return draft;
    const bottom = Math.max(0, ...sheet.layout.map(p => p.y + p.h));
    return update({ objects: [...objects, object], selectedId: id, layout: [...sheet.layout, { i: id, x: 0, y: bottom, w: 6, h: 4 }] });
  }
  if (action.type === 'sheet-title' || action.type === 'sheet-description') {
    const reserved = (draft.bundle?.original.members ?? []).flatMap(({ resource }) => resource.resourceType === 'analysis' || resource.resourceType === 'dashboard' ? (resource.definition.sheets ?? []).flatMap(s => [...(Array.isArray(s.textBoxes) ? s.textBoxes : []), ...(Array.isArray(s.images) ? s.images : [])].flatMap(o => isObject(o) ? [String(o.sheetTextBoxId ?? o.sheetImageId)] : [])) : []);
    const id = nextId('object', [...draft.sheets.flatMap(s => [...s.visuals, ...s.objects ?? []].flatMap(o => [o.id, 'importedId' in o ? o.importedId ?? '' : ''])), ...reserved, ...originalIds(draft, true)]);
    const isTitle = action.type === 'sheet-title';
    const object: SheetObject = { id, kind: 'text', content: isTitle ? sheet.name : 'Add description',
      style: isTitle ? { fontSize: 24, bold: true, italic: false, underline: false, color: '#202938', alignment: 'left' }
        : { fontSize: 14, bold: false, italic: false, underline: false, color: '#202938', alignment: 'left' } };
    if (!sheetObjectValid(object)) return draft;
    const height = 4;
    const shifted = sheet.layout.map(p => ({ ...p, y: p.y + height }));
    return update({ objects: [...objects, object], selectedId: id, layout: [{ i: id, x: 0, y: 0, w: 12, h: height }, ...shifted] });
  }
  if (action.type === 'object-text' || action.type === 'object-style' || action.type === 'object-image' || action.type === 'object-link') {
    const object = objects.find(o => o.id === action.id);
    if (!object) return draft;
    const withLink = (text: TextObject, url: string): TextObject => {
      const { linkUrl: _removed, ...rest } = text;
      const trimmed = url.trim();
      return trimmed ? { ...rest, linkUrl: trimmed } : rest;
    };
    const next = action.type === 'object-text' && object.kind === 'text' ? { ...object, content: action.content }
      : action.type === 'object-style' && object.kind === 'text' ? { ...object, style: { ...object.style, ...action.style } }
      : action.type === 'object-image' && object.kind === 'image' ? { ...object, ...(action.alt !== undefined ? { alt: action.alt } : {}), ...(action.keepAspectRatio !== undefined ? { keepAspectRatio: action.keepAspectRatio } : {}), ...(action.opacity !== undefined ? { opacity: action.opacity } : {}) }
      : action.type === 'object-link' && object.kind === 'text' ? withLink(object, action.linkUrl) : object;
    return sheetObjectValid(next) ? update({ objects: objects.map(o => o === object ? next : o) }) : draft;
  }
  if (action.type === 'remove' && objects.some(o => o.id === action.id)) {
    const remaining = objects.filter(o => o.id !== action.id);
    return update({ objects: remaining, layout: sheet.layout.filter(p => p.i !== action.id), selectedId: sheet.selectedId === action.id ? remaining[0]?.id ?? sheet.visuals[0]?.id ?? null : sheet.selectedId });
  }
  if (action.type === 'pivot-row-group') {
    const visual = sheet.visuals.find(v => v.id === action.id);
    if (visual?.kind !== 'pivot' || !rowGroupPathValid(action.path) || action.path.length >= visual.rows.length || typeof action.collapsed !== 'boolean') return draft;
    const pivot = visual.formatting?.pivot;
    const groups = (pivot?.collapsedRowGroups ?? []).filter(path => JSON.stringify(path) !== JSON.stringify(action.path));
    if (action.collapsed) groups.push([...action.path]);
    return update({ visuals: sheet.visuals.map(v => v === visual ? { ...v, formatting: { ...v.formatting, pivot: { ...pivot, collapsedRowGroups: groups } } } : v) });
  }
  if (action.type === 'o-replace') {
    const previous = sheet.visuals.find(v => v.id === action.id);
    if (!previous?.o || !validOProvenance(action.visual.o)) return draft;
    const { kind, dimension, rows, columns, measures, filters, dateGrain, donut, o, trendField, targetField, targetAggregation } = action.visual;
    const visual = cleanKpiTrend(cleanPivotRowSort(cleanPivotColumnSort(cleanPivotColumnLabelSorts(cleanPivotRowLabelSorts(structuredClone({ ...previous, kind, trendField, targetField, targetAggregation, dimension, rows, columns, measures, filters, dateGrain, donut, o,
      title: previous.title === oTitle(previous.o.interpretation) ? oTitle(o.interpretation) : previous.title }))))));
    const calculatedFields = structuredClone(draft.calculatedFields);
    for (const c of action.calculatedFields) {
      const existing = calculatedFields.find(f => f.name === c.name);
      if (existing && JSON.stringify(existing) !== JSON.stringify(c)) return draft;
      if (!existing) calculatedFields.push(structuredClone(c));
    }
    const result = { ...update({ visuals: sheet.visuals.map(v => v.id === action.id ? visual : v) }), calculatedFields };
    try { validateDraft(result); } catch { return draft; }
    return result;
  }
  if (action.type === 'o-add' || action.type === 'o-add-many') {
    const bottom = Math.max(0, ...sheet.layout.map(p => p.y + p.h));
    const target = action.type === 'o-add' ? { kind: 'sheet' as const, sheetId: sheet.id } : action.target;
    const items = action.type === 'o-add' ? [{ ...action, placement: { i: '', x: 0, y: bottom, w: 6, h: 8 } }] : action.items;
    if (!items.length) return draft;
    const destination = target.kind === 'new-sheet' ? { id: nextId('sheet', [...draft.sheets.map(s => s.id), ...originalIds(draft, false)]), name: target.name, visuals: [], controls: [], layout: [], selectedId: null } : draft.sheets.find(s => s.id === target.sheetId);
    if (!destination) return draft;
    const ids = [...draft.sheets.flatMap(s => [...s.visuals.map(v => v.id), ...(s.objects ?? []).map(o => o.id)]), ...originalIds(draft, true)];
    const visuals: AuthorVisual[] = [], layout: Placement[] = [], calculatedFields = structuredClone(draft.calculatedFields);
    for (const item of items) {
      const id = nextId('visual', ids); ids.push(id);
      visuals.push(structuredClone({ ...item.visual, id })); layout.push({ ...item.placement, i: id });
      for (const c of item.calculatedFields) {
        const existing = calculatedFields.find(f => f.name === c.name);
        if (existing && JSON.stringify(existing) !== JSON.stringify(c)) return draft;
        if (!existing) calculatedFields.push(structuredClone(c));
      }
    }
    const next = { ...destination, visuals: [...destination.visuals, ...visuals], layout: [...destination.layout, ...layout], selectedId: visuals[0]!.id };
    const result = { ...draft, activeSheetId: destination.id, calculatedFields, sheets: target.kind === 'new-sheet' ? [...draft.sheets, next] : draft.sheets.map(s => s.id === destination.id ? next : s) };
    try { validateDraft(result); } catch { return draft; }
    return result;
  }
  if (action.type === 'control-add') {
    const source = draft.bundle?.original.members.find(m => m.path === sheet.imported?.memberPath)?.resource;
    const raw = source && (source.resourceType === 'analysis' || source.resourceType === 'dashboard') ? source.definition.sheets?.find(s => s.sheetId === sheet.imported?.sheetId)?.parameterControls : undefined;
    const reserved = Array.isArray(raw) ? raw.flatMap(value => { const body = Object.values(value as Record<string, unknown>)[0]; return isObject(body) && typeof body.parameterControlId === 'string' ? [body.parameterControlId] : []; }) : [];
    const c = { ...action.control, ...(action.control.source?.local ? { source: { ...action.control.source, dataSetIdentifier: draft.bundle?.primaryPath ? 'opensight_local_sales' : 'sales_data' } } : {}), id: nextId('control', [...sheet.controls.map(c => c.id), ...reserved]) };
    if (controlError(c, sheetParameters(draft))) return draft;
    try { validateControls([...sheet.controls, c], sheetParameters(draft)); } catch { return draft; }
    return update({ controls: [...sheet.controls, c] });
  }
  if (action.type === 'control-remove') return update({ controls: sheet.controls.filter(c => c.id !== action.id).map(c => ({ ...c, ...(c.cascade ? { cascade: c.cascade.filter(p => p.controlId !== action.id) } : {}) })) });
  if (action.type === 'control-bind') return update({ controls: sheet.controls.map(c => c.id !== action.id || controlError({ ...c, parameterId: action.parameterId }, sheetParameters(draft)) ? c : { ...c, parameterId: action.parameterId }) });
  if (action.type === 'control-move') {
    const controls = [...sheet.controls], i = controls.findIndex(c => c.id === action.id), j = i + action.offset;
    if (i < 0 || j < 0 || j >= controls.length) return draft;
    [controls[i], controls[j]] = [controls[j]!, controls[i]!]; return update({ controls });
  }
  if (action.type === 'assign-with-no-selection') {
    // One atomic edit, with no seeded fields. Stale UI events must not create
    // another visual after selection has changed or leave an empty orphan.
    if (sheet.visuals.some(v => v.id === sheet.selectedId)) return draft;
    const field = dataFields(draft.calculatedFields, draft.dataset).find(f => f.name === action.field);
    if (!field || field.type === 'BOOLEAN' || (field.role === 'measure' ? action.well && action.well !== 'values' : action.well === 'values')) return draft;
    const id = nextId('visual', [...draft.sheets.flatMap(s => s.visuals.map(v => v.id)), ...originalIds(draft, true)]);
    // ROWS/COLUMNS both map to the default bar's single category dimension.
    const visual: AuthorVisual = { ...defaults(), id, kind: 'bar', title: '', donut: false,
      dimension: field.role === 'dimension' && action.well !== 'smallMultiples' ? field.name : null, measures: field.role === 'measure' ? [field.name] : [],
      ...(action.well === 'smallMultiples' ? { smallMultiples: [field.name] } : {}) };
    const bottom = Math.max(0, ...sheet.layout.map(p => p.y + p.h));
    return update({ visuals: [...sheet.visuals, visual], selectedId: id, layout: [...sheet.layout, { i: id, x: 0, y: bottom, w: 6, h: 8 }] });
  }
  if (action.type === 'add') {
    const id = nextId('visual', [...draft.sheets.flatMap(s => s.visuals.map(v => v.id)), ...originalIds(draft, true)]);
    const dimension = noDimensions(action.kind) ? null : ['line', 'area'].includes(action.kind) ? 'order_date' : action.kind === 'pie' ? 'category' : 'region';
    const visual: AuthorVisual = { ...defaults(), id, kind: action.kind, title: '', donut: false, dimension, measures: ['scatter', 'combo', 'bar100'].includes(action.kind) ? ['revenue', 'profit'] : ['revenue'],
      rows: grouped(action.kind) && dimension ? (['box', 'treemap'].includes(action.kind) ? [dimension, 'category'] : [dimension]) : [], columns: ['heatmap', 'pointMap', 'sankey'].includes(action.kind) ? ['category'] : [], labels: action.kind === 'pie' };
    if (draft.dataset) {
      const fields = dataFields(draft.calculatedFields, draft.dataset), dimensions = fields.filter(f => f.role === 'dimension' && f.type !== 'BOOLEAN'), measures = fields.filter(f => f.role === 'measure');
      const primary = (['line', 'area'].includes(action.kind) ? dimensions.find(f => f.type === 'DATETIME') : undefined) ?? dimensions[0];
      visual.dimension = noDimensions(action.kind) ? null : primary?.name ?? null;
      visual.measures = measures.slice(0, ['scatter', 'combo', 'bar100'].includes(action.kind) ? 2 : 1).map(f => f.name);
      visual.rows = grouped(action.kind) && visual.dimension ? [visual.dimension] : [];
      if (['box', 'treemap'].includes(action.kind) && dimensions[1]) visual.rows.push(dimensions[1].name);
      visual.columns = splitDimensions(action.kind) && action.kind !== 'radar' && dimensions[1] ? [dimensions[1].name] : [];
    }
    if (action.empty) { visual.dimension = null; visual.rows = []; visual.columns = []; visual.measures = []; }
    const bottom = Math.max(0, ...sheet.layout.map(p => p.y + p.h));
    return update({ visuals: [...sheet.visuals, visual], selectedId: id, layout: [...sheet.layout, { i: id, x: 0, y: bottom, w: 6, h: 8 }] });
  }
  if (action.type === 'remap') return update({ visuals: sheet.visuals.map(v => v.id === action.id ? remapVisual(v) : v) });
  if (action.type === 'select') return [...sheet.visuals, ...objects].some(v => v.id === action.id) ? update({ selectedId: action.id }) : draft;
  if (action.type === 'remove' || action.type === 'move') {
    const index = sheet.visuals.findIndex(v => v.id === action.id);
    if (index < 0) return draft;
    const visuals = [...sheet.visuals];
    if (action.type === 'move') {
      const target = index + action.offset;
      if (target < 0 || target >= visuals.length) return draft;
      [visuals[index], visuals[target]] = [visuals[target]!, visuals[index]!];
      const a = sheet.layout.find(p => p.i === action.id)!, b = sheet.layout.find(p => p.i === visuals[index]!.id)!;
      return update({ visuals, layout: sheet.layout.map(p => p === a ? { ...b, i: a.i } : p === b ? { ...a, i: b.i } : p) });
    }
    visuals.splice(index, 1);
    const remaining = visuals.map(v => v.filterActions ? { ...v, filterActions: v.filterActions.map(a => ({ ...a, targets: a.targets === 'all' ? 'all' as const : a.targets.filter(id => id !== action.id), mappings: Object.fromEntries(Object.entries(a.mappings).filter(([id]) => id !== action.id)) })) } : v);
    return update({ visuals: remaining, layout: sheet.layout.filter(p => p.i !== action.id), selectedId: sheet.selectedId === action.id ? (visuals[Math.min(index, visuals.length - 1)]?.id ?? objects[0]?.id ?? null) : sheet.selectedId });
  }
  const visuals = sheet.visuals.map(item => {
    if (item.id !== sheet.selectedId) return item;
    let visual = item;
    if (visual.hierarchy && (action.type === 'kind' && noDimensions(action.kind) || (action.type === 'assign' || action.type === 'unassign') && action.well !== 'values' && action.well !== 'smallMultiples' && dataFields(draft.calculatedFields, draft.dataset).some(f => f.name === action.field && f.role === 'dimension'))) {
      const { hierarchy: _hierarchy, ...rest } = visual; visual = rest;
    }
    switch (action.type) {
      case 'kind': return { ...visual, ...(visual.imported ? { imported: { ...visual.imported, replaced: visual.imported.replaced || action.kind !== visual.kind || visual.imported.issues.some(i => i.startsWith('Unsupported visual type:')) } } : {}), kind: action.kind, donut: action.kind === 'pie' && visual.donut,
        dimension: noDimensions(action.kind) ? null : visual.dimension,
        rows: grouped(action.kind) ? (grouped(visual.kind) ? visual.rows : visual.dimension ? [visual.dimension] : []).slice(0, ['radar', 'sankey'].includes(action.kind) ? 1 : undefined) : [],
        columns: splitDimensions(action.kind) ? visual.columns.slice(0, ['radar', 'sankey'].includes(action.kind) ? 1 : undefined) : [],
        measures: singleMeasure(action.kind) ? visual.measures.slice(0, 1) : action.kind === 'scatter' ? visual.measures.slice(0, 3) : action.kind === 'insight' ? visual.measures.slice(0, 2) : visual.measures };
      case 'hierarchy': {
        if (!action.hierarchy) { const { hierarchy: _old, ...rest } = visual; return rest; }
        if (noDimensions(visual.kind) || hierarchyError(action.hierarchy, draft.calculatedFields, false, draft.dataset)) return visual;
        const root = action.hierarchy.levels[0]!.columnName;
        return { ...visual, hierarchy: action.hierarchy, dimension: root, ...(grouped(visual.kind) ? { rows: [root, ...visual.rows.slice(1).filter(f => f !== root)], columns: visual.columns.filter(f => f !== root) } : {}) };
      }
      case 'navigation-actions':
      case 'url-actions':
      case 'filter-actions': {
        const updated = action.type === 'filter-actions' ? { ...visual, filterActions: action.actions }
          : action.type === 'url-actions' ? { ...visual, urlActions: action.actions } : { ...visual, navigationActions: action.actions };
        return visualActionsValid(updated) ? updated : visual;
      }
      case 'measure-move': {
        const measures = [...visual.measures], target = action.index + action.offset;
        if (action.index < 0 || target < 0 || action.index >= measures.length || target >= measures.length) return visual;
        [measures[action.index], measures[target]] = [measures[target]!, measures[action.index]!];
        return { ...visual, measures };
      }
      case 'palette': {
        if (action.palette !== undefined && !paletteValid(action.palette)) return visual;
        const { palette: _old, ...rest } = visual;
        return action.palette ? { ...rest, palette: [...action.palette] } : rest;
      }
      case 'formatting': return formattingValid(action.formatting) ? { ...visual, formatting: structuredClone(action.formatting) } : visual;
      case 'gauge': return gaugeValid({ min: action.min, max: action.max }) ? { ...visual, gauge: { min: action.min, max: action.max } } : visual;
      case 'insight': return visual.kind === 'insight' ? { ...visual, insightConfiguration: structuredClone(action.configuration) } : visual;
      case 'bins': return binsValid(action.bins) ? { ...visual, bins: action.bins } : visual;
      case 'title': return { ...visual, title: action.title };
      case 'subtitle': return typeof action.subtitle === 'string' && typeof action.visible === 'boolean' ? { ...visual, subtitle: action.subtitle, subtitleVisible: action.visible } : visual;
      case 'legend-position': return legendPositionValid(action.position) ? { ...visual, formatting: { ...visual.formatting, legendPosition: action.position } } : visual;
      case 'legend-title': {
        if (action.title !== undefined && !legendTitleValid(action.title)) return visual;
        const next = { ...visual, formatting: action.title === undefined ? stripFormattingKey(visual.formatting, 'legendTitle') : { ...visual.formatting, legendTitle: structuredClone(action.title) } };
        if (next.formatting === undefined) delete next.formatting;
        return next;
      }
      case 'group-title': {
        if (action.title !== undefined && !groupTitleValid(action.title)) return visual;
        const next = { ...visual, formatting: action.title === undefined ? stripFormattingKey(visual.formatting, 'groupTitle') : { ...visual.formatting, groupTitle: structuredClone(action.title) } };
        if (next.formatting === undefined) delete next.formatting;
        return next;
      }
      case 'group-sort': {
        if (action.sort !== undefined && (!groupSortValid(action.sort) ||
          ![visual.dimension, ...visual.rows, ...visual.columns, ...visual.measures].includes(action.sort.fieldId))) return visual;
        const next = { ...visual };
        delete next.aggregationSort;
        if (action.sort === undefined) delete next.groupSort;
        else next.groupSort = structuredClone(action.sort);
        return next;
      }
      case 'aggregation-sort': {
        if (action.sort !== undefined && (!aggregationSortValid(action.sort) || !['bar', 'bar100', 'pie'].includes(visual.kind) ||
          action.sort.fieldId !== visual.dimension || !visual.measures.includes(action.sort.measureFieldId))) return visual;
        const next = { ...visual };
        if (action.sort === undefined) delete next.aggregationSort;
        else {
          next.aggregationSort = structuredClone(action.sort);
          delete next.groupSort;
        }
        return next;
      }
      case 'pivot-column-sort': {
        if (action.sort !== undefined && (!pivotColumnSortValid(action.sort) || visual.kind !== 'pivot' ||
          !visual.columns.length || !visual.measures.includes(action.sort.measureFieldId))) return visual;
        const next = { ...visual };
        if (action.sort === undefined) delete next.pivotColumnSort;
        else next.pivotColumnSort = structuredClone(action.sort);
        return next;
      }
      case 'kpi-trend-sort': {
        if (action.sort !== undefined && (!kpiTrendSortValid(action.sort) || visual.kind !== 'kpi' || !visual.trendField || action.sort.fieldId !== visual.trendField || action.sort.measureFieldId !== undefined && !visual.measures.includes(action.sort.measureFieldId))) return visual;
        const next = { ...visual };
        if (action.sort === undefined) delete next.kpiTrendSort;
        else next.kpiTrendSort = structuredClone(action.sort);
        return next;
      }
      case 'pivot-row-sort': {
        if (action.sort !== undefined && (!pivotRowSortValid(action.sort) || visual.kind !== 'pivot' ||
          !visual.rows.length || !visual.measures.includes(action.sort.measureFieldId))) return visual;
        const next = { ...visual };
        if (action.sort === undefined) delete next.pivotRowSort;
        else next.pivotRowSort = structuredClone(action.sort);
        return next;
      }
      case 'pivot-row-label-sorts': {
        if (action.sorts !== undefined && (!pivotRowLabelSortsValid(action.sorts) || visual.kind !== 'pivot' ||
          action.sorts.some(sort => !visual.rows.includes(sort.fieldId)))) return visual;
        const next = { ...visual };
        if (action.sorts === undefined) delete next.pivotRowLabelSorts;
        else next.pivotRowLabelSorts = structuredClone(action.sorts);
        return next;
      }
      case 'pivot-column-label-sorts': {
        if (action.sorts !== undefined && (!pivotColumnLabelSortsValid(action.sorts) || visual.kind !== 'pivot' ||
          action.sorts.some(sort => !visual.columns.includes(sort.fieldId)))) return visual;
        const next = { ...visual };
        if (action.sorts === undefined) delete next.pivotColumnLabelSorts;
        else next.pivotColumnLabelSorts = structuredClone(action.sorts);
        return next;
      }
      case 'pivot-field-sorts': {
        if (action.sorts !== undefined && (!pivotFieldSortsValid(action.sorts) || visual.kind !== 'pivot' ||
          action.sorts.some(sort => ![...visual.rows, ...visual.columns].includes(sort.fieldId)))) return visual;
        const next = { ...visual };
        if (action.sorts === undefined) delete next.pivotFieldSorts;
        else next.pivotFieldSorts = structuredClone(action.sorts);
        return next;
      }
      case 'slice-limit': {
        if (action.limit !== undefined && !sliceLimitValid(action.limit)) return visual;
        const next = { ...visual };
        if (action.limit === undefined) delete next.sliceLimit;
        else next.sliceLimit = structuredClone(action.limit);
        return next;
      }
      case 'facet-limit': {
        if (action.limit !== undefined && !facetLimitValid(action.limit)) return visual;
        const next = { ...visual };
        if (action.limit === undefined) delete next.facetLimit;
        else next.facetLimit = structuredClone(action.limit);
        return next;
      }
      case 'facet-sort': {
        if (action.sort !== undefined && (!facetSortValid(action.sort) || !FACETED_KINDS.includes(visual.kind) || action.sort.fieldId !== visual.smallMultiples?.[0])) return visual;
        const next = { ...visual };
        if (action.sort === undefined) delete next.facetSort;
        else next.facetSort = structuredClone(action.sort);
        return next;
      }
      case 'breakdown-limit': {
        if (action.limit !== undefined && !breakdownLimitValid(action.limit)) return visual;
        const next = { ...visual };
        if (action.limit === undefined) delete next.breakdownLimit;
        else next.breakdownLimit = structuredClone(action.limit);
        return next;
      }
      case 'legend-value-style': {
        if (action.style !== undefined && !legendTextStyleValid(action.style)) return visual;
        const next = { ...visual, formatting: action.style === undefined ? stripFormattingKey(visual.formatting, 'legendValueStyle') : { ...visual.formatting, legendValueStyle: structuredClone(action.style) } };
        if (next.formatting === undefined) delete next.formatting;
        return next;
      }
      case 'data-labels': {
        if (action.labels !== undefined && !dataLabelsValid(action.labels)) return visual;
        const next = { ...visual, formatting: action.labels === undefined ? stripFormattingKey(visual.formatting, 'dataLabels') : { ...visual.formatting, dataLabels: structuredClone(action.labels) } };
        if (next.formatting === undefined) delete next.formatting;
        return next;
      }
      case 'card-style': {
        if (action.style !== undefined && !cardStyleValid(action.style)) return visual;
        const next = { ...visual, formatting: action.style === undefined ? stripFormattingKey(visual.formatting, 'cardStyle') : { ...visual.formatting, cardStyle: structuredClone(action.style) } };
        if (next.formatting === undefined) delete next.formatting;
        return next;
      }
      case 'card-layout': {
        if (action.layout !== undefined && !cardLayoutValid(action.layout)) return visual;
        const next = { ...visual, formatting: action.layout === undefined ? stripFormattingKey(visual.formatting, 'cardLayout') : { ...visual.formatting, cardLayout: structuredClone(action.layout) } };
        if (next.formatting === undefined) delete next.formatting;
        return next;
      }
      case 'alt-text': {
        const cleaned = cleanAltText(action.altText);
        if (cleaned !== undefined && !altTextValid(cleaned)) return visual;
        const next = { ...visual, formatting: cleaned === undefined ? stripFormattingKey(visual.formatting, 'altText') : { ...visual.formatting, altText: cleaned } };
        if (next.formatting === undefined) delete next.formatting;
        return next;
      }
      case 'donut': return { ...visual, donut: visual.kind === 'pie' && action.donut };
      case 'display': return { ...visual, [action.property]: action.value };
      case 'tooltip': {
        if (!tooltipPatchValid(action.patch)) return visual;
        const patch = { ...action.patch };
        if (patch.tooltipHiddenFields !== undefined) {
          // Hidden ids must reference fields actually in the visual; drop stale ones.
          const fields = new Set([...visualDimensions(visual), ...visual.measures]);
          patch.tooltipHiddenFields = patch.tooltipHiddenFields.filter(f => fields.has(f));
        }
        if (patch.tooltipExtraFields !== undefined) {
          // Extra fields must NOT duplicate the visual's own fields; drop stale ones and dupes.
          const fields = new Set([...visualDimensions(visual), ...visual.measures]);
          const seen = new Set<string>();
          patch.tooltipExtraFields = patch.tooltipExtraFields.filter(e => {
            if (fields.has(e.field) || seen.has(e.field)) return false;
            seen.add(e.field);
            return true;
          });
        }
        return { ...visual, ...patch };
      }
      case 'multiples-options': return multiplesOptionsValid(action.options) ? { ...visual, multiplesOptions: structuredClone(action.options) } : visual;
      case 'reference-line-add': {
        const lines = visual.referenceLines ?? [];
        let n = 1; while (lines.some(l => l.id === `refline-${n}`)) n++;
        const line: ReferenceLine = { id: `refline-${n}`, value: 0, label: '', color: '#c0392b' };
        return { ...visual, referenceLines: [...lines, line] };
      }
      case 'reference-line-update': {
        const lines = visual.referenceLines ?? [];
        const line = lines.find(l => l.id === action.id);
        if (!line) return visual;
        const updated = { ...line, ...action.patch };
        if (!referenceLineValid(updated)) return visual;
        return { ...visual, referenceLines: lines.map(l => l === line ? updated : l) };
      }
      case 'reference-line-remove': {
        const lines = (visual.referenceLines ?? []).filter(l => l.id !== action.id);
        return lines.length === (visual.referenceLines ?? []).length ? visual
          : lines.length ? { ...visual, referenceLines: lines } : (({ referenceLines: _old, ...rest }) => rest)(visual);
      }
      case 'forecast': {
        if (action.forecast !== undefined && !forecastConfigValid(action.forecast)) return visual;
        const next = { ...visual };
        if (action.forecast === undefined) delete next.forecast;
        else next.forecast = structuredClone(action.forecast);
        return next;
      }
      case 'filter-parameter': {
        const p = sheetParameters(draft).find(p => p.name === action.parameterName), field = dataFields(draft.calculatedFields, draft.dataset).find(f => f.name === action.columnName);
        const type = field?.type === 'STRING' ? 'string' : field?.type === 'DATETIME' ? 'datetime' : 'number';
        if (!p || !field || p.type !== type || action.operator && action.operator !== 'EQUALS' && (p.multiple || p.type === 'string')) return visual;
        return { ...visual, filters: [...visual.filters.filter(f => f.columnName !== action.columnName), { columnName: action.columnName, values: [], parameterName: p.name, operator: action.operator ?? 'EQUALS' }] };
      }
      case 'filter': {
        if (!dataFields(draft.calculatedFields, draft.dataset).some(f => f.name === action.columnName && (f.type === 'STRING' || action.values === null))) return visual;
        const filters = visual.filters.filter(f => f.columnName !== action.columnName);
        return { ...visual, filters: action.values === null ? filters : [...filters, { columnName: action.columnName, values: [...new Set(action.values)] }] };
      }
      case 'unassign': {
        if ((action.well === 'target' || !action.well) && action.field === visual.targetField) {
          const next = { ...visual }; delete next.targetField; delete next.targetAggregation;
          if (!action.well) next.measures = next.measures.filter(f => f !== action.field);
          return next;
        }
        if ((action.well === 'trend' || !action.well) && action.field === visual.trendField) {
          const next = { ...visual }; delete next.trendField; delete next.kpiTrendSort; return next;
        }

        if (action.well === 'smallMultiples') {
          const next = { ...visual, smallMultiples: visual.smallMultiples?.filter(f => f !== action.field) };
          if (!next.smallMultiples?.length) delete next.facetLimit;
          return next;
        }
        if (action.well === 'breakdown') {
          const next = { ...visual, breakdowns: visual.breakdowns?.filter(f => f !== action.field) };
          if (!next.breakdowns?.length) delete next.breakdownLimit;
          return next;
        }
        const rows = (!action.well || action.well === 'rows') ? visual.rows.filter(f => f !== action.field) : visual.rows;
        const hadBreakdowns = (visual.breakdowns?.length ?? 0) > 0;
        const breakdowns = !action.well && visual.breakdowns ? visual.breakdowns.filter(f => f !== action.field) : visual.breakdowns;
        const unassigned: Partial<typeof visual> = { rows, columns: !action.well || action.well === 'columns' ? visual.columns.filter(f => f !== action.field) : visual.columns,
          ...(!action.well && visual.smallMultiples ? { smallMultiples: visual.smallMultiples.filter(f => f !== action.field) } : {}),
          ...(!action.well && visual.breakdowns ? { breakdowns } : {}),
          dimension: grouped(visual.kind) ? rows[0] ?? null : visual.dimension === action.field ? null : visual.dimension,
          measures: !action.well || action.well === 'values' ? visual.measures.filter(f => f !== action.field) : visual.measures };
        // A breakdown limit is meaningless without a Breakdowns field; drop it when the last one is unassigned.
        const next = { ...visual, ...unassigned };
        if (hadBreakdowns && !breakdowns?.length) delete next.breakdownLimit;
        if (visual.smallMultiples?.length && !next.smallMultiples?.length) delete next.facetLimit;
        return next;
      }
      case 'assign': {
        const field = dataFields(draft.calculatedFields, draft.dataset).find(f => f.name === action.field);
        if (!field || field.type === 'BOOLEAN') return visual;
        if (action.well === 'target') {
          if (visual.kind !== 'kpi' || field.role !== 'measure' || visual.trendField && field.metric && field.metric.defaultAggregation !== 'SUM') return visual;
          const next = { ...visual, targetField: field.name };
          if (field.name !== visual.targetField) delete next.targetAggregation;
          return next;
        }
        if (action.well === 'trend' && visual.targetField && (visual.targetAggregation ?? dataFields(draft.calculatedFields, draft.dataset).find(f => f.name === visual.targetField)?.metric?.defaultAggregation ?? 'SUM') !== 'SUM') return visual;
        if (action.well === 'trend' && visual.measures[0] !== undefined && (dataFields(draft.calculatedFields, draft.dataset).find(f => f.name === visual.measures[0])?.metric?.defaultAggregation ?? 'SUM') !== 'SUM') return visual;
        if (field.role === 'measure' && visual.kind === 'kpi' && visual.trendField && field.metric && field.metric.defaultAggregation !== 'SUM') return visual;
        if (action.well === 'trend') return visual.kind === 'kpi' && field.role === 'dimension' && ['STRING', 'DATETIME'].includes(field.type) ? { ...visual, trendField: field.name } : visual;
        if (action.well === 'smallMultiples') return field.role === 'dimension' && hasSmallMultiplesWell(visual.kind) ? { ...visual, smallMultiples: [field.name] } : visual;
        if (action.well === 'breakdown') return field.role === 'dimension' && hasBreakdownWell(visual.kind) ? { ...visual, breakdowns: [field.name] } : visual;
        if (field.role === 'measure') return action.well && action.well !== 'values' || (visual.kind === 'scatter' && visual.measures.length >= 3 || visual.kind === 'insight' && visual.measures.length >= 2) ? visual : { ...visual, measures: singleMeasure(visual.kind) ? [field.name] : [...new Set([...visual.measures, field.name])] };
        if (noDimensions(visual.kind) || action.well === 'values') return visual;
        if (grouped(visual.kind)) {
          const well = splitDimensions(visual.kind) && action.well === 'columns' ? 'columns' : 'rows';
          const other = well === 'rows' ? 'columns' : 'rows';
          const next = { ...visual, [well]: action.well && !['heatmap', 'pointMap', 'radar', 'sankey'].includes(visual.kind) ? [...new Set([...visual[well], field.name])] : [field.name], [other]: visual[other].filter(f => f !== field.name) };
          return { ...next, dimension: next.rows[0] ?? null };
        }
        return { ...visual, dimension: field.name };
      }
    }
    return visual;
  }).map((visual, index) => {
    const previous = sheet.visuals[index]!;
    let next = cleanKpiTrend(cleanAggregationSort(cleanPivotRowSort(cleanPivotColumnSort(cleanPivotFieldSorts(cleanPivotColumnLabelSorts(cleanPivotRowLabelSorts(visual)))))));
    if (next.facetSort && next.facetSort.fieldId !== next.smallMultiples?.[0]) {
      const { facetSort: _dropped, ...rest } = next;
      next = rest;
    }
    // A sort whose field left the visual's wells is stale: drop it rather than
    // keep an unbound reference (same leniency as tooltip hidden fields).
    if (next.groupSort && ![next.dimension, ...next.rows, ...next.columns, ...next.measures].includes(next.groupSort.fieldId)) {
      const { groupSort: _dropped, ...rest } = next;
      next = rest;
    }
    if (!next.formatting?.pivot?.collapsedRowGroups || next.kind === previous.kind && JSON.stringify(next.rows) === JSON.stringify(previous.rows)) return next;
    const { collapsedRowGroups: _old, ...pivot } = next.formatting.pivot;
    return { ...next, formatting: { ...next.formatting, pivot } };
  });
  return update({ visuals });
}

/** Explicit remapping authorizes only matching sales columns; it never guesses by ARN. */
export function remapVisual(visual: AuthorVisual): AuthorVisual {
  if (!visual.imported) return visual;
  const missing = new Set<string>();
  const match = (names: string[], role: string): string[] => names.flatMap(name => {
    const field = SALES_FIELDS.find(f => f.role === role && f.name.toLowerCase() === name.toLowerCase());
    if (!field) { missing.add(name); return []; }
    return [field.name];
  }).filter((name, index, all) => all.indexOf(name) === index);
  const rows = match(visual.rows, 'dimension'), columns = match(visual.columns, 'dimension').filter(n => !rows.includes(n));
  const dimension = grouped(visual.kind) ? rows[0] ?? null : match(visual.dimension ? [visual.dimension] : [], 'dimension')[0] ?? null;
  const measures = match(visual.measures, 'measure');
  const tooltipExtraFields = visual.tooltipExtraFields.flatMap(extra => match([extra.field], 'measure').map(field => ({ ...extra, field })));
  const tooltipHiddenFields = [...new Set(visual.tooltipHiddenFields.flatMap(name => {
    const field = SALES_FIELDS.find(f => f.name.toLowerCase() === name.toLowerCase());
    return field ? [field.name] : [];
  }))];
  const filters = visual.filters.flatMap(f => {
    const field = SALES_FIELDS.find(c => (f.parameterName || c.type === 'STRING') && c.name.toLowerCase() === f.columnName.toLowerCase());
    if (!field) { missing.add(f.columnName); return []; }
    return [{ ...f, columnName: field.name }];
  });
  const targetField = visual.targetField ? match([visual.targetField], 'measure')[0] : undefined;
  const trendField = visual.trendField ? match([visual.trendField], 'dimension')[0] : undefined;
  const targetAggregation = targetField === visual.targetField ? visual.targetAggregation : undefined;
  const kpiTrendSort = visual.kpiTrendSort && trendField ? { ...visual.kpiTrendSort, fieldId: trendField } : undefined;
  return cleanKpiTrend(cleanAggregationSort(cleanPivotRowSort(cleanPivotColumnSort(cleanPivotFieldSorts(cleanPivotColumnLabelSorts(cleanPivotRowLabelSorts({ ...visual, trendField, targetField, targetAggregation, kpiTrendSort, rows, columns, dimension, measures, tooltipExtraFields, tooltipHiddenFields, filters, imported: { ...visual.imported, local: true, remapped: true, unmappedFields: [...missing] } })))))));
}
export function authorVisualProblem(visual: AuthorVisual): string | undefined {
  if (visual.imported) {
    if (!visual.imported.local) return `Unresolved dataset: ${visual.imported.dataSets.map(d => d.arn ?? d.identifier).join(', ') || 'no dataset binding'}`;
    // Retained, read-only properties are preserved verbatim for export and
    // named in the import report, but they are not executed — so they do not
    // block a supported visual once it is bound locally (#191, Option 2).
    // Filter-group and calculated-field issues block even when they arrive
    // as retained differences, as do unsupported visual types, compile
    // errors and every other non-retained issue (fail closed).
    const blocking = (i: string): boolean => i.startsWith('Filter group ') || i.startsWith('Calculated field ') || !i.endsWith('(retained, read-only)');
    const issues = visual.imported.replaced ? visual.imported.issues.filter(i => i.startsWith('Filter group ') || i.startsWith('Calculated field ')) : visual.imported.issues.filter(blocking);
    if (issues.length) return `Unsupported features: ${issues.join('; ')}`;
  }
  if (visual.smallMultiples?.length) {
    // The faceted kinds render a faceted preview (QuickSight small-multiples
    // parity); every other kind still fails closed until its faceted renderer
    // exists.
    if (!FACETED_KINDS.includes(visual.kind) || visual.smallMultiples.length !== 1) return 'SMALL_MULTIPLES_UNSUPPORTED: Small multiples are saved in this draft. Faceted preview is not supported yet; remove the Small multiples field to preview this visual.';
  }
  if (visual.breakdowns?.length) {
    // Waterfall renders the interleaved breakdown layout; every other kind
    // still fails closed until its breakdown renderer exists.
    if (!hasBreakdownWell(visual.kind) || visual.breakdowns.length !== 1) return 'BREAKDOWNS_UNSUPPORTED: Breakdowns are saved in this draft. Breakdown preview is supported on waterfall visuals only; remove the Breakdown field to preview this visual.';
  }
}

type ReportObj = Record<string, unknown>;
const reportObj = (v: unknown): ReportObj => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as ReportObj : {};
const reportList = (v: unknown): unknown[] => Array.isArray(v) ? v : [];

/** Coverage counts explicit import units, not JSON leaves or rendered data.
 * An unsupported parent blocks its children; opaque properties are never clean.
 * Diagnostic strings remain local; portable findings use fixed vocabulary only.
 * Lives here (not migration-report.ts) so validateDraft can rebuild a legacy
 * report at load without an import cycle (#402). */
export function completeImportResult(result: ImportResult, resource: BundleResource, draft: AuthorDraft): void {
  const findings = result.findings;
  const asset = (construct: string, outcome: MigrationOutcome, item = 0, code?: 'REMAP_REQUIRED') =>
    findings.push(migrationFinding(construct, 'asset', outcome, { item }, code));
  if (resource.resourceType !== 'analysis' && resource.resourceType !== 'dashboard') {
    asset('connection', 'failed-closed', 0, 'REMAP_REQUIRED');
    for (const key of Object.keys(resource)) if (!['resourceType', 'dataSetId', 'dataSourceId', 'name'].includes(key)) asset(key, 'failed-closed');
  } else {
    const definition = resource.definition;
    for (const key of Object.keys(resource)) if (!['resourceType', 'analysisId', 'dashboardId', 'name', 'definition'].includes(key)) asset(key, 'failed-closed');
    for (const [key, value] of Object.entries(definition)) {
      if (key === 'sheets') continue;
      const values = Array.isArray(value) ? value : [value];
      values.forEach((_, i) => {
        // Only a mapped parameter/calculation is counted clean. Unknown
        // definition options and foreign bindings remain explicitly blocked.
        const clean = key === 'parameterDeclarations' && draft.parameters.some(p => p.memberPath === result.path && p.name === reportObj(Object.values(reportObj(values[i]))[0]).name)
          || key === 'calculatedFields' && draft.calculatedFields.some(f => f.name === reportObj(values[i]).name && f.expression === reportObj(values[i]).expression);
        asset(key, clean ? 'clean' : 'failed-closed', i, key === 'dataSetIdentifierDeclarations' ? 'REMAP_REQUIRED' : undefined);
      });
    }
    for (const [si, sheet] of (definition.sheets ?? []).entries()) {
      const importedSheet = draft.sheets.find(s => s.imported?.memberPath === result.path && s.imported.sheetId === sheet.sheetId);
      for (const key of Object.keys(sheet)) if (!['sheetId', 'name', 'visuals'].includes(key)) {
        const items = Array.isArray(sheet[key]) ? sheet[key] as unknown[] : [sheet[key]];
        items.forEach((_, item) => findings.push(migrationFinding(key, 'asset', key === 'layouts' ? 'converted-differently' : 'failed-closed', { sheet: si, item })));
      }
      for (const [vi, raw] of (sheet.visuals ?? []).entries()) {
        const [variant, body] = Object.entries(raw)[0]!;
        const visual = importedSheet?.visuals.find(v => v.imported?.visualId === body?.visualId);
        const outcome = importVisualOutcome(raw, visual);
        const position = { sheet: si, visual: vi, item: 0 };
        findings.push(migrationFinding(variant, 'visual', outcome, position));
        // Include configuration constructs, including unknown schema keys. A
        // newly unsupported option must create a new kind even if that visual
        // already had another failure. Values and user-defined field IDs stay out.
        for (const key of Object.keys(reportObj(body))) if (!['visualId', 'chartConfiguration', 'insightConfiguration'].includes(key))
          findings.push(migrationFinding(key, 'visual', outcome, position));
        for (const key of Object.keys(reportObj(body?.chartConfiguration))) if (key !== 'fieldWells')
          findings.push(migrationFinding(key, 'visual', outcome, position));
        // Computation wrappers have their own fingerprints: one unsupported
        // anomaly in many dashboards is a single kind, never generic failure.
        reportList(reportObj(body?.insightConfiguration).computations).forEach((computation, item) => {
          for (const key of Object.keys(reportObj(computation))) findings.push(migrationFinding(key, 'visual', outcome, { ...position, item }));
        });
        for (const key of Object.keys(reportObj(body?.insightConfiguration))) if (key !== 'computations')
          findings.push(migrationFinding(key, 'visual', outcome, position));
        let field = 0;
        const walkFields = (value: unknown, well = false): void => {
          if (Array.isArray(value)) {
            if (well) for (const wrapper of value) for (const key of Object.keys(reportObj(wrapper)))
              findings.push(migrationFinding(key, 'field-well', outcome, { ...position, item: field++ }));
            else value.forEach(child => walkFields(child));
            return;
          }
          for (const [key, child] of Object.entries(reportObj(value))) {
            if (/Field$/.test(key) || Object.hasOwn(reportObj(child), 'fieldId')) {
              findings.push(migrationFinding(key, 'field-well', outcome, { ...position, item: field++ }));
            } else {
              if (well) findings.push(migrationFinding(key, 'field-well', outcome, { ...position, item: field++ }));
              walkFields(child, well);
            }
          }
        };
        walkFields(reportObj(body?.chartConfiguration).fieldWells, true);
        walkFields(reportObj(body?.insightConfiguration).computations);
      }
    }
  }
  result.coverage = migrationCoverage(findings);
}

function importVisualOutcome(raw: BundleVisual, visual: AuthorVisual | undefined): MigrationOutcome {
  if (!visual?.imported) return 'failed-closed';
  try { normalizeVisual('bundle', raw); } catch { return 'failed-closed'; }
  // A source remap is reported separately. It must not make a supported visual
  // look unsupported, nor make any unsupported construct execute.
  if (authorVisualProblem({ ...visual, imported: { ...visual.imported, local: true } })) return 'failed-closed';
  // Retained unsupported JSON is a failure, even when the supported remainder
  // can run. Deliberate differences (such as grid projection) are counted at
  // their own construct, never inferred from an unsupported diagnostic.
  return visual.imported.issues.length ? 'failed-closed' : 'clean';
}

function columnField(name: string): BundleColumnField {
  return { fieldId: name, column: { dataSetIdentifier: 'sales_data', columnName: name } };
}
function dimensionField(name: string, granularity: DateGrain = 'MONTH', calculations: readonly CalculatedField[] = [], dataset?: AuthorDataset): BundleDimensionField {
  return dataFields(calculations, dataset).find(f => f.name === name)?.type === 'DATETIME' ? { dateDimensionField: { ...columnField(name), dateGranularity: granularity } }
    : !dataset && name === 'order_id' ? { numericalDimensionField: columnField(name) } : { categoricalDimensionField: columnField(name) };
}
/** QuickSight ForecastConfiguration shape for one forecast config (issue #235).
 *  Only enabled configs serialize: a disabled forecast is draft-local state. */
function serializeForecast(forecast: ForecastConfig): Record<string, unknown> {
  return {
    periodsForward: forecast.periodsForward, periodsBackward: forecast.periodsBackward,
    predictionInterval: forecast.predictionInterval,
    seasonality: forecast.seasonality === 'auto' ? 'AUTOMATIC' : forecast.seasonality === 'none' ? 'NONE' : 'CUSTOM',
    ...(typeof forecast.seasonality === 'number' ? { customSeasonalityValue: forecast.seasonality } : {}),
    ...(forecast.lowerBoundary !== undefined ? { lowerBoundary: forecast.lowerBoundary } : {}),
    ...(forecast.upperBoundary !== undefined ? { upperBoundary: forecast.upperBoundary } : {}),
  };
}

/** Queries retain column aliases; only the Insight well identity is preserved. */
export function insightMeasureId(visual: AuthorVisual, name: string): string {
  return visual.kind === 'insight' && visual.insightMeasureIds && Object.hasOwn(visual.insightMeasureIds, name) ? visual.insightMeasureIds[name]! : name;
}

/** Typed camelCase projection, including the parser's opaque extensions. */
export function serializeVisual(visual: AuthorVisual, includeInteractions = true, calculations: readonly CalculatedField[] = [], dataset?: AuthorDataset): BundleVisual {
  if (visual.smallMultiples?.length && !hasSmallMultiplesWell(visual.kind)) throw new Error('SMALL_MULTIPLES_UNSUPPORTED: Remove Small multiples fields before exporting this visual type.');
  if (visual.breakdowns?.length && !hasBreakdownWell(visual.kind)) throw new Error('BREAKDOWNS_UNSUPPORTED: Remove Breakdown fields before exporting this visual type.');
  const multiples = visual.smallMultiples?.length ? { smallMultiples: visual.smallMultiples.map(name => dimensionField(name, visual.dateGrain, calculations, dataset)) } : {};
  const breakdownWells = visual.kind === 'waterfall' && visual.breakdowns?.length ? { breakdowns: visual.breakdowns.map(name => dimensionField(name, visual.dateGrain, calculations, dataset)) } : {};
  const category = visualDimensions(visual).map(name => dimensionField(name, visual.dateGrain, calculations, dataset));
  // Movers insights bind a second (time) dimension inside their configuration;
  // the author model keeps one dimension, so the time field joins the wells
  // from the configuration itself (rebindInsight keeps it matched by column).
  if (visual.kind === 'insight' && visual.insightConfiguration) {
    try {
      const timeName = topBottomMoversTimeColumn(visual.insightConfiguration);
      if (timeName && !visualDimensions(visual).includes(timeName)) category.push(dimensionField(timeName, visual.dateGrain, calculations, dataset));
    } catch { /* invalid configurations fail closed in the compiler */ }
  }
  const measureField = (name: string, fieldId = name, aggregation?: AuthorVisual['targetAggregation']): BundleMeasureField => ({ numericalMeasureField: { ...columnField(name), fieldId, aggregationFunction: { simpleNumericalAggregation: aggregation ?? (dataset?.metrics ? resolveMetricPublication(name, dataset.metrics)?.defaultAggregation : undefined) ?? 'SUM' } } });
  const values = visual.measures.map(name => measureField(name, insightMeasureId(visual, name)));
  const visibility = (show: boolean) => ({ visibility: show ? 'VISIBLE' : 'HIDDEN' });
  visual = { ...visual, formatting: metricFormatting(visual.formatting, dataset?.metrics?.filter(m => visual.measures.some(name => parseMetricReference(name)?.id === m.id))) };
  const body = { ...(visual.o ? { opensightO: visual.o } : {}), ...(visual.subtitle !== undefined ? { subtitle: { ...visibility(visual.subtitleVisible !== false), formatText: { plainText: visual.subtitle } } } : {}), ...(visual.formatting ? { opensightFormatting: visual.formatting } : {}), ...(visual.palette ? { opensightPalette: visual.palette } : {}), ...(visual.referenceLines?.length ? { opensightReferenceLines: visual.referenceLines.map(l => ({ value: l.value, label: l.label, color: l.color })) } : {}), ...(includeInteractions ? serializeInteractions(visual) : {}), visualId: visual.id, ...(visual.title.trim() || !visual.titleVisible ? { title: { ...visibility(visual.titleVisible), ...(visual.title.trim() ? { formatText: { plainText: visual.title.trim() } } : {}) } } : {}) } satisfies BundleVisualBody;
  const display = { legend: { ...visibility(visual.legend), ...(visual.formatting?.legendPosition ? { position: visual.formatting.legendPosition } : {}) }, dataLabels: visibility(visual.labels),
    tooltip: { tooltipVisibility: visual.tooltipVisible ? 'VISIBLE' : 'HIDDEN', ...(visual.tooltipType === 'detailed' && tooltipDetailKinds(visual.kind) ? { selectedTooltipType: 'DETAILED', fieldBasedTooltip: {
      aggregationVisibility: visual.tooltipAggregations ? 'VISIBLE' : 'HIDDEN',
      tooltipTitleType: visual.tooltipTitleType === 'fieldId' ? 'FIELD_ID' : 'PRIMARY_VALUE',
      tooltipFields: [...[...visualDimensions(visual), ...(FACETED_KINDS.includes(visual.kind) ? visual.smallMultiples ?? [] : []), ...(visual.kind === 'waterfall' ? visual.breakdowns ?? [] : []), ...visual.measures].map(name => ({ fieldTooltipItem: { fieldId: name, visibility: visual.tooltipHiddenFields.includes(name) ? 'HIDDEN' : 'VISIBLE' } })),
        ...visual.tooltipExtraFields.map(e => ({ fieldTooltipItem: { fieldId: e.field, visibility: 'VISIBLE' } }))],
      // OpenSight extension: per-extra-field label and aggregation, which the standard shape cannot express.
      ...(visual.tooltipExtraFields.length ? { opensightTooltipExtras: Object.fromEntries(visual.tooltipExtraFields.map(e =>
        [e.field, { ...(e.label ? { label: e.label } : {}), aggregation: e.aggregation }])) } : {}),
    } } : {}) } };
  const totalVisibility = (show: boolean) => ({ totalsVisibility: show ? 'VISIBLE' : 'HIDDEN' });
  const tableTotals = { totalOptions: totalVisibility(visual.totals), opensightSubtotalOptions: totalVisibility(visual.subtotals) };
  const pivotTotals = { totalOptions: { rowTotalOptions: totalVisibility(visual.totals), columnTotalOptions: totalVisibility(visual.totals),
    rowSubtotalOptions: totalVisibility(visual.subtotals), columnSubtotalOptions: totalVisibility(visual.subtotals) } };
  // Sort and limits share SortConfiguration; each limit serializes only for
  // its supported kind and (where required) an assigned field well.
  const sortConfiguration = {
    ...(visual.aggregationSort && ['bar', 'bar100', 'pie'].includes(visual.kind)
      ? { categorySort: [{ aggregationSort: {
        fieldId: visual.aggregationSort.fieldId, direction: visual.aggregationSort.direction,
        aggregationFunction: { numericalAggregationFunction: { simpleNumericalAggregation: visual.aggregationSort.aggregation } },
        column: { dataSetIdentifier: 'sales_data', columnName: visual.aggregationSort.measureFieldId },
      } }] } : visual.groupSort && ['bar', 'bar100', 'pie', 'table'].includes(visual.kind)
      ? { [visual.kind === 'table' ? 'rowSort' : 'categorySort']: [{ fieldSort: { fieldId: visual.groupSort.fieldId, direction: visual.groupSort.direction } }] } : {}),
    ...(visual.sliceLimit && CATEGORY_LIMIT_KINDS.includes(visual.kind)
      ? { categoryItemsLimit: { itemsLimit: visual.sliceLimit.count, otherCategories: visual.sliceLimit.includeOther ? 'INCLUDE' : 'EXCLUDE' } } : {}),
    ...(visual.facetLimit && FACETED_KINDS.includes(visual.kind) && visual.smallMultiples?.length
      ? { smallMultiplesLimitConfiguration: { itemsLimit: visual.facetLimit.count, otherCategories: visual.facetLimit.includeOther ? 'INCLUDE' : 'EXCLUDE' } } : {}),
    ...(visual.facetSort && FACETED_KINDS.includes(visual.kind) && visual.smallMultiples?.length
      ? { smallMultiplesSort: [{ fieldSort: { fieldId: visual.facetSort.fieldId, direction: visual.facetSort.direction } }] } : {}),
    ...(visual.breakdownLimit && visual.kind === 'waterfall' && visual.breakdowns?.length
      ? { breakdownItemsLimit: { itemsLimit: visual.breakdownLimit.count, otherCategories: visual.breakdownLimit.includeOther ? 'INCLUDE' : 'EXCLUDE' } } : {}),
  };
  const groupSortConfig = Object.keys(sortConfiguration).length ? { sortConfiguration } : {};
  if (extraKind(visual.kind)) {
    const spec = EXTRA_VISUALS[visual.kind];
    const wells: Record<string, unknown> = { ...multiples, ...breakdownWells };
    spec.dimensions.forEach((name, i) => { wells[name] = spec.dimensions.length === 1 ? category : (i === 0 ? visual.rows : visual.columns).map(n => dimensionField(n, visual.dateGrain, calculations, dataset)); });
    spec.measures.forEach((name, i) => { wells[name] = spec.measures.length === 1 ? values : visual.kind === 'combo' && i === 1 ? values.slice(1) : values.slice(i, i + 1); });
    return { [spec.variant]: { ...body, ...(visual.kind === 'insight' && visual.insightConfiguration ? { insightConfiguration: rebindInsight(visual.insightConfiguration, category, values) } : {}), chartConfiguration: { ...(visual.kind === 'insight' ? {} : display), fieldWells: spec.wells ? { [spec.wells]: wells } : wells,
      ...groupSortConfig,
      ...(visual.kind === 'bar100' ? { barsArrangement: 'STACKED_PERCENT', orientation: visual.horizontal ? 'HORIZONTAL' : 'VERTICAL' } : {}),
      ...(visual.kind === 'area' ? { type: 'AREA' } : {}),
      ...(visual.kind === 'area' && visual.forecast?.enabled ? { forecastConfigurations: [serializeForecast(visual.forecast)] } : {}),
      ...(visual.kind === 'gauge' && visual.gauge ? { opensightGauge: visual.gauge } : {}),
      ...(visual.kind === 'histogram' && visual.bins !== undefined ? { opensightBins: visual.bins } : {}),
      // OpenSight extension: the Multiples Options panel state round-trips
      // through the bundle for the faceted kinds; the compiler parses it back.
      ...(FACETED_KINDS.includes(visual.kind) && visual.multiplesOptions ? { opensightMultiplesOptions: visual.multiplesOptions } : {}),
    } } };
  }
  switch (visual.kind) {
    case 'pie': return { pieChartVisual: { ...body, chartConfiguration: { ...display,
      fieldWells: { pieChartAggregatedFieldWells: { category, values, ...multiples } }, donutOptions: { arcOptions: { arcThickness: visual.donut ? 'MEDIUM' : 'WHOLE' } },
      ...groupSortConfig,
      // OpenSight extension: the Multiples Options panel state round-trips
      // through the bundle; the compiler parses it back into the model.
      ...(visual.multiplesOptions ? { opensightMultiplesOptions: visual.multiplesOptions } : {}),
    } } };
    case 'bar': return { barChartVisual: { ...body, chartConfiguration: { ...display, orientation: visual.horizontal ? 'HORIZONTAL' : 'VERTICAL', barsArrangement: visual.stacked ? 'STACKED' : 'CLUSTERED', ...groupSortConfig, ...(visual.multiplesOptions ? { opensightMultiplesOptions: visual.multiplesOptions } : {}), fieldWells: { barChartAggregatedFieldWells: { category, values, ...multiples } } } } };
    case 'line': return { lineChartVisual: { ...body, chartConfiguration: { ...display, ...groupSortConfig, ...(visual.multiplesOptions ? { opensightMultiplesOptions: visual.multiplesOptions } : {}), ...(visual.forecast?.enabled ? { forecastConfigurations: [serializeForecast(visual.forecast)] } : {}), fieldWells: { lineChartAggregatedFieldWells: { category, values, ...multiples } } } } };
    case 'table': return { tableVisual: { ...body, chartConfiguration: { ...tableTotals, ...groupSortConfig, fieldWells: { tableAggregatedFieldWells: { groupBy: category, values } } } } };
    case 'pivot': return { pivotTableVisual: { ...body, chartConfiguration: { ...pivotTotals,
      ...(visual.pivotColumnLabelSorts || visual.pivotRowLabelSorts || visual.pivotFieldSorts || visual.pivotColumnSort || visual.pivotRowSort ? { sortConfiguration: {
        ...(visual.pivotRowLabelSorts ? { rowLabelSort: visual.pivotRowLabelSorts.map(fieldSort => ({ fieldSort: { ...fieldSort } })) } : {}),
        ...(visual.pivotColumnLabelSorts ? { columnLabelSort: visual.pivotColumnLabelSorts.map(fieldSort => ({ fieldSort: { ...fieldSort } })) } : {}),
        ...(visual.pivotFieldSorts ? { fieldSortOptions: visual.pivotFieldSorts.map(({ fieldId, direction }) => ({ fieldId, sortDirection: direction })) } : {}),
        ...(visual.pivotColumnSort ? { columnSort: [{
          sortBy: { dataSetIdentifier: 'sales_data', columnName: visual.pivotColumnSort.measureFieldId },
          direction: visual.pivotColumnSort.direction,
          aggregationFunction: { numericalAggregationFunction: { simpleNumericalAggregation: visual.pivotColumnSort.aggregation } },
        }] } : {}),
        ...(visual.pivotRowSort ? { rowSort: [{
          sortBy: { dataSetIdentifier: 'sales_data', columnName: visual.pivotRowSort.measureFieldId },
          direction: visual.pivotRowSort.direction,
          aggregationFunction: { numericalAggregationFunction: { simpleNumericalAggregation: visual.pivotRowSort.aggregation } },
        }] } : {}),
      } } : {}),
      fieldWells: { pivotTableAggregatedFieldWells: { rows: visual.rows.map(name => dimensionField(name, visual.dateGrain, calculations, dataset)), columns: visual.columns.map(name => dimensionField(name, visual.dateGrain, calculations, dataset)), values } } } } };
    case 'kpi': return { kpiVisual: { ...body, chartConfiguration: {
      ...(visual.kpiOptions ? { kpiOptions: structuredClone(visual.kpiOptions) } : {}),
      fieldWells: { values, ...(visual.targetField ? { targetValues: [measureField(visual.targetField, kpiTargetFieldId(visual), visual.targetAggregation)] } : {}), ...(visual.trendField ? { trendGroups: [dimensionField(visual.trendField, visual.dateGrain, calculations, dataset)] } : {}) },
      ...(visual.trendField && visual.kpiTrendSort ? { sortConfiguration: { trendGroupSort: [visual.kpiTrendSort.aggregation ? { aggregationSort: {
        fieldId: visual.kpiTrendSort.fieldId, direction: visual.kpiTrendSort.direction,
        aggregationFunction: { numericalAggregationFunction: { simpleNumericalAggregation: visual.kpiTrendSort.aggregation } },
        column: { dataSetIdentifier: 'sales_data', columnName: visual.kpiTrendSort.measureFieldId! },
      } } : { fieldSort: { ...visual.kpiTrendSort } }] } } : {}),
    } } };
  }
}
/** Export the analysis, including sheet layouts and scoped filters, but never result rows or UI selection. */
export function serializeDraft(draft: AuthorDraft): BundleAnalysis {
  validateDraft(draft);
  if (draft.noDataset) throw new Error('NO_DATASET: Select a dataset before exporting. Your draft can still save.');
  const unresolved = unresolvedFieldDiagnostics(draft);
  if (unresolved.length) throw new Error(`UNRESOLVED_FIELDS: Repair fields before exporting: ${[...new Set(unresolved.map(d => d.fieldName))].join(', ')}.`);
  return { resourceType: 'analysis', analysisId: 'authored-analysis', name: draft.title.trim() || 'Untitled analysis', definition: {
    ...(draft.description !== undefined ? { opensightDescription: draft.description } : {}),
    ...(draft.theme ? { opensightTheme: draft.theme } : {}),
    dataSetIdentifierDeclarations: [{ identifier: 'sales_data', dataSetArn: draft.dataset ? `opensight:dataset:${draft.dataset.id}` : 'arn:aws:quicksight:us-east-1:123456789012:dataset/renderable-sales' }],
    ...(draft.parameters.length ? { parameterDeclarations: draft.parameters.map(serializeParameter) } : {}),
    calculatedFields: draft.calculatedFields.map(({ name, expression }) => ({ dataSetIdentifier: 'sales_data', name, expression })),
    filterGroups: draft.sheets.flatMap(sheet => sheet.visuals.flatMap(visual => visual.filters.map((filter, index) => ({
      filterGroupId: `${visual.id}-filter-${index}`, status: 'ENABLED', crossDataset: 'SINGLE_DATASET',
      scopeConfiguration: { selectedSheets: { sheetVisualScopingConfigurations: [{ sheetId: sheet.id, scope: 'SELECTED_VISUALS', visualIds: [visual.id] }] } },
      filters: [serializeFilter(filter, `${visual.id}-filter-${index}`, 'sales_data', sheetParameters(draft, sheet))],
    })))),
    sheets: draft.sheets.map(sheet => ({ sheetId: sheet.id, name: sheet.name, ...serializeObjects(sheet.objects), ...(sheet.layoutSettings ? { opensightLayoutSettings: sheet.layoutSettings } : {}), ...(sheet.controls.length ? { parameterControls: sheet.controls.map(c => serializeControl(c, sheetParameters(draft, sheet), sheet.controls)) } : {}), visuals: sheet.visuals.map(visual => {
      // Small multiples export to real QuickSight field wells for the faceted
      // kinds; other kinds still fail closed until their faceted renderers exist.
      if (visual.smallMultiples?.length && !FACETED_KINDS.includes(visual.kind)) throw new Error('SMALL_MULTIPLES_UNSUPPORTED: Remove Small multiples fields before exporting; the draft retains them.');
      const definition = serializeVisual(visual, true, draft.calculatedFields, draft.dataset);
      normalizeVisual('bundle', serializeVisual(visual, false, draft.calculatedFields, draft.dataset), `sheets.${sheet.id}.${visual.id}`);
      return definition;
    }), layouts: [{ configuration: { gridLayout: { elements: sheet.layout.map(p => ({ elementId: p.i, elementType: objectElementType(sheet.objects?.find(o => o.id === p.i)), columnIndex: p.x * 3, columnSpan: p.w * 3, rowIndex: p.y, rowSpan: p.h })) } } }] })),
  } };
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (v: Record<string, unknown>, keys: string[]): boolean => Object.keys(v).every(k => keys.includes(k));
export const analysisDescriptionValid = (value: unknown): value is string => typeof value === 'string' && value.length <= 4000 && !value.includes('\0');
export function analysisSettingsError(settings: { title: string; description: string; theme?: AnalysisTheme }): string | undefined {
  if (typeof settings.title !== 'string' || !settings.title.trim() || settings.title.trim().length > 256 || /[\x00-\x1f]/.test(settings.title)) return 'Use an analysis name of 1–256 characters without control characters.';
  if (!analysisDescriptionValid(settings.description)) return 'Use a description of at most 4,000 characters without null characters.';
  if (settings.theme !== undefined && !themeValid(settings.theme)) return 'Choose a supported analysis theme.';
}
function reportFindingValid(f: unknown): boolean {
  if (!isObject(f) || !onlyKeys(f, ['kind', 'construct', 'location', 'sheet', 'visual', 'item', 'outcome', 'code'])) return false;
  if (typeof f.construct !== 'string' || !f.construct || typeof f.kind !== 'string' || f.kind !== `${String(f.location)}:${f.construct}`) return false;
  if (!['asset', 'visual', 'field-well'].includes(String(f.location)) || !['clean', 'converted-differently', 'failed-closed'].includes(String(f.outcome))) return false;
  if (!Number.isSafeInteger(f.item) || (f.item as number) < 0) return false;
  if (f.sheet !== undefined && (!Number.isSafeInteger(f.sheet) || (f.sheet as number) < 0)) return false;
  if (f.visual !== undefined && (!Number.isSafeInteger(f.visual) || (f.visual as number) < 0)) return false;
  if (f.code !== undefined && !['CONVERTED', 'DELIBERATE_PROJECTION', 'UNSUPPORTED_RETAINED', 'REMAP_REQUIRED'].includes(String(f.code))) return false;
  return true;
}
/** A bundle report entry is either the pre-#334 legacy shape (path/name/messages
 * only — upgraded at load, #402) or a current ImportResult whose findings and
 * coverage must be internally consistent and match the retained member. */
function classifyReportEntry(r: unknown, member: { path: string; name: string; resourceType: string }, index: number): 'legacy' | 'current' | undefined {
  if (!isObject(r) || !onlyKeys(r, ['path', 'name', 'messages', 'asset', 'resourceType', 'findings', 'coverage'])) return undefined;
  if (r.path !== member.path || r.name !== member.name || !Array.isArray(r.messages) || !r.messages.every(m => typeof m === 'string')) return undefined;
  if (!['asset', 'resourceType', 'findings', 'coverage'].some(k => k in r)) return 'legacy';
  if (!Number.isSafeInteger(r.asset) || r.asset !== index || r.resourceType !== member.resourceType || !Array.isArray(r.findings) || !r.findings.every(reportFindingValid)) return undefined;
  if (!isObject(r.coverage) || !onlyKeys(r.coverage, ['total', 'clean', 'convertedDifferently', 'failedClosed'])) return undefined;
  const expected = migrationCoverage(r.findings as ImportResult['findings']), cov = r.coverage as unknown as ImportResult['coverage'];
  if (cov.total !== expected.total) return undefined;
  for (const bucket of ['clean', 'convertedDifferently', 'failedClosed'] as const) if (cov[bucket].count !== expected[bucket].count || cov[bucket].share !== expected[bucket].share) return undefined;
  return 'current';
}
/** localStorage is untrusted: validate every identity, field, layout and display option. */
export function validateDraft(value: unknown): asserts value is AuthorDraft {
  const fail = (): never => { throw new Error('Invalid or unsupported author draft.'); };
  if (!isObject(value) || !onlyKeys(value, ['version', 'title', 'description', 'sheets', 'activeSheetId', 'calculatedFields', 'parameters', 'bundle', 'theme', 'chrome', 'dataset', 'noDataset']) || value.version !== 2 || typeof value.title !== 'string' || !Array.isArray(value.sheets) || !value.sheets.length || !Array.isArray(value.calculatedFields)) return fail();
  if (value.noDataset !== undefined && (value.noDataset !== true || value.dataset !== undefined)) return fail();
  if (value.description !== undefined && !analysisDescriptionValid(value.description)) return fail();
  if (value.theme !== undefined && !themeValid(value.theme) || value.chrome !== undefined && !['light', 'dark'].includes(String(value.chrome))) return fail();
  const dataset = value.dataset as AuthorDataset | undefined;
  // Replacement retains references, including schema-dependent types. Explicit
  // datasets and removed datasets persist hygienic unresolved names; the built-in sample stays strict.
  const unresolvedAllowed = value.dataset !== undefined || value.noDataset === true;
  if (dataset !== undefined) {
    if (!isObject(dataset) || !onlyKeys(dataset, ['id', 'name', 'columns', 'metrics']) || typeof dataset.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(dataset.id) || dataset.id === 'sales' || typeof dataset.name !== 'string' || !dataset.name.trim() || !Array.isArray(dataset.columns) || !dataset.columns.length || dataset.columns.length > 256) return fail();
    if (dataset.metrics !== undefined && (!Array.isArray(dataset.metrics) || dataset.metrics.some(m => !m || typeof m.id !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(m.id) || typeof m.name !== 'string' || typeof m.expression !== 'string' || !Number.isSafeInteger(m.version) || m.version < 1 || !validMetricFormat(m.format) || !['SUM', 'AVG', 'COUNT', 'MIN', 'MAX', 'DISTINCT_COUNT'].includes(m.defaultAggregation) || !Array.isArray(m.synonyms) || m.synonyms.some((s: unknown) => typeof s !== 'string')))) return fail();
    const names = new Set<string>();
    for (const c of dataset.columns) {
      if (!isObject(c) || !onlyKeys(c, ['name', 'type']) || typeof c.name !== 'string' || !c.name.trim() || c.name !== c.name.trim() || c.name.length > 128 || /[\x00-\x1f]/.test(c.name) || !['STRING', 'INTEGER', 'DECIMAL', 'DATETIME', 'BOOLEAN'].includes(String(c.type)) || names.has(c.name.toLowerCase())) return fail();
      names.add(c.name.toLowerCase());
    }
  }
  validateAuthorParameters(value.parameters);
  let legacyReport = false;
  if (value.bundle !== undefined) {
    const b = value.bundle;
    if (!isObject(b) || !onlyKeys(b, ['original', 'primaryPath', 'title', 'report', 'calculations', 'emptySheetId', 'hostedBinding']) || typeof b.primaryPath !== 'string' || typeof b.title !== 'string' || (b.emptySheetId !== undefined && typeof b.emptySheetId !== 'string') || !Array.isArray(b.report) || !Array.isArray(b.calculations)) return fail();
    const hb = b.hostedBinding as { identifier: string; dataSetArn: string; datasetId: string } | undefined;
    if (hb !== undefined && (!isObject(hb) || !onlyKeys(hb, ['identifier', 'dataSetArn', 'datasetId']) || typeof hb.identifier !== 'string' || !hb.identifier || typeof hb.dataSetArn !== 'string' || !hb.dataSetArn || typeof hb.datasetId !== 'string' || !hb.datasetId)) return fail();
    const summary = summarizeQsBundle(b.original as QsBundle);
    if (dataset) {
      // Hosted reopen retains the exact definition while binding its one prepared
      // dataset. Imported multi-resource bundles cannot acquire a data binding.
      // A migrated analysis keeps its source ARN: accept it only through the
      // verified hosted binding triple recorded at reopen (#396).
      const members = (b.original as QsBundle).members, resource = members[0]?.resource;
      const declaration = resource?.resourceType === 'analysis' && resource.definition.dataSetIdentifierDeclarations.length === 1 ? resource.definition.dataSetIdentifierDeclarations[0]! : undefined;
      const native = declaration?.dataSetArn === `opensight:dataset:${dataset.id}`;
      // When binding metadata is present it must be fully consistent with the
      // declaration and the dataset — a native ARN never excuses a
      // contradictory hostedBinding.
      const bound = !!declaration && (hb
        ? hb.identifier === declaration.identifier && hb.dataSetArn === declaration.dataSetArn && hb.datasetId === dataset.id
        : native);
      if (members.length !== 1 || resource?.resourceType !== 'analysis' || !declaration || !bound) return fail();
    } else if (hb !== undefined) return fail();
    if (!summary.memberCount || b.report.length !== summary.memberCount || (b.primaryPath && !summary.members.some(m => m.path === b.primaryPath && (m.resourceType === 'analysis' || m.resourceType === 'dashboard'))) || !b.calculations.every(c => isObject(c) && typeof c.name === 'string' && typeof c.expression === 'string' && (c.role === 'measure' || c.role === 'dimension'))) return fail();
    for (const [i, r] of b.report.entries()) {
      const kind = classifyReportEntry(r, summary.members[i]!, i);
      if (!kind) return fail();
      if (kind === 'legacy') legacyReport = true;
    }
  }
  // Retain calculations after removal without treating sample columns as active
  // fields (including name collisions with prepared-data calculations).
  const validationFields = (calculations: CalculatedField[]) => dataFields(calculations, dataset).filter(f => !value.noDataset || f.group === 'Calculated');
  const calculations: CalculatedField[] = [];
  for (const item of value.calculatedFields) {
    if (!isObject(item) || !onlyKeys(item, ['name', 'expression', 'role']) || typeof item.name !== 'string' || typeof item.expression !== 'string' || (item.role !== 'dimension' && item.role !== 'measure')) return fail();
    const field: CalculatedField = { name: item.name, expression: item.expression, role: item.role };
    const existing = validationFields(calculations);
    if (field.name !== field.name.trim() || calculationError(field, existing, unresolvedAllowed ? existing.map(f => f.name) : [])) return fail();
    calculations.push(field);
  }
  // Parse with unknown field types for dependency checks: missing names are not
  // syntax errors, but a cycle must never become a persistable calculation.
  const dependencies = new Map(calculations.map(c => [c.name, parseExpression(c.expression, '$.expression', { validationOnly: true }).dependencies]));
  const visiting = new Set<string>(), visited = new Set<string>(), schemaDependent = new Set<string>();
  const visit = (name: string): void => {
    if (visiting.has(name)) fail();
    if (visited.has(name)) return;
    visiting.add(name);
    for (const dependency of dependencies.get(name) ?? []) if (dependencies.has(dependency)) visit(dependency);
    if ((dependencies.get(name) ?? []).some(dependency => !dependencies.has(dependency) || schemaDependent.has(dependency))) schemaDependent.add(name);
    visiting.delete(name); visited.add(name);
  };
  calculations.forEach(c => visit(c.name));
  if (dataset || value.noDataset) {
    // A type change also reaches calculations that use another calculation.
    // Keep type-checking schema-independent expressions against the same prior
    // declarations as before; only dataset-dependent types may remain unresolved.
    const deferredFields = [...(dataset?.columns.map(c => c.name) ?? []), ...schemaDependent];
    for (const [index, field] of calculations.entries()) {
      if (expressionError(field.expression, validationFields(calculations.slice(0, index)), deferredFields)) return fail();
    }
  }
  const fields = validationFields(calculations), ids = new Set<string>(), sheetIds = new Set<string>();
  const origin = isObject(value.bundle) ? value.bundle.original as QsBundle : undefined;
  const originalSheets = (origin?.members ?? []).flatMap(({ resource }) => resource.resourceType === 'analysis' || resource.resourceType === 'dashboard' ? resource.definition.sheets ?? [] : []);
  const originalSheetIds = new Set(originalSheets.map(s => s.sheetId));
  const originalVisualIds = new Set(originalSheets.flatMap(s => (s.visuals ?? []).map(v => Object.values(v)[0]!.visualId)));
  const names = (v: unknown, role: string): v is string[] => Array.isArray(v) && v.every(n => fields.some(f => f.name === n && f.role === role)) && new Set(v).size === v.length;
  for (const sheet of value.sheets) {
    if (!isObject(sheet) || !onlyKeys(sheet, ['id', 'name', 'controls', 'visuals', 'objects', 'layout', 'selectedId', 'imported', 'layoutSettings']) || typeof sheet.id !== 'string' || !/^sheet-[1-9][0-9]*$/.test(sheet.id) || sheetIds.has(sheet.id) || typeof sheet.name !== 'string' || !sheet.name.trim() || !Array.isArray(sheet.visuals) || !Array.isArray(sheet.layout)) return fail();
    if (sheet.layoutSettings !== undefined && !layoutSettingsValid(sheet.layoutSettings)) return fail();
    if (sheet.imported !== undefined && (!value.bundle || !isObject(sheet.imported) || typeof sheet.imported.memberPath !== 'string' || typeof sheet.imported.sheetId !== 'string' || typeof sheet.imported.name !== 'string' || !Array.isArray(sheet.imported.layout))) return fail();
    const sheetImport = isObject(sheet.imported) ? sheet.imported : undefined;
    const copied = sheetImport?.sourceSheetId !== undefined;
    if (copied && (typeof sheetImport.sourceSheetId !== 'string' || sheetImport.sheetId !== sheet.id || originalSheetIds.has(sheet.id))) return fail();
    const source = origin?.members.find(m => m.path === sheetImport?.memberPath)?.resource;
    const sourceSheet = source && (source.resourceType === 'analysis' || source.resourceType === 'dashboard') ? source.definition.sheets?.find(s => s.sheetId === (sheetImport?.sourceSheetId ?? sheetImport?.sheetId)) : undefined;
    if (sheet.imported !== undefined && (!sourceSheet || !(sheet.imported as Record<string, unknown>).layout || !(sheet.imported as { layout: unknown[] }).layout.every(p => isObject(p) && typeof p.i === 'string' && [p.x, p.y, p.w, p.h].every(Number.isSafeInteger)))) return fail();
    const parameters = (value.parameters as AuthorParameter[]).filter(p => !p.memberPath || p.memberPath === (isObject(sheet.imported) ? sheet.imported.memberPath : isObject(value.bundle) ? value.bundle.primaryPath : undefined));
    validateControls(sheet.controls, parameters);
    if (isObject(sheet.imported) && sheet.imported.controls !== undefined) validateControls(sheet.imported.controls, parameters);
    sheetIds.add(sheet.id);
    for (const v of sheet.visuals) {
      const imported = isObject(v) && isObject(v.imported) ? v.imported : undefined;
      if (isObject(v) && v.imported !== undefined) {
        if (!value.bundle || !imported || typeof imported.visualId !== 'string' || typeof imported.variant !== 'string' || typeof imported.local !== 'boolean' || (imported.replaced !== undefined && typeof imported.replaced !== 'boolean') || (imported.remapped !== undefined && typeof imported.remapped !== 'boolean') || !isObject(imported.baseline) || !Array.isArray(imported.dataSets) || !imported.dataSets.every(d => isObject(d) && typeof d.identifier === 'string' && (d.arn === undefined || typeof d.arn === 'string')) || !Array.isArray(imported.issues) || !imported.issues.every(i => typeof i === 'string') || !Array.isArray(imported.unmappedFields) || !imported.unmappedFields.every(i => typeof i === 'string') || !Array.isArray(imported.filterGroups) || !imported.filterGroups.every(g => isObject(g) && typeof g.id === 'string' && typeof g.columnName === 'string')) return fail();
      }
      if (imported) {
        if (copied ? typeof imported.sourceVisualId !== 'string' || imported.visualId !== v.id || originalVisualIds.has(imported.visualId as string) || (imported.filterGroups as unknown[]).length !== 0 : imported.sourceVisualId !== undefined) return fail();
        const baseline = imported.baseline as Record<string, unknown>;
        const strings = (a: unknown): a is string[] => Array.isArray(a) && a.every(n => typeof n === 'string' && !!n && !n.includes('\0'));
        if (!sourceSheet?.visuals?.some(raw => raw[imported.variant as string]?.visualId === (imported.sourceVisualId ?? imported.visualId)) || !isObject(v) || baseline.id !== v.id || !VISUAL_TYPES.some(t => t.kind === baseline.kind) || typeof baseline.title !== 'string' || (baseline.dimension !== null && typeof baseline.dimension !== 'string') || !['rows', 'columns', 'measures'].every(k => strings(baseline[k])) || !['donut', 'titleVisible', 'legend', 'labels', 'horizontal', 'stacked', 'totals', 'subtotals'].every(k => typeof baseline[k] === 'boolean') || !Array.isArray(baseline.filters) || !baseline.filters.every(f => isObject(f) && typeof f.columnName === 'string' && Array.isArray(f.values) && f.values.every(n => typeof n === 'string'))) return fail();
      }
      const fieldNames = (v: unknown, role: string): v is string[] => imported || unresolvedAllowed ? Array.isArray(v) && v.every(n => typeof n === 'string' && !!n.trim() && n === n.trim() && !n.includes('\0')) && new Set(v).size === v.length : names(v, role);

      if (!isObject(v) || !onlyKeys(v, ['o', 'id', 'kind', 'title', 'subtitle', 'subtitleVisible', 'dimension', 'measures', 'smallMultiples', 'breakdowns', 'multiplesOptions', 'groupSort', 'aggregationSort', 'pivotFieldSorts', 'pivotRowLabelSorts', 'pivotColumnLabelSorts', 'pivotColumnSort', 'pivotRowSort', 'trendField', 'targetField', 'targetAggregation', 'kpiTrendSort', 'kpiOptions', 'sliceLimit', 'facetLimit', 'facetSort', 'breakdownLimit', 'donut', 'imported', 'filterActions', 'urlActions', 'navigationActions', 'hierarchy', 'dateGrain', 'palette', 'formatting', 'gauge', 'bins', 'insightConfiguration', 'insightMeasureIds', 'referenceLines', 'forecast', ...Object.keys(defaults())]) || typeof v.id !== 'string' || !/^visual-[1-9][0-9]*$/.test(v.id) || ids.has(v.id) || !VISUAL_TYPES.some(t => t.kind === v.kind) || typeof v.title !== 'string' || !['donut', 'titleVisible', 'legend', 'labels', 'tooltipVisible', 'horizontal', 'stacked', 'totals', 'subtotals'].every(k => typeof v[k] === 'boolean') || (v.tooltipType !== 'basic' && v.tooltipType !== 'detailed') || (v.tooltipTitleType !== 'primaryValue' && v.tooltipTitleType !== 'fieldId') || typeof v.tooltipAggregations !== 'boolean' || !Array.isArray(v.tooltipHiddenFields) || !v.tooltipHiddenFields.every(n => typeof n === 'string' && !!n.trim() && n === n.trim() && !n.includes('\0')) || new Set(v.tooltipHiddenFields).size !== v.tooltipHiddenFields.length || !tooltipExtraFieldsValid(v.tooltipExtraFields) || !fieldNames(v.measures, 'measure') || !fieldNames(v.rows, 'dimension') || !fieldNames(v.columns, 'dimension') || (v.dimension !== null && !fieldNames([v.dimension], 'dimension')) || !Array.isArray(v.filters)) return fail();
      if (v.o !== undefined && !validOProvenance(v.o)) return fail();
      if (v.referenceLines !== undefined && (!Array.isArray(v.referenceLines) || !v.referenceLines.every(referenceLineValid))) return fail();
      if (v.forecast !== undefined && !forecastConfigValid(v.forecast)) return fail();
      if (v.smallMultiples !== undefined && (!fieldNames(v.smallMultiples, 'dimension') || v.smallMultiples.length > 1 || !unresolvedAllowed && v.smallMultiples.some(name => fields.find(f => f.name === name)?.type === 'BOOLEAN'))) return fail();
      if (v.breakdowns !== undefined && (!fieldNames(v.breakdowns, 'dimension') || v.breakdowns.length > 1 || !unresolvedAllowed && v.breakdowns.some(name => fields.find(f => f.name === name)?.type === 'BOOLEAN'))) return fail();
      if (v.multiplesOptions !== undefined && !multiplesOptionsValid(v.multiplesOptions)) return fail();
      if (v.groupSort !== undefined && !groupSortValid(v.groupSort)) return fail();
      if (v.aggregationSort !== undefined && (!aggregationSortValid(v.aggregationSort) || v.groupSort !== undefined || !['bar', 'bar100', 'pie'].includes(String(v.kind)) || v.aggregationSort.fieldId !== v.dimension || !(v.measures as string[]).includes(v.aggregationSort.measureFieldId))) return fail();
      if (v.pivotColumnSort !== undefined && (!pivotColumnSortValid(v.pivotColumnSort) || v.kind !== 'pivot' || !(v.columns as string[]).length || !(v.measures as string[]).includes(v.pivotColumnSort.measureFieldId))) return fail();
      if (v.kpiOptions !== undefined) {
        if (v.kind !== 'kpi') return fail();
        parseKpiOptions(v.kpiOptions, false, 'kpiOptions', () => fail());
      }
      if (v.targetAggregation !== undefined && (v.kind !== 'kpi' || typeof v.targetField !== 'string' || !['SUM', 'AVG', 'COUNT', 'MIN', 'MAX', 'DISTINCT_COUNT'].includes(String(v.targetAggregation)) || v.targetAggregation !== 'SUM' && (!v.targetField.startsWith('__metric_') || v.trendField !== undefined))) return fail();
      if (v.targetField && v.trendField && (v.targetAggregation ?? fields.find(f => f.name === v.targetField)?.metric?.defaultAggregation ?? 'SUM') !== 'SUM') return fail();
      // The primary measure is held to the same trended-KPI SUM rule as the
      // target (#318). Imported visuals are exempt: import retains them
      // verbatim with its own diagnostics and the compiler stays their gate.
      if (!imported && v.kind === 'kpi' && v.trendField && typeof (v.measures as string[])[0] === 'string' && (fields.find(f => f.name === (v.measures as string[])[0])?.metric?.defaultAggregation ?? 'SUM') !== 'SUM') return fail();
      if (v.targetField !== undefined && (v.kind !== 'kpi' || !fieldNames([v.targetField], 'measure'))) return fail();
      if (v.trendField !== undefined && (v.kind !== 'kpi' || !fieldNames([v.trendField], 'dimension') || !imported && !unresolvedAllowed && !['STRING', 'DATETIME'].includes(fields.find(f => f.name === v.trendField)?.type ?? ''))) return fail();
      if (v.kpiTrendSort !== undefined && (!kpiTrendSortValid(v.kpiTrendSort) || v.kind !== 'kpi' || !v.trendField || v.kpiTrendSort.fieldId !== v.trendField || v.kpiTrendSort.measureFieldId !== undefined && !(v.measures as string[]).includes(v.kpiTrendSort.measureFieldId))) return fail();
      if (v.pivotRowSort !== undefined && (!pivotRowSortValid(v.pivotRowSort) || v.kind !== 'pivot' || !(v.rows as string[]).length || !(v.measures as string[]).includes(v.pivotRowSort.measureFieldId))) return fail();
      if (v.pivotRowLabelSorts !== undefined && (!pivotRowLabelSortsValid(v.pivotRowLabelSorts) || v.kind !== 'pivot' || v.pivotRowLabelSorts.some(sort => !(v.rows as string[]).includes(sort.fieldId)))) return fail();
      if (v.pivotColumnLabelSorts !== undefined && (!pivotColumnLabelSortsValid(v.pivotColumnLabelSorts) || v.kind !== 'pivot' || v.pivotColumnLabelSorts.some(sort => !(v.columns as string[]).includes(sort.fieldId)))) return fail();
      if (v.pivotFieldSorts !== undefined && (!pivotFieldSortsValid(v.pivotFieldSorts) || v.kind !== 'pivot' || v.pivotFieldSorts.some(sort => ![...v.rows as string[], ...v.columns as string[]].includes(sort.fieldId)))) return fail();
      if (v.sliceLimit !== undefined && !sliceLimitValid(v.sliceLimit)) return fail();
      if (v.facetLimit !== undefined && !facetLimitValid(v.facetLimit)) return fail();
      if (v.facetSort !== undefined && (!facetSortValid(v.facetSort) || v.facetSort.fieldId !== (v.smallMultiples as string[] | undefined)?.[0])) return fail();
      if (v.breakdownLimit !== undefined && !breakdownLimitValid(v.breakdownLimit)) return fail();
      if ((v.kind === 'radar' || v.kind === 'sankey') && !v.imported && (v.rows.length > 1 || v.columns.length > 1)) return fail();
      if (singleMeasure(v.kind as VisualKind) && v.measures.length > 1 || noDimensions(v.kind as VisualKind) && v.dimension !== null || v.kind !== 'pie' && v.donut || !splitDimensions(v.kind as VisualKind) && v.columns.length || (grouped(v.kind as VisualKind) ? v.dimension !== (v.rows[0] ?? null) : v.rows.length) || v.rows.some(n => (v.columns as string[]).includes(n))) return fail();
      if (v.insightConfiguration !== undefined && !isObject(v.insightConfiguration) || v.kind === 'insight' && !v.imported && v.measures.length > 2) return fail();
      if (v.insightMeasureIds !== undefined && (!isObject(v.insightMeasureIds) || Object.entries(v.insightMeasureIds).some(([column, id]) => !column || column.includes('\0') || typeof id !== 'string' || !id || id.includes('\0')) || new Set(Object.values(v.insightMeasureIds)).size !== Object.keys(v.insightMeasureIds).length)) return fail();
      // A native insight configuration must be completely well-formed at draft
      // admission — known variants, supported properties, unique computation
      // IDs, Movers-only collections — not merely an object (#267). Imported
      // visuals keep their retained configuration verbatim; the parser and the
      // compiler remain their gates. Binding/dimension requirements are not
      // enforced here, so an in-progress draft stays saveable.
      if (v.kind === 'insight' && !imported && v.insightConfiguration !== undefined) {
        try { validateInsightConfiguration(v.insightConfiguration); } catch { return fail(); }
      }
      if (v.formatting !== undefined && !formattingValid(v.formatting) || v.gauge !== undefined && !gaugeValid(v.gauge) || v.bins !== undefined && !binsValid(v.bins)) return fail();
      if (v.subtitle !== undefined && typeof v.subtitle !== 'string' || v.subtitleVisible !== undefined && (typeof v.subtitleVisible !== 'boolean' || v.subtitle === undefined)) return fail();
      if (v.palette !== undefined && !paletteValid(v.palette)) return fail();
      if (v.dateGrain !== undefined && !['YEAR','QUARTER','MONTH','DAY'].includes(String(v.dateGrain))) return fail();
      if (v.hierarchy !== undefined && hierarchyError(v.hierarchy as DimensionHierarchy, calculations, !!imported || unresolvedAllowed, dataset)) return fail();
      if (!visualActionsValid(v)) return fail();
      const filters = new Set<string>();
      for (const f of v.filters) {
        if (!isObject(f) || !onlyKeys(f, ['columnName', 'values', 'parameterName', 'operator']) || typeof f.columnName !== 'string' || !f.columnName.trim() || f.columnName !== f.columnName.trim() || f.columnName.includes('\0') || filters.has(f.columnName) || (!imported && !unresolvedAllowed && !fields.some(field => field.name === f.columnName && (f.parameterName !== undefined || field.type === 'STRING'))) || !Array.isArray(f.values) || !f.values.every(n => typeof n === 'string' && !n.includes('\0')) || new Set(f.values).size !== f.values.length) return fail();
        if (f.parameterName !== undefined && (typeof f.parameterName !== 'string' || !parameters.some(p => p.name === f.parameterName)) || f.operator !== undefined && !['EQUALS', 'GREATER_THAN_OR_EQUAL_TO', 'LESS_THAN_OR_EQUAL_TO'].includes(String(f.operator))) return fail();
        if (f.parameterName !== undefined) {
          const p = parameters.find(p => p.name === f.parameterName)!;
          const field = fields.find(c => c.name === f.columnName);
          if (!imported && !unresolvedAllowed && (!field || p.type !== (field.type === 'STRING' ? 'string' : field.type === 'DATETIME' ? 'datetime' : field.type === 'BOOLEAN' ? 'boolean' : 'number')) || f.operator && f.operator !== 'EQUALS' && (p.type === 'string' || p.multiple) || f.values.length) return fail();
        }
        filters.add(f.columnName);
      }
      ids.add(v.id);
    }
    if (sheet.objects !== undefined && !Array.isArray(sheet.objects)) return fail();
    const objects = (sheet.objects ?? []) as unknown[];
    for (const object of objects) { if (!sheetObjectValid(object) || ids.has(object.id)) return fail(); ids.add(object.id); }
    if (isObject(sheet.imported) && sheet.imported.objects !== undefined && (!Array.isArray(sheet.imported.objects) || !sheet.imported.objects.every(sheetObjectValid))) return fail();
    const elements = [...sheet.visuals, ...objects as SheetObject[]];
    if (elements.length ? !elements.some(v => v.id === sheet.selectedId) : sheet.selectedId !== null) return fail();
    if (!sheet.layout.every(p => isObject(p) && onlyKeys(p, ['i', 'x', 'y', 'w', 'h'])) || !validLayout(sheet.layout as Placement[], elements)) return fail();
  }
  if (typeof value.activeSheetId !== 'string' || !sheetIds.has(value.activeSheetId)) fail();
  if (legacyReport && value.bundle) {
    // Pre-#334 drafts carry only path/name/messages per report entry; the #334
    // serializer needs the full structured result. Rebuild it from the retained
    // original bundle against this validated draft, so the author's edits stand
    // and only bundle.report is replaced (#402).
    try {
      const draft = value as unknown as AuthorDraft, bundle = draft.bundle!, prior = bundle.report;
      bundle.report = bundle.original.members.map((member, i) => {
        const result: ImportResult = { path: member.path, name: member.resource.name, messages: [...prior[i]!.messages], asset: i, resourceType: member.resource.resourceType, findings: [], coverage: migrationCoverage([]) };
        completeImportResult(result, member.resource, draft);
        return result;
      });
    } catch { fail(); }
  }
}

/** Keep the original storage key and migrate v0 drafts only after checking their complete shape. */
function migrateDraft(value: unknown): unknown {
  if (isObject(value) && value.version === 2) return { parameters: [], ...value, sheets: Array.isArray(value.sheets) ? value.sheets.map(s => isObject(s) ? { controls: [], ...s, visuals: Array.isArray(s.visuals) ? s.visuals.map(v => isObject(v) && (v.tooltipVisible === undefined || v.tooltipType === undefined || v.tooltipExtraFields === undefined) ? { tooltipVisible: true, tooltipType: 'basic', tooltipTitleType: 'primaryValue', tooltipAggregations: true, tooltipHiddenFields: [], tooltipExtraFields: [], ...v } : v) : s.visuals } : s) : value.sheets };
  if (!isObject(value) || value.version !== 1) return value;
  if (!onlyKeys(value, ['version', 'visuals', 'selectedId']) || !Array.isArray(value.visuals)) throw new Error('Invalid legacy draft');
  const draft = emptyDraft();
  const visuals = value.visuals.map(v => {
    if (!isObject(v) || !onlyKeys(v, ['id', 'kind', 'title', 'dimension', 'measures', 'donut']) || v.kind === 'pivot') throw new Error('Invalid legacy visual');
    return { ...defaults(), ...v, id: v.id, rows: v.kind === 'table' && v.dimension !== null ? [v.dimension] : [], labels: v.kind === 'pie' };
  });
  return { ...draft, sheets: [{ ...draft.sheets[0], visuals, selectedId: value.selectedId, layout: visuals.map((v, index) => ({ i: v.id, x: 0, y: index * 8, w: 12, h: 8 })) }] };
}
export const DRAFT_KEY = 'opensight.author.v0';
export function parseDraft(saved: string): AuthorDraft {
  const draft: unknown = migrateDraft(JSON.parse(saved));
  validateDraft(draft);
  return draft;
}
type GetStorage = () => Pick<Storage, 'getItem' | 'setItem'>;
export function loadDraft(getStorage: GetStorage): { draft: AuthorDraft; warning?: string } {
  try {
    const saved = getStorage().getItem(DRAFT_KEY);
    if (saved === null) return { draft: emptyDraft() };
    return { draft: parseDraft(saved) };
  } catch { return { draft: emptyDraft(), warning: 'OpenSight could not read the saved analysis on this device. Check browser storage permissions and reload, or import an exported .qs or JSON copy.' }; }
}
export function saveDraft(draft: AuthorDraft, getStorage: GetStorage): string {
  try { validateDraft(draft); getStorage().setItem(DRAFT_KEY, JSON.stringify(draft)); return 'Draft saved on this device.'; }
  catch { return 'Draft could not be saved on this device. Export JSON to keep your work.'; }
}
