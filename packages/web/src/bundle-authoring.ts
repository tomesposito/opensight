import { validOProvenance } from './o-provenance.js';
import { completeImportResult } from './migration-report.js';
import { migrationCoverage } from '@opensight/bundle-parser/browser';
import { importObjects, serializeObject, objectElementType, type SheetObject } from './sheet-objects.js';
import { analysisDescriptionValid, layoutSettingsValid, facetSortValid, pivotFieldSortsValid, pivotRowLabelSortsValid, pivotColumnLabelSortsValid } from './authoring.js';
import { projectInsightBody } from './insight-configuration.js';
import { normalizeVisual, tooltipDetailKinds } from './compiler.js';
import { FACETED_KINDS } from './facet-layout.js';
import { CATEGORY_LIMIT_KINDS } from './category-limit.js';
import { themeValid, paletteValid } from './themes.js';
import { formattingValid, gaugeValid, binsValid, legendPositionValid, hasReferenceLines } from './formatting.js';
import { EXTRA_VISUALS, extraKind, variantKinds } from './visual-catalog.js';
import { unsupportedFunctions } from '@opensight/query-engine/browser';
import { importInteractions, exportInteractions } from './bundle-interactions.js';
import { importControls, importParameterFilter, serializeControl, serializeFilter } from './bundle-controls.js';
import { importParameter, serializeParameter, type AuthorParameter } from './parameters.js';
import { assembleQsBundle, parseBundleJson, parseQsBundle, summarizeQsBundle, ZIP_LIMITS } from '@opensight/bundle-parser/browser';
import type { BundleDefinition, BundleSheet, BundleVisual, QsBundle } from '@opensight/bundle-parser';
import { defaults, emptyDraft, serializeDraft, serializeVisual, grouped, noDimensions, singleMeasure, validateDraft, dataFields, calculationError, sheetParameters, multiplesOptionsValid } from './authoring.js';
import type { AuthorDataset, AuthorDraft, AuthorSheet, AuthorVisual, CalculatedField, CategoryFilter, ImportResult, ImportedVisual, Placement, TooltipExtraField } from './authoring.js';
import { forecastConfigValid, type ForecastConfig } from './forecast.js';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const string = (v: unknown, fallback = ''): string => typeof v === 'string' ? v : fallback;
const copy = <T,>(v: T): T => structuredClone(v);
const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
export const LOCAL_SALES_ARN = 'arn:aws:quicksight:us-east-1:123456789012:dataset/renderable-sales';
const LOCAL_IDENTIFIER = 'opensight_local_sales';
const kinds = variantKinds;

/** Every unmodeled property/value is named; the original JSON stays in bundle.original. */
function differences(raw: unknown, projected: unknown, path: string): string[] {
  if (equal(raw, projected)) return [];
  if (Array.isArray(raw)) return raw.flatMap((v, i) => differences(v, list(projected)[i], `${path}[${i}]`));
  if (raw !== null && typeof raw === 'object') {
    return Object.entries(obj(raw)).flatMap(([k, v]) => ['visualId', 'fieldId', 'dataSetIdentifier'].includes(k) ? []
      : Object.hasOwn(obj(projected), k) ? differences(v, obj(projected)[k], `${path}.${k}`) : [`${path}.${k} (retained, read-only)`]);
  }
  return [`${path} = ${JSON.stringify(raw)} (retained, read-only)`];
}
function references(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.flatMap(references);
  const o = obj(raw);
  return [...(typeof o.dataSetIdentifier === 'string' ? [o.dataSetIdentifier] : []), ...Object.values(o).flatMap(v => v && typeof v === 'object' ? references(v) : [])];
}
function grid(sheet: BundleSheet, visuals: (AuthorVisual | SheetObject)[]): Placement[] {
  const elements = list(obj(obj(obj(sheet.layouts?.[0]).configuration).gridLayout).elements);
  return visuals.map((v, index) => {
    const e = obj(elements.find(e => obj(e).elementId === ('importedId' in v ? v.importedId : 'imported' in v ? v.imported?.visualId : v.id)));
    const x = Number(e.columnIndex) / 3, w = Number(e.columnSpan) / 3, y = Number(e.rowIndex), h = Number(e.rowSpan);
    return [x, w, y, h].every(Number.isSafeInteger) && x >= 0 && w >= 3 && x + w <= 12 && y >= 0 && h >= 4 && y + h <= 10000
      ? { i: v.id, x, y, w, h } : { i: v.id, x: 0, y: index * 8, w: 6, h: 8 };
  });
}
type HostedBinding = { identifier: string; datasetId: string };
function localBinding(arn: string | undefined, bundle: QsBundle, identifier: string, hostedBinding?: HostedBinding): boolean {
  if (hostedBinding) return identifier === hostedBinding.identifier && arn === `opensight:dataset:${hostedBinding.datasetId}`;
  if (bundle.members.some(m => m.resource.resourceType === 'dataset' && m.resource.opensightPrep && arn?.endsWith(`/${m.resource.dataSetId}`))) return false;
  // The reserved identifier selects the configured local dataset explicitly.
  // Otherwise an imported dependency cannot inherit the example ARN's binding.
  return arn === LOCAL_SALES_ARN && (identifier === LOCAL_IDENTIFIER || !bundle.members.some(m => m.resource.resourceType === 'dataset' && m.resource.dataSetId === 'renderable-sales'));
}
function localIdentifiers(definition: BundleDefinition, bundle: QsBundle, hostedBinding?: HostedBinding): string[] {
  return definition.dataSetIdentifierDeclarations.filter(ds => localBinding(ds.dataSetArn, bundle, ds.identifier, hostedBinding)).map(ds => ds.identifier);
}
/** A serialized reference line entry is valid only when it carries exactly { value, label, color } in bounds. */
function serializedReferenceLine(entry: unknown): { value: number; label: string; color: string } | undefined {
  const o = obj(entry);
  if (!Object.keys(o).every(k => ['value', 'label', 'color'].includes(k)) ||
      typeof o.value !== 'number' || !Number.isFinite(o.value) ||
      typeof o.label !== 'string' || o.label.length > 128 ||
      typeof o.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(o.color)) return undefined;
  return { value: o.value, label: o.label, color: o.color };
}
/** Parse the OpenSight tooltip-extras extension; undefined when malformed (fail-closed upstream). */
function importTooltipExtras(value: unknown): Map<string, { label?: string; aggregation: 'SUM' | 'AVG' | 'MIN' | 'MAX' | 'COUNT' }> | undefined {
  const result = new Map<string, { label?: string; aggregation: 'SUM' | 'AVG' | 'MIN' | 'MAX' | 'COUNT' }>();
  if (value === undefined) return result;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  for (const [fieldId, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!fieldId || fieldId.includes('\0')) return undefined;
    const o = obj(entry);
    if (!Object.keys(o).every(k => k === 'label' || k === 'aggregation')) return undefined;
    const label = o.label === undefined ? undefined : typeof o.label === 'string' ? o.label : undefined;
    if (o.label !== undefined && (label === undefined || label.length > 128)) return undefined;
    if (o.aggregation !== undefined && !['SUM', 'AVG', 'MIN', 'MAX', 'COUNT'].includes(o.aggregation as string)) return undefined;
    result.set(fieldId, { ...(label ? { label } : {}), aggregation: (o.aggregation ?? 'SUM') as 'SUM' | 'AVG' | 'MIN' | 'MAX' | 'COUNT' });
  }
  return result;
}
/** Import the Interactions-tab tooltip detail; invalid values keep model defaults (fail-closed). */
function importTooltipDetail(tooltip: Obj, wellFields: ReadonlyMap<string, string>): Partial<Pick<AuthorVisual, 'tooltipType' | 'tooltipTitleType' | 'tooltipAggregations' | 'tooltipHiddenFields' | 'tooltipExtraFields'>> {
  const detail: Partial<Pick<AuthorVisual, 'tooltipType' | 'tooltipTitleType' | 'tooltipAggregations' | 'tooltipHiddenFields' | 'tooltipExtraFields'>> = {};
  const selected = tooltip.selectedTooltipType;
  if (selected !== undefined) {
    if (selected !== 'BASIC' && selected !== 'DETAILED') return {};
    if (selected === 'DETAILED') detail.tooltipType = 'detailed';
  }
  if (tooltip.fieldBasedTooltip === undefined) return detail;
  const fieldBased = obj(tooltip.fieldBasedTooltip);
  if (fieldBased.aggregationVisibility !== undefined) {
    if (fieldBased.aggregationVisibility !== 'VISIBLE' && fieldBased.aggregationVisibility !== 'HIDDEN') return {};
    detail.tooltipAggregations = fieldBased.aggregationVisibility === 'VISIBLE';
  }
  if (fieldBased.tooltipTitleType !== undefined) {
    if (fieldBased.tooltipTitleType !== 'PRIMARY_VALUE' && fieldBased.tooltipTitleType !== 'FIELD_ID') return {};
    detail.tooltipTitleType = fieldBased.tooltipTitleType === 'FIELD_ID' ? 'fieldId' : 'primaryValue';
  }
  const rawFields: unknown = fieldBased.tooltipFields;
  if (rawFields !== undefined) {
    // Real QuickSight shape is a list of wrappers: [{ fieldTooltipItem: {...} }, ...].
    // The object shape { fieldTooltipItem: [...] } is accepted too (never emitted).
    let items: unknown[];
    if (Array.isArray(rawFields)) {
      items = [];
      for (const wrapper of rawFields) {
        const o = obj(wrapper);
        if (wrapper === null || typeof wrapper !== 'object' || Array.isArray(wrapper) || !Object.keys(o).every(k => k === 'fieldTooltipItem') || o.fieldTooltipItem === undefined) return {};
        items.push(o.fieldTooltipItem);
      }
    } else if (rawFields !== null && typeof rawFields === 'object') {
      const o = obj(rawFields);
      if (!Object.keys(o).every(k => k === 'fieldTooltipItem')) return {};
      items = list(o.fieldTooltipItem);
    } else return {};
    const parsed: { fieldId: string; visible: boolean }[] = [];
    for (const item of items) {
      const o = obj(item);
      if (typeof o.fieldId !== 'string' || !o.fieldId || o.fieldId.includes('\0')) return {};
      if (o.visibility !== 'VISIBLE' && o.visibility !== 'HIDDEN') return {};
      parsed.push({ fieldId: o.fieldId, visible: o.visibility === 'VISIBLE' });
    }
    const annotated = importTooltipExtras(fieldBased.opensightTooltipExtras);
    if (annotated === undefined) return {};
    const hidden = new Set<string>();
    const wellNames = new Set(wellFields.values());
    const extras: TooltipExtraField[] = [];
    for (const item of parsed) {
      const columnName = wellFields.get(item.fieldId);
      if (columnName !== undefined) {
        if (!item.visible) hidden.add(columnName);
      } else if (item.visible && !wellNames.has(item.fieldId) && !extras.some(e => e.field === item.fieldId)) {
        // Only OpenSight annotations identify executable extra measures. Unknown
        // foreign references remain retained/read-only through differences().
        const annotation = annotated.get(item.fieldId);
        if (annotation) extras.push({ field: item.fieldId, ...annotation });
      }
    }
    detail.tooltipHiddenFields = [...hidden];
    if (extras.length) detail.tooltipExtraFields = extras;
  }
  return detail;
}
function importVisual(raw: BundleVisual, id: string, definition: BundleDefinition, isLocal: (identifier: string) => boolean): AuthorVisual {
  const [variant, value] = Object.entries(raw)[0]!;
  const body = obj(value);
  let projectedBody = body, validInsight = false;
  if (variant === 'insightVisual') {
    try { projectedBody = projectInsightBody(body); normalizeVisual('bundle', { insightVisual: body }); validInsight = true; } catch { /* The compiler below supplies the named import-report error. */ }
  }
  const config = obj(projectedBody.chartConfiguration), outer = obj(config.fieldWells);
  const wellFields = new Map<string, string>();
  const collectWellFields = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(collectWellFields); return; }
    const field = obj(value), column = obj(field.column);
    if (typeof field.fieldId === 'string' && typeof column.columnName === 'string') wellFields.set(field.fieldId, column.columnName);
    Object.values(field).forEach(collectWellFields);
  };
  collectWellFields(outer);
  let kind = Object.hasOwn(kinds, variant) ? kinds[variant]! : 'bar';
  if (kind === 'bar' && config.barsArrangement === 'STACKED_PERCENT') kind = 'bar100';
  if (kind === 'line' && config.type === 'AREA') kind = 'area';
  const extra = extraKind(kind) ? EXTRA_VISUALS[kind] : undefined;
  const wells = noDimensions(kind) ? obj(outer.kpiFieldWells ?? outer) : obj(Object.values(outer)[0]);
  const names = (v: unknown) => [...new Set(list(v).flatMap(f => {
    const column = obj(obj(Object.values(obj(f))[0]).column);
    return typeof column.columnName === 'string' ? [column.columnName] : [];
  }))];
  const rows = names(wells[extra?.dimensions[0] ?? (kind === 'pivot' ? 'rows' : kind === 'table' ? 'groupBy' : 'category')]);
  const columns = kind === 'pivot' || kind === 'heatmap' || kind === 'pointMap' || kind === 'radar' || kind === 'sankey' ? names(wells[kind === 'sankey' ? 'destination' : kind === 'pointMap' ? 'longitude' : kind === 'radar' ? 'color' : 'columns']).filter(n => !rows.includes(n)) : [];
  const measures = extra ? extra.measures.flatMap(name => names(wells[name])) : names(wells.values);
  const total = obj(config.totalOptions);
  const subtitle = obj(body.subtitle), legendPosition = obj(config.legend).position;
  const validLines = list(body.opensightReferenceLines).map(serializedReferenceLine).filter((line): line is { value: number; label: string; color: string } => line !== undefined);
  // An imported Group/Color or table row sort becomes editable draft state
  // (bar/bar100/pie/table only; other kinds keep the
  // retained passthrough behavior). Multi-sort configurations stay unmapped.
  const sortDimension = noDimensions(kind) ? null : rows[0] ?? null;
  const sortBound = [sortDimension, ...(grouped(kind) ? rows : []), ...columns, ...measures].filter((f): f is string => f !== null);
  const sortWrappers = list(obj(config.sortConfiguration)[kind === 'table' ? 'rowSort' : 'categorySort']);
  const sortFs = sortWrappers.length === 1 ? obj(obj(sortWrappers[0]).fieldSort) : {};
  const sortFieldId = typeof sortFs.fieldId === 'string' && sortFs.fieldId && !sortFs.fieldId.includes('\0') ? sortFs.fieldId : undefined;
  const sortDirection = sortFs.direction === 'ASC' ? 'ASC' as const : sortFs.direction === 'DESC' ? 'DESC' as const : undefined;
  const importedGroupSort = sortWrappers.length === 1 && ['bar', 'bar100', 'pie', 'table'].includes(kind) &&
    Object.keys(obj(sortWrappers[0])).every(key => key === 'fieldSort') && Object.keys(sortFs).every(key => key === 'fieldId' || key === 'direction') &&
    sortFieldId !== undefined && sortDirection !== undefined && sortBound.includes(sortFieldId) &&
    // Group sorts have no native-ID export rewrite. A column name must also
    // identify that same bound field; otherwise retain the table sort read-only.
    (kind !== 'table' || wellFields.get(sortFieldId) === sortFieldId)
    ? { fieldId: sortFieldId, direction: sortDirection } : undefined;
  // Validate the complete native shape before constructing editable draft state.
  // Category IDs must already be draft names; measure IDs resolve via Column.
  const aggregationSortPresent = sortWrappers.some(entry => Object.hasOwn(obj(entry), 'aggregationSort'));
  let aggregationSortProblem: string | undefined;
  const importedAggregationSort = aggregationSortPresent ? (() => {
    try {
      const model = normalizeVisual('bundle', raw);
      const sort = model.aggregationSort;
      const explicitDirection = obj(obj(sortWrappers[0]).aggregationSort).direction;
      if (!sort || !['bar', 'bar100', 'pie'].includes(kind) || explicitDirection === undefined ||
        sort.fieldId !== sortDimension || wellFields.get(sort.fieldId) !== sortDimension) {
        throw new Error('Aggregation sort: retained, read-only; requires an explicit direction and a draft category ID on bar/bar100/pie');
      }
      const measureFieldId = model.measures.find(field => field.id === sort.measureFieldId)!.column;
      if (!measures.includes(measureFieldId)) throw new Error('Aggregation sort: unbound draft measure');
      return { ...sort, measureFieldId };
    } catch (error) {
      aggregationSortProblem = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      return undefined;
    }
  })() : undefined;
  let kpiTrendProblem: string | undefined;
  const kpiChecked = kind === 'kpi' && (config.sortConfiguration !== undefined || config.kpiOptions !== undefined || wells.trendGroups !== undefined || wells.targetValues !== undefined);
  const importedKpi = kpiChecked ? (() => {
    try {
      const { actions: _actions, columnHierarchies: _hierarchies, ...kpiBody } = body;
      const model = normalizeVisual('bundle', { [variant]: kpiBody });
      const rawSort = obj(config.sortConfiguration).trendGroupSort;
      const wrapper = obj(list(rawSort)[0]);
      const explicit = obj(wrapper.aggregationSort ?? wrapper.fieldSort).direction;
      if (model.trendGroupSort && explicit === undefined) kpiTrendProblem = 'Trend sort: retained, read-only; requires an explicit direction on KPI';
      const trendSort = model.trendGroupSort;
      const measureFieldId = trendSort?.measureFieldId === undefined ? undefined : model.measures.find(field => field.id === trendSort.measureFieldId)!.column;
      if (measureFieldId !== undefined && !measures.includes(measureFieldId)) throw new Error('Trend sort: unbound draft measure');
      const targetAggregation = obj(obj(obj(list(wells.targetValues)[0]).numericalMeasureField).aggregationFunction).simpleNumericalAggregation as AuthorVisual['targetAggregation'];
      return {
        ...(model.targetMeasure ? { targetField: model.targetMeasure.column,
          ...(targetAggregation !== 'SUM' ? { targetAggregation } : {}),
        } : {}),
        ...(model.trendDimension ? { trendField: model.trendDimension.column } : {}),
        ...(trendSort && explicit !== undefined ? { kpiTrendSort: { ...trendSort, fieldId: model.trendDimension!.column, ...(measureFieldId !== undefined ? { measureFieldId } : {}) } } : {}),
        ...(model.kpiOptions ? { kpiOptions: model.kpiOptions } : {}),
      };
    } catch (error) {
      kpiTrendProblem = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      return {};
    }
  })() : {};
  const columnSortsRaw = obj(config.sortConfiguration).columnSort;
  let columnSortProblem: string | undefined;
  const importedColumnSort = columnSortsRaw !== undefined ? (() => {
    try {
      const model = normalizeVisual('bundle', raw);
      // An empty list is a no-op and stays verbatim in the retained definition.
      if (Array.isArray(columnSortsRaw) && !columnSortsRaw.length) return undefined;
      const sort = model.columnSort;
      if (!sort || kind !== 'pivot' || obj(list(columnSortsRaw)[0]).direction === undefined) {
        throw new Error('Column sort: retained, read-only; requires an explicit direction on pivot');
      }
      const measureFieldId = model.measures.find(field => field.id === sort.measureFieldId)!.column;
      if (!measures.includes(measureFieldId)) throw new Error('Column sort: unbound draft measure');
      return { ...sort, measureFieldId };
    } catch (error) {
      columnSortProblem = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      return undefined;
    }
  })() : undefined;
  const pivotRowSortsRaw = kind === 'pivot' ? obj(config.sortConfiguration).rowSort : undefined;
  let pivotRowSortProblem: string | undefined;
  const importedPivotRowSort = pivotRowSortsRaw !== undefined ? (() => {
    try {
      const model = normalizeVisual('bundle', raw);
      // An empty list is a no-op and stays verbatim in the retained definition.
      if (Array.isArray(pivotRowSortsRaw) && !pivotRowSortsRaw.length) return undefined;
      const sort = model.rowSort;
      if (!sort || obj(list(pivotRowSortsRaw)[0]).direction === undefined) {
        throw new Error('Row sort: retained, read-only; requires an explicit direction on pivot');
      }
      const measureFieldId = model.measures.find(field => field.id === sort.measureFieldId)!.column;
      if (!measures.includes(measureFieldId)) throw new Error('Row sort: unbound draft measure');
      return { ...sort, measureFieldId };
    } catch (error) {
      pivotRowSortProblem = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      return undefined;
    }
  })() : undefined;
  // Pivot sorts have no export-time ID rewrite. Only explicit, valid entries
  // whose native IDs also identify the draft dimension names become editable.
  const pivotSortsRaw = obj(config.sortConfiguration).fieldSortOptions;
  const pivotSorts = Array.isArray(pivotSortsRaw) ? pivotSortsRaw.map(entry => ({ fieldId: obj(entry).fieldId, direction: obj(entry).sortDirection })) : undefined;
  const importedPivotSorts = kind === 'pivot' && Array.isArray(pivotSortsRaw) &&
    pivotSortsRaw.every(entry => Object.keys(obj(entry)).every(key => key === 'fieldId' || key === 'sortDirection')) &&
    pivotFieldSortsValid(pivotSorts) && pivotSorts.every(sort => [...rows, ...columns].includes(sort.fieldId) && wellFields.get(sort.fieldId) === sort.fieldId)
    ? pivotSorts : undefined;
  const rowLabelSortsRaw = obj(config.sortConfiguration).rowLabelSort;
  const rowLabelSorts = Array.isArray(rowLabelSortsRaw) ? rowLabelSortsRaw.map(entry => obj(entry).fieldSort) : undefined;
  const importedRowLabelSorts = kind === 'pivot' && Array.isArray(rowLabelSortsRaw) &&
    rowLabelSortsRaw.every(entry => Object.keys(obj(entry)).length === 1 && Object.hasOwn(obj(entry), 'fieldSort')) &&
    pivotRowLabelSortsValid(rowLabelSorts) && rowLabelSorts.every(sort => rows.includes(sort.fieldId) && wellFields.get(sort.fieldId) === sort.fieldId)
    ? rowLabelSorts : undefined;
  const columnLabelSortsRaw = obj(config.sortConfiguration).columnLabelSort;
  const columnLabelSorts = Array.isArray(columnLabelSortsRaw) ? columnLabelSortsRaw.map(entry => obj(entry).fieldSort) : undefined;
  const importedColumnLabelSorts = kind === 'pivot' && Array.isArray(columnLabelSortsRaw) &&
    columnLabelSortsRaw.every(entry => Object.keys(obj(entry)).length === 1 && Object.hasOwn(obj(entry), 'fieldSort')) &&
    pivotColumnLabelSortsValid(columnLabelSorts) && columnLabelSorts.every(sort => columns.includes(sort.fieldId) && wellFields.get(sort.fieldId) === sort.fieldId)
    ? columnLabelSorts : undefined;
  // An imported category limit becomes editable draft state
  // (like the Group/Color sort). Unrecognized shapes stay retained read-only
  // through the differences check.
  const limitObj = obj(obj(config.sortConfiguration).categoryItemsLimit);
  const itemsLimit = limitObj.itemsLimit;
  const otherCategories = limitObj.otherCategories;
  const importedSliceLimit = CATEGORY_LIMIT_KINDS.includes(kind) && Number.isInteger(itemsLimit) && (itemsLimit as number) >= 1 && (itemsLimit as number) <= 100 &&
    (otherCategories === undefined || otherCategories === 'INCLUDE' || otherCategories === 'EXCLUDE')
    ? { count: itemsLimit as number, includeOther: otherCategories !== 'EXCLUDE' } : undefined;
  // Small multiples panel limits become editable for the faceted kinds. The
  // compiler and differences check retain malformed/unsupported inputs read-only.
  const facetLimitObj = obj(obj(config.sortConfiguration).smallMultiplesLimitConfiguration);
  const facetItemsLimit = facetLimitObj.itemsLimit;
  const facetOtherCategories = facetLimitObj.otherCategories;
  const importedFacetLimit = FACETED_KINDS.includes(kind) && names(wells.smallMultiples).length === 1 && Number.isInteger(facetItemsLimit) && (facetItemsLimit as number) >= 1 && (facetItemsLimit as number) <= 100 &&
    Object.keys(facetLimitObj).every(key => key === 'itemsLimit' || key === 'otherCategories') &&
    (facetOtherCategories === undefined || facetOtherCategories === 'INCLUDE' || facetOtherCategories === 'EXCLUDE')
    ? { count: facetItemsLimit as number, includeOther: facetOtherCategories !== 'EXCLUDE' } : undefined;
  const facetSorts = list(obj(config.sortConfiguration).smallMultiplesSort);
  const facetSortWrapper = obj(facetSorts[0]), facetFs = obj(facetSortWrapper.fieldSort);
  const facetField = obj(Object.values(obj(list(wells.smallMultiples)[0]))[0]);
  const facetColumn = obj(facetField.column).columnName;
  const facetSort = { fieldId: facetFs.fieldId, direction: facetFs.direction === undefined ? 'ASC' : facetFs.direction };
  const importedFacetSort = FACETED_KINDS.includes(kind) && list(wells.smallMultiples).length === 1 && facetSorts.length === 1 &&
    Object.keys(facetSortWrapper).every(key => key === 'fieldSort') && Object.keys(facetFs).every(key => key === 'fieldId' || key === 'direction') &&
    facetSortValid(facetSort) && facetSort.fieldId === facetField.fieldId && typeof facetColumn === 'string'
    ? { fieldId: facetColumn, direction: facetSort.direction } : undefined;
  // Waterfall breakdown items limit (BreakdownItemsLimit): top-N breakdown
  // values in display order, with the rest rolled into an "Other" bar unless
  // OtherCategories is EXCLUDE. Fail-closed on shape (a malformed limit stays
  // out of the draft, like the pie limit); the compiler validates the kind
  // and the presence of a Breakdowns field on import.
  const breakdownLimitObj = obj(obj(config.sortConfiguration).breakdownItemsLimit);
  const breakdownItemsLimit = breakdownLimitObj.itemsLimit;
  const breakdownOtherCategories = breakdownLimitObj.otherCategories;
  const importedBreakdownLimit = kind === 'waterfall' && Number.isInteger(breakdownItemsLimit) && (breakdownItemsLimit as number) >= 1 && (breakdownItemsLimit as number) <= 100 &&
    (breakdownOtherCategories === undefined || breakdownOtherCategories === 'INCLUDE' || breakdownOtherCategories === 'EXCLUDE')
    ? { count: breakdownItemsLimit as number, includeOther: breakdownOtherCategories !== 'EXCLUDE' } : undefined;
  // QuickSight ForecastConfigurations[0] imports into the draft (line/area charts;
  // issue #235). The complete configuration is validated before any editable
  // state is constructed (issue #263): an unknown property, a non-numeric
  // boundary, or an inverted boundary pair is malformed, not a value to
  // silently drop — the configuration stays out of the draft, the original
  // JSON is preserved verbatim for export, and the recorded problem (with the
  // compiler normalization check below) blocks preview instead of letting the
  // preview execute a sanitized forecast the export does not carry.
  const forecastRaw = (kind === 'line' || kind === 'area') ? config.forecastConfigurations : undefined;
  let forecastProblem: string | undefined;
  const importedForecast = forecastRaw !== undefined ? ((): ForecastConfig | undefined => {
    if (!Array.isArray(forecastRaw)) { forecastProblem = 'forecastConfigurations: expected an array'; return undefined; }
    if (!forecastRaw.length) return undefined;
    const rawFirst: unknown = forecastRaw[0];
    if (!rawFirst || typeof rawFirst !== 'object' || Array.isArray(rawFirst)) { forecastProblem = 'forecastConfigurations[0]: expected an object'; return undefined; }
    const forecastObj = rawFirst as Obj;
    const unknown = Object.keys(forecastObj).filter(k => !['periodsForward', 'periodsBackward', 'predictionInterval', 'seasonality', 'customSeasonalityValue', 'lowerBoundary', 'upperBoundary'].includes(k));
    if (unknown.length) { forecastProblem = `forecastConfigurations[0].${unknown[0]}: unsupported property`; return undefined; }
    const intIn = (v: unknown, fallback: number): number | undefined =>
      v === undefined ? fallback : typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100 ? v : undefined;
    const periodsForward = intIn(forecastObj.periodsForward, 3), periodsBackward = intIn(forecastObj.periodsBackward, 0);
    if (periodsForward === undefined) { forecastProblem = 'forecastConfigurations[0].periodsForward: expected an integer between 0 and 100'; return undefined; }
    if (periodsBackward === undefined) { forecastProblem = 'forecastConfigurations[0].periodsBackward: expected an integer between 0 and 100'; return undefined; }
    const interval = forecastObj.predictionInterval === undefined ? 95 : forecastObj.predictionInterval;
    if (![80, 90, 95].includes(interval as number)) { forecastProblem = 'forecastConfigurations[0].predictionInterval: prediction interval must be 80, 90 or 95'; return undefined; }
    const seasonalityRaw = forecastObj.seasonality === undefined ? 'AUTOMATIC' : forecastObj.seasonality;
    const seasonality = seasonalityRaw === 'AUTOMATIC' ? 'auto' as const : seasonalityRaw === 'NONE' ? 'none' as const
      : seasonalityRaw === 'CUSTOM' && Number.isInteger(forecastObj.customSeasonalityValue) && (forecastObj.customSeasonalityValue as number) >= 2 && (forecastObj.customSeasonalityValue as number) <= 366
        ? forecastObj.customSeasonalityValue as number : undefined;
    if (seasonality === undefined) { forecastProblem = seasonalityRaw === 'CUSTOM' ? 'forecastConfigurations[0].customSeasonalityValue: a custom seasonality period between 2 and 366 is required' : 'forecastConfigurations[0].seasonality: unsupported value; expected AUTOMATIC, NONE or CUSTOM'; return undefined; }
    const lower = forecastObj.lowerBoundary, upper = forecastObj.upperBoundary;
    if (lower !== undefined && (typeof lower !== 'number' || !Number.isFinite(lower))) { forecastProblem = 'forecastConfigurations[0].lowerBoundary: expected a finite number'; return undefined; }
    if (upper !== undefined && (typeof upper !== 'number' || !Number.isFinite(upper))) { forecastProblem = 'forecastConfigurations[0].upperBoundary: expected a finite number'; return undefined; }
    const candidate: ForecastConfig = { enabled: true, periodsForward, periodsBackward, predictionInterval: interval as 80 | 90 | 95, seasonality,
      ...(lower !== undefined ? { lowerBoundary: lower as number } : {}),
      ...(upper !== undefined ? { upperBoundary: upper as number } : {}) };
    if (!forecastConfigValid(candidate)) { forecastProblem = 'forecastConfigurations[0]: invalid forecast configuration'; return undefined; }
    return candidate;
  })() : undefined;
  if (body.opensightO !== undefined && !validOProvenance(body.opensightO)) throw new Error('Invalid AI Assistant provenance.');
  const insightMeasureIds = validInsight ? Object.fromEntries(list(wells.values).map(wrapper => { const field = obj(Object.values(obj(wrapper))[0]); return [string(obj(field.column).columnName), string(field.fieldId)]; })) : undefined;
  const visual: AuthorVisual = { ...defaults(), ...(insightMeasureIds ? { insightMeasureIds } : {}), ...(validOProvenance(body.opensightO) ? { o: copy(body.opensightO) } : {}), ...(validInsight && body.insightConfiguration !== undefined ? { insightConfiguration: copy(obj(body.insightConfiguration)) } : {}), ...(paletteValid(body.opensightPalette) ? { palette: [...body.opensightPalette] } : {}), id, kind, title: string(obj(obj(body.title).formatText).plainText),
    ...(formattingValid(body.opensightFormatting) ? { formatting: copy(body.opensightFormatting) } : {}),
    ...(body.subtitle !== undefined ? { subtitle: string(obj(subtitle.formatText).plainText), subtitleVisible: subtitle.visibility !== 'HIDDEN' } : {}),
    ...(legendPositionValid(legendPosition) ? { formatting: { ...(formattingValid(body.opensightFormatting) ? copy(body.opensightFormatting) : {}), legendPosition } } : {}),
    ...(kind === 'gauge' && gaugeValid(config.opensightGauge) ? { gauge: copy(config.opensightGauge) } : {}),
    ...(kind === 'histogram' && binsValid(config.opensightBins) ? { bins: config.opensightBins } : {}),
    // OpenSight extension: faceted kinds' Multiples Options panel state imports into the draft.
    ...(FACETED_KINDS.includes(kind) && multiplesOptionsValid(config.opensightMultiplesOptions) ? { multiplesOptions: copy(config.opensightMultiplesOptions) } : {}),
    ...(FACETED_KINDS.includes(kind) && wells.smallMultiples !== undefined ? { smallMultiples: names(wells.smallMultiples) } : {}),
    // OpenSight extension: imported Group/Color sort imports into the draft.
    ...(importedGroupSort ? { groupSort: importedGroupSort } : {}),
    ...(importedAggregationSort ? { aggregationSort: importedAggregationSort } : {}),
    ...(importedRowLabelSorts ? { pivotRowLabelSorts: importedRowLabelSorts } : {}),
    ...(importedColumnLabelSorts ? { pivotColumnLabelSorts: importedColumnLabelSorts } : {}),
    ...(importedPivotSorts ? { pivotFieldSorts: importedPivotSorts } : {}),
    ...(importedColumnSort ? { pivotColumnSort: importedColumnSort } : {}),
    ...(importedPivotRowSort ? { pivotRowSort: importedPivotRowSort } : {}),
    ...importedKpi,
    // OpenSight extension: imported pie slice limit imports into the draft.
    ...(importedSliceLimit ? { sliceLimit: importedSliceLimit } : {}),
    ...(importedFacetLimit ? { facetLimit: importedFacetLimit } : {}),
    ...(importedFacetSort ? { facetSort: importedFacetSort } : {}),
    // OpenSight extension: imported waterfall breakdown limit imports into the
    // draft. The compiler validates on import that a Breakdowns field exists.
    ...(importedBreakdownLimit ? { breakdownLimit: importedBreakdownLimit } : {}),
    // QuickSight ForecastConfigurations[0] imports into the draft (line only).
    ...(importedForecast ? { forecast: importedForecast } : {}),
    // QuickSight Breakdowns well imports into the draft (waterfall only; the
    // compiler validates the field shape and count on import).
    ...(kind === 'waterfall' ? { breakdowns: names(wells.breakdowns).slice(0, 1) } : {}),
    ...(validLines.length > 0 && hasReferenceLines(kind) ? { referenceLines: validLines.map((line, index) => ({ id: `refline-${index + 1}`, ...line })) } : {}),
    titleVisible: obj(body.title).visibility !== 'HIDDEN', dimension: noDimensions(kind) ? null : rows[0] ?? null,
    rows: grouped(kind) ? rows : [], columns, measures: singleMeasure(kind) ? measures.slice(0, 1) : measures,
    donut: kind === 'pie' && ['SMALL', 'MEDIUM', 'LARGE'].includes(string(obj(obj(config.donutOptions).arcOptions).arcThickness)),
    legend: obj(config.legend).visibility !== 'HIDDEN', labels: obj(config.dataLabels).visibility === 'VISIBLE' || kind === 'pie' && obj(config.dataLabels).visibility === undefined,
    tooltipVisible: obj(config.tooltip).tooltipVisibility !== 'HIDDEN',
    ...(tooltipDetailKinds(kind) ? importTooltipDetail(obj(config.tooltip), wellFields) : {}),
    horizontal: config.orientation === 'HORIZONTAL', stacked: config.barsArrangement === 'STACKED',
    totals: (kind === 'pivot' ? obj(total.rowTotalOptions) : total).totalsVisibility === 'VISIBLE',
    subtotals: (kind === 'pivot' ? obj(total.rowSubtotalOptions) : obj(config.opensightSubtotalOptions)).totalsVisibility === 'VISIBLE',
  };
  const dateField = list(wells[kind === 'kpi' ? 'trendGroups' : kind === 'pivot' ? 'rows' : kind === 'table' ? 'groupBy' : 'category']).map(f => obj(obj(f).dateDimensionField)).find(f => typeof obj(f.column).columnName === 'string');
  if (kind === 'kpi' && dateField && dateField.dateGranularity === undefined) visual.dateGrain = 'DAY';
  if (dateField && ['YEAR','QUARTER','DAY'].includes(String(dateField.dateGranularity))) visual.dateGrain = dateField.dateGranularity as 'YEAR' | 'QUARTER' | 'DAY';
  const unrecognized = importInteractions(body, visual);
  const checkedBody = { ...body, ...unrecognized } as Obj;
  if (!unrecognized.actions.length) delete checkedBody.actions;
  if (!unrecognized.columnHierarchies.length) delete checkedBody.columnHierarchies;
  const checked = { [variant]: checkedBody };
  const dataSets = [...new Set(references(body))].map(identifier => ({ identifier, arn: definition.dataSetIdentifierDeclarations.find(d => d.identifier === identifier)?.dataSetArn }));
  const local = dataSets.length === 1 && isLocal(dataSets[0]!.identifier);
  // MONTH is normally implicit. The AI Assistant compares the explicit grain to the
  // saved interpretation before it will allow a conversational revision.
  if (local && dataSets[0]!.arn?.startsWith('opensight:dataset:') && visual.o && dateField?.dateGranularity === 'MONTH') visual.dateGrain = 'MONTH';
  const issues = Object.hasOwn(kinds, variant) ? differences(checked, projectVisual(visual, raw, (definition.calculatedFields ?? []).map(c => ({ name: string(obj(c).name), expression: string(obj(c).expression), role: 'dimension' }))), variant) : [`Unsupported visual type: ${variant}`];
  if (aggregationSortProblem) issues.push(aggregationSortProblem);
  if (columnSortProblem) issues.push(columnSortProblem);
  if (pivotRowSortProblem) issues.push(pivotRowSortProblem);
  if (kpiTrendProblem) issues.push(kpiTrendProblem);
  // Line/area visuals carrying a forecast configuration get the same compiler
  // normalization check Insight imports get (issue #263): the compiler's
  // forecast gate is fail-closed, so a malformed configuration records a
  // blocking diagnostic here instead of executing sanitized in the preview.
  const forecastChecked = (kind === 'line' || kind === 'area') && config.forecastConfigurations !== undefined;
  const issuesBeforeNormalize = issues.length;
  if (kind === 'insight' || kind === 'radar' || kind === 'sankey' || kind === 'waterfall' || forecastChecked || kpiChecked || kind === 'pivot' && config.sortConfiguration !== undefined) {
    try { normalizeVisual('bundle', checked); }
    catch (error) { issues.push(error instanceof Error ? `${error.name}: ${error.message}` : String(error)); }
  }
  // A strict-validation problem the compiler check did not surface still
  // blocks: never let a rejected forecast import pass as a clean visual.
  if (forecastProblem && issues.length === issuesBeforeNormalize) issues.push(`Forecast configuration: ${forecastProblem}`);
  if (dataSets.length > 1) issues.push('Multiple datasets in one visual are unsupported');
  visual.imported = { visualId: string(body.visualId), variant, dataSets, issues, unmappedFields: [],
    local,
    baseline: copy(visual), filterGroups: [],
  };
  return visual;
}

function scopeMatches(group: Obj, sheetId: string, visualId: string): boolean {
  const scope = obj(group.scopeConfiguration);
  return Object.hasOwn(scope, 'allSheets') || list(obj(scope.selectedSheets).sheetVisualScopingConfigurations).some(s => {
    const c = obj(s);
    return c.sheetId === sheetId && (c.scope === 'ALL_VISUALS' || list(c.visualIds).includes(visualId));
  });
}
function scopeResolved(group: Obj, definition: BundleDefinition): boolean {
  const scope = obj(group.scopeConfiguration);
  if (Object.hasOwn(scope, 'allSheets')) return true;
  const scopes = list(obj(scope.selectedSheets).sheetVisualScopingConfigurations);
  return scopes.length > 0 && scopes.every(value => {
    const s = obj(value), sheet = definition.sheets?.find(sheet => sheet.sheetId === s.sheetId);
    return !!sheet && (s.scope === 'ALL_VISUALS' || s.scope === 'SELECTED_VISUALS' && list(s.visualIds).every(id => sheet.visuals?.some(v => Object.values(v)[0]?.visualId === id)));
  });
}
/** Only a single, enabled EQUALS list on one visual can be edited without changing scope semantics. */
function editableFilter(group: Obj, sheet: AuthorSheet, visual: AuthorVisual, draft: AuthorDraft): CategoryFilter | undefined {
  const scopes = list(obj(obj(group.scopeConfiguration).selectedSheets).sheetVisualScopingConfigurations);
  const scope = obj(scopes[0]), filters = list(group.filters), filter = obj(obj(filters[0]).categoryFilter);
  const config = obj(obj(filter.configuration).filterListConfiguration), column = obj(filter.column);
  if (group.status !== 'ENABLED' || group.crossDataset !== 'SINGLE_DATASET' || filters.length !== 1 || scopes.length !== 1 || scope.scope !== 'SELECTED_VISUALS' || scope.sheetId !== sheet.imported?.sheetId || !equal(scope.visualIds, [visual.imported?.visualId]) || config.matchOperator !== 'EQUALS' || config.nullOption !== 'NON_NULLS_ONLY' || !Array.isArray(config.categoryValues) || !config.categoryValues.every(v => typeof v === 'string' && !v.includes('\0')) || typeof column.columnName !== 'string' || !visual.imported?.dataSets.some(d => d.identifier === column.dataSetIdentifier)) return;
  if (!dataFields(draft.calculatedFields, draft.dataset).some(f => f.name === column.columnName && f.type === 'STRING')) return;
  return { columnName: column.columnName, values: [...new Set(config.categoryValues as string[])] };
}

function parameterGroup(group: Obj, parameters: readonly AuthorParameter[], identifiers: readonly string[]): CategoryFilter | undefined {
  if (group.status !== 'ENABLED' || group.crossDataset !== 'SINGLE_DATASET' || list(group.filters).length !== 1 || Object.keys(group).some(k => !['filterGroupId','status','crossDataset','scopeConfiguration','filters'].includes(k))) return;
  const scope = obj(group.scopeConfiguration);
  if (Object.keys(scope).length !== 1) return;
  if (Object.hasOwn(scope, 'allSheets')) { if (Object.keys(obj(scope.allSheets)).length) return; }
  else {
    const selected = obj(scope.selectedSheets);
    if (Object.keys(selected).some(k => k !== 'sheetVisualScopingConfigurations') || !Array.isArray(selected.sheetVisualScopingConfigurations) || selected.sheetVisualScopingConfigurations.some(raw => Object.keys(obj(raw)).some(k => !['sheetId','scope','visualIds'].includes(k)))) return;
  }
  const raw = list(group.filters)[0], column = obj(obj(Object.values(obj(raw))[0]).column);
  if (!identifiers.includes(string(column.dataSetIdentifier))) return;
  return importParameterFilter(raw, parameters);
}

/** Only a server-verified reopen supplies a binding. A bundle cannot grant itself one. */
export function importBundle(bundle: QsBundle, hostedBinding?: HostedBinding, dataset?: AuthorDataset): AuthorDraft {
  const summary = summarizeQsBundle(bundle);
  const original = copy(bundle), draft = emptyDraft(), sheets: AuthorSheet[] = [], report: ImportResult[] = [];
  let visualIndex = 0, objectIndex = 0;
  const primary = original.members.find(m => m.resource.resourceType === 'analysis') ?? original.members.find(m => m.resource.resourceType === 'dashboard');
  draft.title = primary?.resource.name ?? 'Imported resources';
  if (primary && (primary.resource.resourceType === 'analysis' || primary.resource.resourceType === 'dashboard') && analysisDescriptionValid(primary.resource.definition.opensightDescription)) draft.description = primary.resource.definition.opensightDescription;
  if (primary && (primary.resource.resourceType === 'analysis' || primary.resource.resourceType === 'dashboard') && themeValid(primary.resource.definition.opensightTheme)) draft.theme = copy(primary.resource.definition.opensightTheme);
  for (const member of original.members) {
    const r = member.resource, messages: string[] = [];
    report.push({ path: member.path, name: r.name, messages, asset: report.length, resourceType: r.resourceType, findings: [], coverage: migrationCoverage([]) });
    if (r.resourceType !== 'analysis' && r.resourceType !== 'dashboard') {
      messages.push(`${r.resourceType}: retained verbatim; remote dataset connections are not resolved or executed.`);
      for (const key of Object.keys(r)) if (!['resourceType', 'dataSetId', 'dataSourceId', 'name'].includes(key)) messages.push(`${r.resourceType}.${key}: retained, read-only; not executed.`);
      continue;
    }
    if (r.definition.opensightDescription !== undefined) messages.push(analysisDescriptionValid(r.definition.opensightDescription) ? 'Analysis description: editable in Analysis Settings.' : 'Analysis description: unsupported definition retained, read-only.');
    if (r.definition.opensightTheme !== undefined) messages.push(themeValid(r.definition.opensightTheme) ? 'Analysis theme: palette, font and background supported.' : 'Analysis theme: unsupported definition retained, read-only.');
    const d = r.definition, calculationProblems = new Map<string, string>(), addedCalculations = new Set<CalculatedField>();
    const localIds = localIdentifiers(d, original, hostedBinding);
    const isLocal = (identifier: string) => localIds.includes(identifier);
    // Validate native fields against the prepared schema, including names
    // that would collide with columns in the built-in sample.
    if (hostedBinding && dataset && isLocal(hostedBinding.identifier)) draft.dataset = dataset;
    for (const key of Object.keys(r)) if (!['resourceType', 'analysisId', 'dashboardId', 'name', 'definition'].includes(key)) messages.push(`${key}: retained, read-only.`);
    for (const key of Object.keys(d)) if (!['dataSetIdentifierDeclarations', 'sheets', 'calculatedFields', 'parameterDeclarations', 'filterGroups', 'opensightTheme'].includes(key)) messages.push(`definition.${key}: retained, read-only.`);
    for (const declaration of d.dataSetIdentifierDeclarations) for (const key of Object.keys(declaration)) if (!['identifier', 'dataSetArn'].includes(key)) messages.push(`Dataset declaration ${declaration.identifier}.${key}: retained, read-only.`);
    for (const parameter of d.parameterDeclarations ?? []) {
      const [kind, value] = Object.entries(obj(parameter))[0]!;
      const imported = importParameter(parameter, `parameter-${draft.parameters.length + 1}`, member.path);
      if (imported) draft.parameters.push(imported);
      messages.push(`Parameter ${string(obj(value).name, kind)} (${kind}): ${imported ? 'live; static defaults imported' : 'display only; unsupported declaration'}.`);
      for (const key of Object.keys(obj(value))) if (!['name','parameterValueType','defaultValues','timeGranularity'].includes(key)) messages.push(`Parameter ${string(obj(value).name, kind)}.${key}: retained, read-only.`);
      if (obj(obj(value).defaultValues).rollingDate) messages.push(`Parameter ${string(obj(value).name, kind)}: rolling defaults are unsupported; choose a value locally.`);
      if (obj(obj(value).defaultValues).dynamicValue) messages.push(`Parameter ${string(obj(value).name, kind)}: server-side defaults are unsupported; choose a value locally.`);
    }
    for (const value of d.calculatedFields ?? []) {
      const c = obj(value), field: CalculatedField = { name: string(c.name), expression: string(c.expression), role: 'measure' };
      const unsupported = unsupportedFunctions(field.expression);
      if (unsupported.length) { const problem = `unsupported functions: ${unsupported.join(', ')}; expression retained verbatim`; calculationProblems.set(field.name, problem); messages.push(`Calculated field ${field.name} (${string(c.dataSetIdentifier)}): ${problem}.`); }
      // Local authored calculations retain the v1 editor/query behavior. Foreign ones are display-only.
      const local = typeof c.dataSetIdentifier === 'string' && isLocal(c.dataSetIdentifier);
      const dimensionUse = (d.sheets ?? []).some(s => (s.visuals ?? []).some(v => {
        const imported = importVisual(v, 'visual-1', d, isLocal);
        return imported.dimension === field.name || imported.rows.includes(field.name) || imported.columns.includes(field.name);
      }));
      const categoryFilterUse = (d.filterGroups ?? []).some(g => list(obj(g).filters).some(f => obj(obj(obj(f).categoryFilter).column).columnName === field.name));
      if (dimensionUse || categoryFilterUse) field.role = 'dimension';
      if (local) {
        const problem = calculationError(field, dataFields(draft.calculatedFields, draft.dataset));
        if (!problem) { draft.calculatedFields.push(field); addedCalculations.add(field); }
        else if (!draft.calculatedFields.some(existing => equal(existing, field))) {
          calculationProblems.set(field.name, problem);
          messages.push(`Calculated field ${field.name}: display only — ${problem}`);
        }
      }
      for (const key of Object.keys(c)) if (!['dataSetIdentifier', 'name', 'expression'].includes(key)) {
        messages.push(`Calculated field ${field.name}.${key}: retained, read-only.`);
        if (local) calculationProblems.set(field.name, `unsupported property ${key}`);
      }
      messages.push(`Calculated field ${field.name} (${string(c.dataSetIdentifier)}): ${local ? 'imported where compatible; expression execution depends on the query engine' : 'display only; remote expression retained verbatim'}.`);
    }
    const calculations = summary.members.find(m => m.path === member.path)?.definition?.calculatedFields ?? [];
    // Conflicting/opaque calculations also block their transitive dependents.
    for (let pass = 0; pass < calculations.length; pass++) for (const c of calculations) {
      const dependency = c.dependencies.calculatedFields.find(name => calculationProblems.has(name));
      if (dependency && !calculationProblems.has(c.name)) calculationProblems.set(c.name, `depends on unsupported calculated field ${dependency}`);
    }
    // Keep unsupported expressions in the read-only panel, out of the selectable
    // local field list, so newly authored cards cannot bypass their diagnostics.
    draft.calculatedFields = draft.calculatedFields.filter(field => !addedCalculations.has(field) || !calculationProblems.has(field.name));
    const memberSheetIds = new Map((d.sheets ?? []).map((s, index) => [s.sheetId, `sheet-${sheets.length + index + 1}`]));
    for (const s of d.sheets ?? []) {
      const id = `sheet-${sheets.length + 1}`, visuals = (s.visuals ?? []).map(v => importVisual(v, `visual-${++visualIndex}`, d, isLocal));
      const localId = (rawId: string): string => visuals.find(v => v.imported?.visualId === rawId)?.id ?? `unresolved:${rawId}`;
      for (const visual of visuals) if (visual.filterActions) visual.filterActions = visual.filterActions.map(a => ({ ...a, targets: a.targets === 'all' ? 'all' : a.targets.map(localId), mappings: Object.fromEntries(Object.entries(a.mappings).map(([id, field]) => [localId(id), field])) }));
      for (const visual of visuals) if (visual.navigationActions) visual.navigationActions = visual.navigationActions.map(a => ({ ...a, targetSheetId: memberSheetIds.get(a.targetSheetId) ?? `unresolved:${a.targetSheetId}` }));
      const objects = importObjects(s, () => `object-${++objectIndex}`, messages);
      const layout = grid(s, [...visuals, ...objects]);
      const sheet: AuthorSheet = { id, controls: [], name: s.name?.trim() || 'Untitled sheet', visuals, ...(objects.length ? { objects } : {}), layout, selectedId: visuals[0]?.id ?? objects[0]?.id ?? null,
        ...(layoutSettingsValid(s.opensightLayoutSettings) ? { layoutSettings: { ...s.opensightLayoutSettings } } : {}),
        imported: { ...(objects.length ? { objects: copy(objects) } : {}), memberPath: member.path, sheetId: s.sheetId, name: s.name?.trim() || 'Untitled sheet', layout: copy(layout) } };
      const parameters = draft.parameters.filter(p => p.memberPath === member.path);
      sheet.controls = importControls(s.parameterControls, parameters, isLocal, messages, s.sheetId);
      sheet.imported!.controls = copy(sheet.controls);
      sheets.push(sheet);
      messages.push(`Sheet ${s.name ?? s.sheetId}: ${visuals.length} visual(s) imported.`);
      for (const key of Object.keys(s)) if (!['sheetId', 'name', 'visuals', 'layouts', 'parameterControls', 'textBoxes', 'images', 'opensightLayoutSettings'].includes(key)) messages.push(`Sheet ${s.sheetId}.${key}: retained, read-only.`);
      if (s.layouts?.length) messages.push(`Sheet ${s.sheetId}.layouts: grid geometry projected where compatible; original layouts and other layout features retained until edited.`);
      for (const v of visuals) {
        const meta = v.imported!;
        for (const name of [v.dimension, ...v.rows, ...v.columns, ...v.measures]) if (name && calculationProblems.has(name)) meta.issues.push(`Calculated field ${name}: ${calculationProblems.get(name)}`);
        const bindingLabel = hostedBinding ? 'hosted dataset binding' : 'local sales binding';
        messages.push(`Visual ${meta.visualId} (${meta.variant}): ${meta.local ? bindingLabel : `unresolved dataset ${meta.dataSets.map(d => d.arn ?? d.identifier).join(', ') || '(none)'}`}.`);
        if (v.forecast) messages.push(`Visual ${meta.visualId}: forecast configuration mapped (statistical forecast, ${v.forecast.periodsForward} period(s) forward, ${v.forecast.predictionInterval}% prediction interval).`);
        for (const value of d.filterGroups ?? []) {
          const group = obj(value);
          if (!scopeResolved(group, d) && group.status !== 'DISABLED') {
            meta.issues.push(`Filter group ${string(group.filterGroupId)}: unresolved scope; execution blocked for the resource`);
            continue;
          }
          if (!scopeMatches(group, s.sheetId, meta.visualId)) continue;
          const dynamic = parameterGroup(group, parameters, [...meta.dataSets.map(ds => ds.identifier), ...(meta.local ? localIds : [])]);
          const filter = dynamic ?? editableFilter(group, sheet, v, draft);
          if (filter && !v.filters.some(f => f.columnName === filter.columnName)) {
            v.filters.push(filter); meta.filterGroups.push({ id: string(group.filterGroupId), columnName: filter.columnName });
            const projected = obj(generatedFilters(sheet, { ...v, filters: [filter] }, meta.dataSets[0]?.identifier ?? '', new Set(), parameters)[0]);
            if (dynamic) projected.scopeConfiguration = copy(group.scopeConfiguration);
            projected.filterGroupId = group.filterGroupId;
            obj(Object.values(obj(list(projected.filters)[0]))[0]).filterId = obj(Object.values(obj(list(group.filters)[0]))[0]).filterId;
            // Accepted parameter filter variants are semantically equivalent; retain the original wrapper and optional omissions.
            if (dynamic) projected.filters = copy(group.filters);
            meta.issues.push(...differences(group, projected, `Filter group ${string(group.filterGroupId)}`));
          } else if (group.status !== 'DISABLED') meta.issues.push(`Filter group ${string(group.filterGroupId)}: scope or filter semantics are display-only`);
        }
        messages.push(...meta.issues.map(issue => `Visual ${meta.visualId}: ${issue}`));
        meta.baseline = copy({ ...v, imported: undefined });
      }
    }
    for (const value of d.filterGroups ?? []) {
      const group = obj(value), editable = sheets.some(s => s.imported?.memberPath === member.path && s.visuals.some(v => v.imported?.filterGroups.some(g => g.id === group.filterGroupId)));
      for (const key of Object.keys(group)) if (!['filterGroupId', 'crossDataset', 'status', 'scopeConfiguration', 'filters'].includes(key)) messages.push(`Filter group ${string(group.filterGroupId)}.${key}: retained, read-only.`);
      messages.push(`Filter group ${string(group.filterGroupId)} (${list(group.filters).flatMap(f => Object.keys(obj(f))).join(', ')}): ${editable ? 'live compatible filter in Properties' : 'display only; scope, status and configuration retained'}.`);
    }
  }
  if (sheets.length) { draft.sheets = sheets; draft.activeSheetId = sheets[0]!.id; }
  report.forEach((result, i) => completeImportResult(result, original.members[i]!.resource, draft));
  draft.bundle = { original, primaryPath: primary?.path ?? '', title: draft.title, report, calculations: copy(draft.calculatedFields), ...(!sheets.length ? { emptySheetId: draft.activeSheetId } : {}) };
  validateDraft(draft);
  return draft;
}

/** Pre-#334 drafts carry only path/name/messages per report entry; the #334
 * serializer needs the full structured result. Rebuild the report from the
 * retained original bundle — against a fresh import projection, so the report
 * describes the import itself, not the author's later edits — and copy only
 * the report (with the legacy messages carried over) onto the loaded draft.
 * Pure: the caller's draft is never mutated (#402). */
export function upgradeLegacyReport(draft: AuthorDraft): AuthorDraft {
  const bundle = draft.bundle;
  if (!bundle || !bundle.report.some(r => r.findings === undefined || r.asset === undefined || r.resourceType === undefined || r.coverage === undefined)) return draft;
  const fresh = importBundle(bundle.original, bundle.hostedBinding, draft.dataset);
  const report = fresh.bundle!.report.map((result, i) => ({ ...result, messages: [...(bundle.report[i]?.messages ?? result.messages)] }));
  return { ...draft, bundle: { ...bundle, report } };
}

/** Check File.size before allocating; all parsing is local and atomic. */
export async function importBundleFile(file: Pick<File, 'name' | 'size' | 'arrayBuffer'>): Promise<AuthorDraft> {
  const json = /\.json$/iu.test(file.name);
  if (!json && !/\.qs$/iu.test(file.name)) throw new Error('Choose a .qs ZIP or a single bundle .json member.');
  if (file.size > (json ? ZIP_LIMITS.memberBytes : ZIP_LIMITS.archiveBytes)) throw new Error(json ? 'JSON exceeds member byte limit' : 'ZIP exceeds archive byte limit');
  const bytes = new Uint8Array(await file.arrayBuffer());
  return importBundle(json ? parseBundleJson(bytes) : await parseQsBundle(bytes));
}

/** Apply only edited projected properties. Unknown siblings and untouched subtrees survive. */
function patch(raw: unknown, before: unknown, after: unknown): unknown {
  if (equal(before, after)) return copy(raw);
  if (Array.isArray(after)) {
    const identity = (v: unknown) => string(obj(obj(Object.values(obj(v))[0]).column).columnName);
    return after.map((v, i) => {
      const name = identity(v), oldIndex = name ? list(before).findIndex(b => identity(b) === name) : i;
      const rawIndex = name ? list(raw).findIndex(b => identity(b) === name) : i;
      return oldIndex < 0 || rawIndex < 0 ? copy(v) : patch(list(raw)[rawIndex], list(before)[oldIndex], v);
    });
  }
  if (after !== null && typeof after === 'object') {
    const result = { ...obj(raw) };
    for (const key of new Set([...Object.keys(obj(before)), ...Object.keys(obj(after))])) {
      if (equal(obj(before)[key], obj(after)[key])) continue;
      if (!Object.hasOwn(obj(after), key)) delete result[key];
      else Object.defineProperty(result, key, { value: patch(obj(raw)[key], obj(before)[key], obj(after)[key]), enumerable: true, writable: true, configurable: true });
    }
    return result;
  }
  return copy(after);
}
function rebind(value: unknown, identifier: string): void {
  if (Array.isArray(value)) { value.forEach(v => rebind(v, identifier)); return; }
  const o = obj(value);
  if (typeof o.dataSetIdentifier === 'string') o.dataSetIdentifier = identifier;
  Object.values(o).forEach(v => { if (v && typeof v === 'object') rebind(v, identifier); });
}
/** Match the original well wrapper and dataset identifiers when projecting edits. */
function projectVisual(visual: AuthorVisual, raw: BundleVisual, calculations: readonly CalculatedField[] = [], dataset?: AuthorDataset): BundleVisual {
  const projected = serializeVisual(visual, false, calculations, dataset), body = obj(Object.values(projected)[0]), original = obj(Object.values(raw)[0]);
  const originalWells = obj(obj(original.chartConfiguration).fieldWells), config = obj(body.chartConfiguration);
  const identifiers = new Map<string, string>();
  const collect = (value: unknown): void => {
    const o = obj(value), column = obj(o.column);
    if (typeof column.columnName === 'string' && typeof column.dataSetIdentifier === 'string') identifiers.set(column.columnName, column.dataSetIdentifier);
    Object.values(o).forEach(v => { if (Array.isArray(v)) v.forEach(collect); else if (v && typeof v === 'object') collect(v); });
  };
  collect(originalWells);
  if (visual.kind === 'insight') collect(original.insightConfiguration);
  const assign = (value: unknown): void => {
    const o = obj(value), column = obj(o.column ?? o.sortBy);
    if (typeof column.columnName === 'string') column.dataSetIdentifier = identifiers.get(column.columnName) ?? [...identifiers.values()][0] ?? 'sales_data';
    Object.values(o).forEach(v => { if (Array.isArray(v)) v.forEach(assign); else if (v && typeof v === 'object') assign(v); });
  };
  assign(config.fieldWells);
  assign(config.sortConfiguration);
  // Keep the original facet field ID when editing a sort on an imported well.
  // Draft wells use column names; native field IDs need not equal those names.
  const facetFields = (value: unknown): Obj[] => Object.entries(obj(value)).flatMap(([key, child]) => key === 'smallMultiples'
    ? list(child).map(wrapper => obj(Object.values(obj(wrapper))[0])) : facetFields(child));
  const originalFacet = facetFields(originalWells).find(field => obj(field.column).columnName === visual.smallMultiples?.[0]);
  if (typeof originalFacet?.fieldId === 'string') {
    for (const field of facetFields(config.fieldWells)) field.fieldId = originalFacet.fieldId;
    for (const wrapper of list(obj(config.sortConfiguration).smallMultiplesSort)) obj(obj(wrapper).fieldSort).fieldId = originalFacet.fieldId;
  }
  const trendFields = (value: unknown): Obj[] => Object.entries(obj(value)).flatMap(([key, child]) => key === 'trendGroups'
    ? list(child).map(wrapper => obj(Object.values(obj(wrapper))[0])) : trendFields(child));
  const originalTrend = trendFields(originalWells).find(field => obj(field.column).columnName === visual.trendField);
  if (typeof originalTrend?.fieldId === 'string') {
    for (const field of trendFields(config.fieldWells)) field.fieldId = originalTrend.fieldId;
    for (const wrapper of list(obj(config.sortConfiguration).trendGroupSort)) {
      const sort = obj(wrapper);
      obj(sort.aggregationSort ?? sort.fieldSort).fieldId = originalTrend.fieldId;
    }
  }
  const targetFields = (value: unknown): Obj[] => Object.entries(obj(value)).flatMap(([key, child]) => key === 'targetValues'
    ? list(child).map(wrapper => obj(Object.values(obj(wrapper))[0])) : targetFields(child));
  const originalTarget = targetFields(originalWells).find(field => obj(field.column).columnName === visual.targetField);
  if (typeof originalTarget?.fieldId === 'string') for (const field of targetFields(config.fieldWells)) field.fieldId = originalTarget.fieldId;
  if (visual.kind === 'insight') assign(body.insightConfiguration);
  if (visual.kind === 'kpi' && Object.hasOwn(originalWells, 'kpiFieldWells')) config.fieldWells = { kpiFieldWells: config.fieldWells };
  return projected;
}
const usesRemappedDataset = (meta: ImportedVisual): boolean => meta.local && (!!meta.remapped || !meta.dataSets.every(d => d.arn === LOCAL_SALES_ARN || d.arn?.startsWith('opensight:dataset:')));
function exportVisual(v: AuthorVisual, raw: BundleVisual | undefined, calculations: readonly CalculatedField[], dataset?: AuthorDataset, localIdentifier = LOCAL_IDENTIFIER): BundleVisual {
  if (!v.imported || !raw) {
    const generated = serializeVisual(v, false, calculations, dataset);
    // Copies have no raw definition under their new identity. Keep their
    // dataset binding instead of inheriting the local serializer's default.
    if (v.imported) rebind(generated, usesRemappedDataset(v.imported) ? localIdentifier : v.imported.dataSets[0]?.identifier ?? localIdentifier);
    return generated;
  }
  const meta = v.imported, baseline = meta.baseline;
  const before = obj(Object.values(projectVisual(baseline, raw, calculations, dataset))[0]), after = obj(Object.values(projectVisual(v, raw, calculations, dataset))[0]);
  const originalBody = Object.values(raw)[0]!;
  const changedKind = !!meta.replaced;
  const body = changedKind ? Object.values(serializeVisual(v, false, calculations, dataset))[0]! : patch(originalBody, before, after) as typeof originalBody;
  body.visualId = meta.visualId;
  if (!changedKind && v.title !== baseline.title && v.title.trim()) {
    // Rich/plain text are a union; a plain-title edit replaces that union, not its unknown siblings.
    body.title = { ...obj(body.title), formatText: { plainText: v.title.trim() } };
  }
  if (!changedKind && v.subtitle !== baseline.subtitle && v.subtitle !== undefined) {
    body.subtitle = { ...obj(body.subtitle), formatText: { plainText: v.subtitle } };
  }
  if (usesRemappedDataset(meta)) {
    // A remap intentionally replaces editable wells. The complete original resource is archived on export.
    const generated = obj(Object.values(changedKind ? serializeVisual(v, true, calculations, dataset) : projectVisual(v, raw, calculations, dataset))[0]).chartConfiguration;
    const config = obj(body.chartConfiguration);
    config.fieldWells = copy(obj(generated).fieldWells); body.chartConfiguration = config;
    rebind(config.fieldWells, localIdentifier);
    if (v.pivotColumnSort) rebind(obj(config.sortConfiguration).columnSort, localIdentifier);
    if (v.pivotRowSort) rebind(obj(config.sortConfiguration).rowSort, localIdentifier);
    if (v.kpiTrendSort?.aggregation) rebind(obj(config.sortConfiguration).trendGroupSort, localIdentifier);
    for (const wrapper of list(obj(config.sortConfiguration).categorySort)) {
      if (obj(wrapper).aggregationSort !== undefined) rebind(obj(wrapper).aggregationSort, localIdentifier);
    }
  }
  if (changedKind && !usesRemappedDataset(meta)) rebind(obj(body.chartConfiguration).fieldWells, meta.dataSets[0]?.identifier ?? 'sales_data');
  return { [changedKind ? Object.keys(serializeVisual(v, true, calculations, dataset))[0]! : meta.variant]: body };
}
function exportLayout(sheet: AuthorSheet, raw: BundleSheet): void {
  if (sheet.imported && !sheet.imported.sourceSheetId && equal(sheet.layout, sheet.imported.layout)) return;
  const layouts = copy(raw.layouts ?? []), first = obj(layouts[0]), config = obj(first.configuration), grid = obj(config.gridLayout);
  // Layout configurations are a union. A grid edit replaces a free-form or
  // paginated variant; the extension preserves the complete original layout.
  delete config.freeFormLayout; delete config.sectionBasedLayout;
  const old = list(grid.elements);
  grid.elements = [...old.filter(e => obj(e).elementType !== 'VISUAL' && !sheet.imported?.objects?.some(o => o.importedId === obj(e).elementId)), ...sheet.layout.map(p => {
    const object = sheet.objects?.find(o => o.id === p.i);
    const id = sheet.visuals.find(v => v.id === p.i)?.imported?.visualId ?? object?.importedId ?? p.i;
    return { ...obj(old.find(e => obj(e).elementId === id)), elementId: id, elementType: objectElementType(object), columnIndex: p.x * 3, columnSpan: p.w * 3, rowIndex: p.y, rowSpan: p.h };
  })];
  config.gridLayout = grid; first.configuration = config; layouts[0] = first; raw.layouts = layouts;
}
function generatedFilters(sheet: AuthorSheet, visual: AuthorVisual, identifier: string, existingIds: ReadonlySet<string> = new Set(), parameters: readonly AuthorParameter[] = []): unknown[] {
  const visualId = visual.imported?.visualId ?? visual.id;
  const used = new Set(existingIds);
  return visual.filters.map((filter, i) => {
    let id = `${visualId}-opensight-filter-${i}`;
    while (used.has(id)) id = `${visualId}-opensight-filter-${++i}`;
    used.add(id);
    return { filterGroupId: id, status: 'ENABLED', crossDataset: 'SINGLE_DATASET',
      scopeConfiguration: { selectedSheets: { sheetVisualScopingConfigurations: [{ sheetId: sheet.imported?.sheetId ?? sheet.id, scope: 'SELECTED_VISUALS', visualIds: [visualId] }] } },
      filters: [serializeFilter(filter, id, identifier, parameters)],
    };
  });
}

export function exportBundle(draft: AuthorDraft): QsBundle {
  validateDraft(draft);
  if (draft.noDataset) throw new Error('NO_DATASET: Select a dataset before exporting. Your draft can still save.');
  if (draft.sheets.some(s => s.visuals.some(v => v.smallMultiples?.length && !FACETED_KINDS.includes(v.kind)))) throw new Error('SMALL_MULTIPLES_UNSUPPORTED: Remove Small multiples fields before exporting; the draft retains them.');
  if (!draft.bundle) {
    const resource = serializeDraft(draft), bundle = { members: [{ path: `analysis/${resource.analysisId}.json`, resource }] };
    summarizeQsBundle(bundle); return bundle;
  }
  const origin = draft.bundle, bundle = copy(origin.original);
  for (const member of bundle.members) {
    const r = member.resource;
    if (r.resourceType !== 'analysis' && r.resourceType !== 'dashboard') continue;
    const d = r.definition, primary = member.path === origin.primaryPath;
    const localIdentifier = draft.dataset ? d.dataSetIdentifierDeclarations[0]!.identifier : LOCAL_IDENTIFIER;
    const localArn = draft.dataset ? `opensight:dataset:${draft.dataset.id}` : LOCAL_SALES_ARN;
    // A migrated analysis reopened through its verified hosted binding (#396)
    // keeps the source ARN on its declaration: exports must not reject it as
    // "bound to another dataset" or push a second local declaration.
    const hostedBinding = primary ? draft.bundle?.hostedBinding : undefined;
    const verifiedHosted = !!hostedBinding && !!draft.dataset && hostedBinding.datasetId === draft.dataset.id
      && d.dataSetIdentifierDeclarations.some(ds => ds.identifier === hostedBinding.identifier && ds.dataSetArn === hostedBinding.dataSetArn);
    if (primary && draft.description !== undefined && draft.description !== d.opensightDescription) d.opensightDescription = draft.description;
    if (primary && draft.theme && !equal(draft.theme, d.opensightTheme)) d.opensightTheme = copy(draft.theme);
    const parameters = draft.parameters.filter(p => !p.memberPath || p.memberPath === member.path);
    const declarations = d.parameterDeclarations ?? [];
    for (const p of parameters) {
      const index = declarations.findIndex(raw => string(obj(Object.values(obj(raw))[0]).name) === p.name);
      if (index < 0) declarations.push(serializeParameter(p));
      else {
        const baseline = importParameter(declarations[index], p.id, member.path);
        if (baseline && !equal(baseline.defaultValues, p.defaultValues)) {
          const body = obj(Object.values(obj(declarations[index]))[0]);
          body.defaultValues = { ...obj(body.defaultValues), staticValues: copy(p.defaultValues) };
          delete obj(body.defaultValues).dynamicValue; delete obj(body.defaultValues).rollingDate;
        }
      }
    }
    if (declarations.length || d.parameterDeclarations !== undefined) d.parameterDeclarations = declarations;
    if (primary && draft.title !== origin.title) r.name = draft.title.trim() || 'Untitled analysis';
    const sheets = draft.sheets.filter(s => s.imported ? s.imported.memberPath === member.path : primary && (s.id !== origin.emptySheetId || (s.visuals.length > 0 || !!s.objects?.length) || s.name !== 'Sheet 1'));
    if (d.sheets !== undefined || sheets.length) d.sheets = sheets.map(sheet => {
      const raw = copy(d.sheets?.find(s => s.sheetId === sheet.imported?.sheetId) ?? { sheetId: sheet.imported?.sheetId ?? sheet.id, name: sheet.name });
      if (!sheet.imported || sheet.name !== sheet.imported.name) raw.name = sheet.name;
      // Current layout settings always win on export, in both branches: the
      // imported branch retains the original raw definition (which would keep
      // stale opensightLayoutSettings), and locally added/duplicated sheets
      // start from a bare raw sheet. Issue #76.
      if (layoutSettingsValid(sheet.layoutSettings)) raw.opensightLayoutSettings = { ...sheet.layoutSettings };
      const baselineControls = sheet.imported?.controls ?? [];
      if (!equal(baselineControls, sheet.controls)) {
        const originals = list(raw.parameterControls), projected = sheet.controls.map(c => {
          const before = baselineControls.find(b => b.importedId === c.importedId && !!c.importedId);
          const original = originals.find(r => obj(Object.values(obj(r))[0]).parameterControlId === c.importedId);
          const after = serializeControl(c, parameters, sheet.controls);
          return before && original ? patch(original, serializeControl(before, parameters, baselineControls), after) : after;
        });
        raw.parameterControls = [...projected, ...originals.filter(r => !baselineControls.some(c => c.importedId === obj(Object.values(obj(r))[0]).parameterControlId))];
      }
      if (raw.visuals !== undefined || sheet.visuals.length) raw.visuals = sheet.visuals.map(v => {
        const result = exportVisual(v, raw.visuals?.find(r => Object.values(r)[0]?.visualId === v.imported?.visualId), draft.calculatedFields, draft.dataset, localIdentifier);
        const identifier = v.imported ? usesRemappedDataset(v.imported) ? localIdentifier : v.imported.dataSets[0]?.identifier ?? localIdentifier : localIdentifier;
        exportInteractions(obj(Object.values(result)[0]), v, id => { const target = sheet.visuals.find(t => t.id === id); return target?.imported?.visualId ?? (id.startsWith('unresolved:') ? id.slice(11) : id); }, identifier, id => { const target = sheets.find(s => s.id === id); return target?.imported?.sheetId ?? (id.startsWith('unresolved:') ? id.slice(11) : id); });
        return result;
      });
      for (const [key, kind, idKey] of [['textBoxes', 'text', 'sheetTextBoxId'], ['images', 'image', 'sheetImageId']] as const) {
        const baseline = (sheet.imported?.objects ?? []).filter(o => o.kind === kind), current = (sheet.objects ?? []).filter(o => o.kind === kind);
        if (equal(baseline, current)) continue;
        const originals = list(raw[key]);
        raw[key] = [...originals.filter(r => !baseline.some(o => o.importedId === obj(r)[idKey])), ...current.map(o => {
          const before = baseline.find(b => b.id === o.id), original = originals.find(r => obj(r)[idKey] === o.importedId);
          return before && original ? patch(original, serializeObject(before), serializeObject(o)) : serializeObject(o);
        })];
      }
      exportLayout(sheet, raw);
      return raw;
    });
    const originalResource = origin.original.members.find(m => m.path === member.path)!.resource;
    if ((originalResource.resourceType === 'analysis' || originalResource.resourceType === 'dashboard') && d.filterGroups) {
      const originalSheets = originalResource.definition.sheets ?? [];
      d.filterGroups = d.filterGroups.flatMap(value => {
        const group = obj(value), selected = obj(obj(group.scopeConfiguration).selectedSheets);
        if (!Array.isArray(selected.sheetVisualScopingConfigurations)) return [value];
        const scopes = selected.sheetVisualScopingConfigurations;
        let changed = false;
        const next = scopes.flatMap(value => {
          const scope = obj(value), previous = originalSheets.find(s => s.sheetId === scope.sheetId), current = d.sheets?.find(s => s.sheetId === scope.sheetId);
          if (!previous) return [value];
          if (!current) { changed = true; return []; }
          if (scope.scope !== 'SELECTED_VISUALS') return [value];
          const ids = list(scope.visualIds).filter(id => !previous.visuals?.some(v => Object.values(v)[0]?.visualId === id) || current.visuals?.some(v => Object.values(v)[0]?.visualId === id));
          if (equal(ids, scope.visualIds)) return [value];
          changed = true;
          return ids.length ? [{ ...scope, visualIds: ids }] : [];
        });
        if (!changed) return [value];
        selected.sheetVisualScopingConfigurations = next;
        return next.length ? [value] : [];
      });
    }
    const needsLocal = sheets.some(s => s.controls.some(c => c.source?.local && c.source.dataSetIdentifier === localIdentifier) || s.visuals.some(v => !v.imported || usesRemappedDataset(v.imported)));
    if (needsLocal) {
      if (!verifiedHosted && d.dataSetIdentifierDeclarations.some(ds => ds.identifier === localIdentifier && ds.dataSetArn !== localArn)) throw new Error(`Cannot export: ${localIdentifier} is already bound to another dataset.`);
      if (!d.dataSetIdentifierDeclarations.some(ds => ds.identifier === localIdentifier)) d.dataSetIdentifierDeclarations.push({ identifier: localIdentifier, dataSetArn: localArn });
      for (const sheet of d.sheets ?? []) for (const visual of sheet.visuals ?? []) {
        const authorSheet = sheets.find(s => (s.imported?.sheetId ?? s.id) === sheet.sheetId);
        const authorVisual = authorSheet?.visuals.find(v => (v.imported?.visualId ?? v.id) === Object.values(visual)[0]?.visualId);
        if (authorVisual && !authorVisual.imported) rebind(visual, localIdentifier);
      }
    }
    for (const sheet of sheets) for (const v of sheet.visuals) {
      const meta = v.imported, identifier = meta?.local ? usesRemappedDataset(meta) ? localIdentifier : meta.dataSets[0]?.identifier ?? localIdentifier : meta?.dataSets[0]?.identifier ?? localIdentifier;
      const before = meta?.baseline.filters ?? [];
      if (!meta?.sourceVisualId && equal(before, v.filters) && !(meta && usesRemappedDataset(meta))) continue;
      const existing = d.filterGroups ?? [];
      for (const binding of meta?.filterGroups ?? []) {
        const group = existing.find(g => obj(g).filterGroupId === binding.id), filter = v.filters.find(f => f.columnName === binding.columnName);
        if (!group) continue;
        const scopes = list(obj(obj(obj(group).scopeConfiguration).selectedSheets).sheetVisualScopingConfigurations);
        const exclusive = scopes.length === 1 && obj(scopes[0]).sheetId === (sheet.imported?.sheetId ?? sheet.id) && equal(obj(scopes[0]).visualIds, [meta?.visualId ?? v.id]);
        if (!exclusive) {
          // Split only the edited visual out of a shared parameter filter. Preserve the other scopes.
          const remaining = (d.sheets ?? []).flatMap(s => {
            const ids = (s.visuals ?? []).map(raw => Object.values(raw)[0]!.visualId).filter(id => scopeMatches(obj(group), s.sheetId, id) && !(s.sheetId === (sheet.imported?.sheetId ?? sheet.id) && id === (meta?.visualId ?? v.id)));
            return ids.length ? [{ sheetId: s.sheetId, scope: 'SELECTED_VISUALS', visualIds: ids }] : [];
          });
          if (remaining.length) obj(group).scopeConfiguration = { selectedSheets: { sheetVisualScopingConfigurations: remaining } };
          else existing.splice(existing.indexOf(group), 1);
          if (filter) existing.push(...generatedFilters(sheet, { ...v, filters: [filter] }, identifier, new Set(existing.map(g => string(obj(g).filterGroupId))), parameters));
          continue;
        }
        if (!filter) existing.splice(existing.indexOf(group), 1);
        else {
          const old = obj(Object.values(obj(list(obj(group).filters)[0]))[0]);
          const previous = before.find(f => f.columnName === binding.columnName);
          const projected = serializeFilter(filter, string(old.filterId), identifier, parameters);
          obj(group).filters = [previous?.parameterName || filter.parameterName ? projected : previous ? patch(list(obj(group).filters)[0], serializeFilter(previous, string(old.filterId), meta?.dataSets[0]?.identifier ?? identifier, parameters), projected) : projected];
        }
      }
      const added = v.filters.filter(f => !meta?.filterGroups.some(g => g.columnName === f.columnName));
      if (added.length) existing.push(...generatedFilters(sheet, { ...v, filters: added }, identifier, new Set(existing.map(g => string(obj(g).filterGroupId))), parameters));
      if (existing.length || d.filterGroups !== undefined) d.filterGroups = existing;
    }
    if ((primary || sheets.some(s => s.visuals.some(v => !v.imported || v.imported.local))) && !equal(draft.calculatedFields, origin.calculations)) {
      const added = draft.calculatedFields.filter(f => !origin.calculations.some(c => c.name === f.name));
      if (added.length) {
        let localIds = d.dataSetIdentifierDeclarations.filter(ds => ds.dataSetArn === localArn).map(ds => ds.identifier);
        if (!localIds.length && verifiedHosted) localIds = [hostedBinding!.identifier];
        if (!localIds.length) {
          if (d.dataSetIdentifierDeclarations.some(ds => ds.identifier === localIdentifier)) throw new Error(`Cannot export: ${localIdentifier} is already bound to another dataset.`);
          d.dataSetIdentifierDeclarations.push({ identifier: localIdentifier, dataSetArn: localArn }); localIds = [localIdentifier];
        }
        d.calculatedFields = [...(d.calculatedFields ?? []), ...localIds.flatMap(dataSetIdentifier => added.map(({ name, expression }) => ({ name, expression, dataSetIdentifier })))];
      }
    }
  }
  // A dataset-only import can still become an authored analysis without losing dependency members.
  if (!origin.primaryPath && (draft.sheets.some(s => s.visuals.length || s.objects?.length || s.id !== origin.emptySheetId || s.name !== 'Sheet 1') || draft.calculatedFields.length || draft.parameters.length || draft.sheets.some(s => s.controls.length) || draft.title !== origin.title || draft.description !== undefined || draft.theme !== undefined)) {
    const resource = serializeDraft({ ...draft, bundle: undefined });
    bundle.members.push({ path: `analysis/${resource.analysisId}.json`, resource });
  }
  for (const member of bundle.members) {
    const original = origin.original.members.find(m => m.path === member.path)?.resource;
    if (!original || equal(original, member.resource)) continue;
    if (Object.hasOwn(original, 'opensightRoundTrip')) {
      const extension = obj(original.opensightRoundTrip);
      if (extension.version !== 1 || !extension.originalResource || (extension.priorResources !== undefined && !Array.isArray(extension.priorResources))) throw new Error('Export blocked: reserved opensightRoundTrip extension already exists with an unsupported value.');
      const snapshot = copy(original); delete snapshot.opensightRoundTrip;
      const prior = list(extension.priorResources);
      if (!equal(snapshot, extension.originalResource) && !prior.some(r => equal(r, snapshot))) {
        member.resource.opensightRoundTrip = { ...extension, priorResources: [...copy(prior), snapshot] };
      }
    } else member.resource.opensightRoundTrip = { version: 1, originalResource: copy(original) };
  }
  summarizeQsBundle(bundle);
  return bundle;
}
export const downloadBundleBytes = (draft: AuthorDraft): Promise<Uint8Array> => assembleQsBundle(exportBundle(draft));

/** Supported all-sheet parameter filters also apply to newly authored visuals. */
export function withInheritedParameterFilters(draft: AuthorDraft, sheet: AuthorSheet, visual: AuthorVisual): AuthorVisual {
  const resource = draft.bundle?.original.members.find(m => m.path === (sheet.imported?.memberPath ?? draft.bundle?.primaryPath))?.resource;
  if (!resource || (resource.resourceType !== 'analysis' && resource.resourceType !== 'dashboard')) return visual;
  const identifiers = localIdentifiers(resource.definition, draft.bundle!.original, draft.bundle!.hostedBinding);
  const inherited = (resource.definition.filterGroups ?? []).flatMap(raw => {
    const group = obj(raw);
    if (visual.imported?.filterGroups.some(g => g.id === group.filterGroupId) || !scopeMatches(group, sheet.imported?.sheetId ?? sheet.id, visual.imported?.visualId ?? visual.id)) return [];
    const f = parameterGroup(group, sheetParameters(draft, sheet), identifiers);
    return f ? [f] : [];
  });
  return inherited.length ? { ...visual, filters: [...visual.filters, ...inherited] } : visual;
}

/** Newly added cards must not ignore read-only all-sheet filters in an imported definition. */
export function importedFilterProblem(draft: AuthorDraft, sheet: AuthorSheet, visual: AuthorVisual): string | undefined {
  const resource = draft.bundle?.original.members.find(m => m.path === (sheet.imported?.memberPath ?? draft.bundle?.primaryPath))?.resource;
  if (!resource || (resource.resourceType !== 'analysis' && resource.resourceType !== 'dashboard')) return;
  const identifiers = localIdentifiers(resource.definition, draft.bundle!.original, draft.bundle!.hostedBinding);
  const blocked = (resource.definition.filterGroups ?? []).filter(value => {
    const group = obj(value);
    return group.status !== 'DISABLED' && (!scopeResolved(group, resource.definition) || scopeMatches(group, sheet.imported?.sheetId ?? sheet.id, visual.imported?.visualId ?? visual.id) && !visual.imported?.filterGroups.some(g => g.id === group.filterGroupId) && !parameterGroup(group, sheetParameters(draft, sheet), identifiers));
  });
  if (blocked.length) return `Unsupported filter groups: ${blocked.map(g => string(obj(g).filterGroupId)).join(', ')} (display only)`;
}
