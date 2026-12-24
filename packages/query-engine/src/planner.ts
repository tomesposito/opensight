import { parseKpiOptions } from './kpi-options.js';
import { redshiftGranularity, redshiftTimestamp } from './redshift-sql.js';
import { definitionParameters, validateDefinitionControls } from './definition-parameters.js';
import { rowFilterSql } from './row-filter.js';
import { mysqlBindings, mysqlTimestamp, mysqlDateCast } from './mysql-sql.js';
import { athenaBindings, athenaTimestamp, athenaGranularity } from './athena-sql.js';
import { resolveSecurity, rowSecuritySql } from './security.js';
import { expressionChildren } from './evaluate.js';
import { functionReference, functionError } from './catalog.js';
import { validateParameters, type ParameterValue } from './parameters.js';
import { ExpressionBinder, expressionSql } from './expressions.js';
import { bindMetadata } from './metadata.js';
import { matchingAggregate, validateAggregates } from './live-performance.js';
import type { Aggregation, BoundColumn, Dimension, Measure, PlanOptions, PlanRequest, QueryPlan, RowFilter, RowExpression } from './types.js';
import { array, emptyArray, equals, fail, keys, object, quoteIdentifier, string, unique, variant } from './validation.js';
import type { ObjectValue } from './validation.js';

interface Visual { id: string; sheetId: string; kind: string; body: ObjectValue; path: string }

function visuals(raw: unknown): Visual[] {
  const sheets = array(raw, '$.analysis.Definition.Sheets');
  const sheetIds = new Set<string>();
  const visualIds = new Set<string>();
  const result: Visual[] = [];
  for (const [index, value] of sheets.entries()) {
    const path = `$.analysis.Definition.Sheets[${index}]`;
    const sheet = object(value, path);
    keys(sheet, ['SheetId', 'Name', 'ContentType', 'Visuals', 'Layouts', 'FilterControls', 'ParameterControls', 'OpenSightLayoutSettings'], path);
    const sheetId = string(sheet.SheetId, `${path}.SheetId`);
    unique(sheetIds, sheetId, `${path}.SheetId`);
    if (sheet.ContentType !== undefined) equals(sheet.ContentType, 'INTERACTIVE', `${path}.ContentType`);
    array(sheet.FilterControls ?? [], `${path}.FilterControls`);
    array(sheet.ParameterControls ?? [], `${path}.ParameterControls`);
    for (const [vi, value] of array(sheet.Visuals === undefined ? [] : sheet.Visuals, `${path}.Visuals`).entries()) {
      const vp = `${path}.Visuals[${vi}]`;
      const [kind, body] = variant(value, vp);
      const id = string(body.VisualId, `${vp}.${kind}.VisualId`);
      unique(visualIds, id, `${vp}.${kind}.VisualId`);
      result.push({ id, sheetId, kind, body, path: `${vp}.${kind}` });
    }
  }
  return result;
}

/** Resolve every scope fully, even if it ultimately excludes the requested visual. */
function applies(raw: unknown, path: string, target: Visual, all: Visual[], sheetIds: Set<string>): boolean {
  const [kind, body] = variant(raw, path);
  if (kind === 'AllSheets') {
    keys(body, [], `${path}.AllSheets`);
    return true;
  }
  if (kind !== 'SelectedSheets') fail('UNSUPPORTED_FEATURE', path, 'unresolved filter scope blocks the asset');
  const p = `${path}.SelectedSheets`;
  keys(body, ['SheetVisualScopingConfigurations'], p);
  const scopes = array(body.SheetVisualScopingConfigurations, `${p}.SheetVisualScopingConfigurations`);
  if (!scopes.length) fail('INVALID_INPUT', p, 'filter scope cannot be empty');
  let included = false;
  const seen = new Set<string>();
  for (const [index, value] of scopes.entries()) {
    const sp = `${p}.SheetVisualScopingConfigurations[${index}]`;
    const scope = object(value, sp);
    keys(scope, ['SheetId', 'Scope', 'VisualIds'], sp);
    const sheet = string(scope.SheetId, `${sp}.SheetId`);
    unique(seen, sheet, `${sp}.SheetId`);
    if (!sheetIds.has(sheet)) fail('UNRESOLVED_BINDING', `${sp}.SheetId`, 'unknown sheet in filter scope');
    if (scope.Scope === 'ALL_VISUALS') {
      if (scope.VisualIds !== undefined) fail('INVALID_INPUT', `${sp}.VisualIds`, 'unexpected explicit visual list');
      included ||= sheet === target.sheetId;
    } else if (scope.Scope === 'SELECTED_VISUALS') {
      const ids = array(scope.VisualIds, `${sp}.VisualIds`);
      if (!ids.length) fail('INVALID_INPUT', `${sp}.VisualIds`, 'visual scope cannot be empty');
      const seenIds = new Set<string>();
      for (const [i, rawId] of ids.entries()) {
        const id = string(rawId, `${sp}.VisualIds[${i}]`);
        unique(seenIds, id, `${sp}.VisualIds[${i}]`);
        if (!all.some((v) => v.id === id && v.sheetId === sheet)) {
          fail('UNRESOLVED_BINDING', `${sp}.VisualIds[${i}]`, 'visual does not resolve in this sheet');
        }
        included ||= id === target.id;
      }
    } else fail('UNSUPPORTED_FEATURE', `${sp}.Scope`, 'unknown visual scope');
  }
  return included;
}

function column(raw: unknown, path: string, binder: ExpressionBinder): string {
  const c = object(raw, path);
  keys(c, ['DataSetIdentifier', 'ColumnName'], path);
  if (c.DataSetIdentifier !== binder.dataSetIdentifier) fail('UNRESOLVED_BINDING', `${path}.DataSetIdentifier`, 'cross-dataset bindings are unsupported');
  const name = string(c.ColumnName, `${path}.ColumnName`);
  binder.bind(name, `${path}.ColumnName`);
  return name;
}

function parameterPredicate(columnName: string, rawName: unknown, operator: unknown, path: string, binder: ExpressionBinder, parameters: ReturnType<typeof validateParameters>): RowFilter {
  const name = string(rawName, `${path}.ParameterName`), p = parameters.declarations.find(p => p.name === name);
  if (!p) fail('UNRESOLVED_BINDING', path, `undeclared parameter ${name}`);
  const type = binder.bind(columnName, path).scalarType;
  if (type !== p.type) fail('TYPE_MISMATCH', path, `parameter ${name} (${p.type}) does not match ${columnName} (${type})`);
  if (!['EQUALS', 'GREATER_THAN_OR_EQUAL_TO', 'LESS_THAN_OR_EQUAL_TO', 'LESS_THAN'].includes(String(operator)) || operator !== 'EQUALS' && (p.multiple || type === 'string')) fail('TYPE_MISMATCH', path, 'range comparisons require a single number or datetime parameter');
  const values = parameters.bindings[name]!;
  return { columnName, path, scalarType: type, operator: operator as 'EQUALS' | 'GREATER_THAN_OR_EQUAL_TO' | 'LESS_THAN_OR_EQUAL_TO' | 'LESS_THAN', ...(values.length === 1 ? { value: values[0]! } : { values }) };
}

function filters(raw: unknown, target: Visual, all: Visual[], sheetIds: Set<string>, binder: ExpressionBinder, parameters: ReturnType<typeof validateParameters>): RowFilter[] {
  const result: RowFilter[] = [];
  const ids = new Set<string>();
  for (const [i, value] of array(raw === undefined ? [] : raw, '$.analysis.Definition.FilterGroups').entries()) {
    const p = `$.analysis.Definition.FilterGroups[${i}]`;
    const group = object(value, p);
    keys(group, ['FilterGroupId', 'Status', 'CrossDataset', 'ScopeConfiguration', 'Filters'], p);
    unique(ids, string(group.FilterGroupId, `${p}.FilterGroupId`), `${p}.FilterGroupId`);
    const active = applies(group.ScopeConfiguration, `${p}.ScopeConfiguration`, target, all, sheetIds);
    if (group.Status !== 'ENABLED' && group.Status !== 'DISABLED') fail('UNSUPPORTED_FEATURE', `${p}.Status`, 'filter status must be explicit');
    if (!active || group.Status === 'DISABLED') continue;
    equals(group.CrossDataset, 'SINGLE_DATASET', `${p}.CrossDataset`);
    const entries = array(group.Filters, `${p}.Filters`);
    if (entries.length !== 1) fail('UNSUPPORTED_FEATURE', `${p}.Filters`, 'exactly one filter per group is supported');
    const fp = `${p}.Filters[0]`;
    const [kind, f] = variant(entries[0], fp);
    if (kind === 'NumericEqualityFilter') {
      keys(f, ['FilterId', 'Column', 'MatchOperator', 'NullOption', 'ParameterName'], fp);
      string(f.FilterId, `${fp}.FilterId`); equals(f.MatchOperator, 'EQUALS', `${fp}.MatchOperator`); equals(f.NullOption, 'NON_NULLS_ONLY', `${fp}.NullOption`);
      const name = column(f.Column, `${fp}.Column`, binder);
      if (binder.bind(name, fp).scalarType !== 'number') fail('TYPE_MISMATCH', fp, 'Numeric filter requires a number column');
      result.push(parameterPredicate(name, f.ParameterName, 'EQUALS', fp, binder, parameters)); continue;
    }
    if (kind === 'NumericRangeFilter' || kind === 'TimeRangeFilter') {
      const date = kind === 'TimeRangeFilter', minKey = date ? 'RangeMinimumValue' : 'RangeMinimum', maxKey = date ? 'RangeMaximumValue' : 'RangeMaximum';
      keys(f, ['FilterId', 'Column', 'NullOption', minKey, maxKey, 'IncludeMinimum', 'IncludeMaximum', ...(date ? ['TimeGranularity'] : [])], fp);
      string(f.FilterId, `${fp}.FilterId`); equals(f.NullOption, 'NON_NULLS_ONLY', `${fp}.NullOption`);
      if (date && f.TimeGranularity !== undefined && !['SECOND', 'MILLISECOND'].includes(String(f.TimeGranularity))) fail('UNSUPPORTED_FEATURE', fp, 'Only exact datetime ranges are supported');
      const name = column(f.Column, `${fp}.Column`, binder);
      if (binder.bind(name, fp).scalarType !== (date ? 'datetime' : 'number')) fail('TYPE_MISMATCH', fp, 'Range filter column type does not match its variant');
      if (f[minKey] === undefined && f[maxKey] === undefined) fail('INVALID_INPUT', fp, 'A range bound is required');
      for (const [key, include, operator] of [[minKey, 'IncludeMinimum', 'GREATER_THAN_OR_EQUAL_TO'], [maxKey, 'IncludeMaximum', 'LESS_THAN_OR_EQUAL_TO']] as const) if (f[key] !== undefined) {
        const bound = object(f[key], `${fp}.${key}`); keys(bound, ['Parameter'], `${fp}.${key}`);
        if (f[include] !== true) fail('UNSUPPORTED_FEATURE', fp, 'Only inclusive parameter ranges are supported');
        result.push(parameterPredicate(name, bound.Parameter, operator, fp, binder, parameters));
      }
      continue;
    }
    equals(kind, 'CategoryFilter', fp);
    keys(f, ['FilterId', 'Column', 'Configuration'], `${fp}.${kind}`);
    string(f.FilterId, `${fp}.${kind}.FilterId`);
    const name = column(f.Column, `${fp}.${kind}.Column`, binder);
    if (binder.bind(name, fp).scalarType !== 'string') fail('TYPE_MISMATCH', fp, 'category equality requires a string column');
    const cp = `${fp}.${kind}.Configuration`;
    const [configKind, config] = variant(f.Configuration, cp);
    if (['CustomFilterConfiguration', 'CustomFilterListConfiguration', 'FilterListConfiguration'].includes(configKind) && config.ParameterName !== undefined) {
      if (config.CategoryValues !== undefined) fail('UNSUPPORTED_FEATURE', `${cp}.${configKind}.ParameterName`, 'Static values and a parameter binding cannot be combined');
      keys(config, ['MatchOperator', 'ParameterName', 'NullOption'], cp);
      equals(config.MatchOperator, 'EQUALS', `${cp}.MatchOperator`); equals(config.NullOption, 'NON_NULLS_ONLY', `${cp}.NullOption`);
      result.push(parameterPredicate(name, config.ParameterName, 'EQUALS', cp, binder, parameters)); continue;
    }
    equals(configKind, 'FilterListConfiguration', cp);
    const lp = `${cp}.${configKind}`;
    keys(config, ['MatchOperator', 'CategoryValues', 'NullOption'], lp);
    equals(config.MatchOperator, 'EQUALS', `${lp}.MatchOperator`);
    equals(config.NullOption, 'NON_NULLS_ONLY', `${lp}.NullOption`);
    const values = array(config.CategoryValues, `${lp}.CategoryValues`);
    if (!values.every((v): v is string => typeof v === 'string' && !v.includes('\0'))) {
      fail('UNSUPPORTED_FEATURE', `${lp}.CategoryValues`, 'category values must be strings without NUL');
    }
    result.push({ columnName: name, ...(values.length === 1 ? { value: values[0]! } : { values }), path: fp });
  }
  return result;
}

/**
 * Issue #257: validate a LineChartVisual's ForecastConfigurations against the
 * same contract the web compiler enforces (parseForecastConfigurations in
 * packages/web/src/compiler.ts), in the API (PascalCase) dialect. The forecast
 * itself is a rendering overlay computed from the planned time series; the
 * native plan only carries the underlying aggregation, so acceptance here is
 * validation, never execution of unvalidated properties. Returns the number
 * of configurations present.
 */
function forecastConfigurationCount(raw: unknown, path: string): number {
  if (raw === undefined) return 0;
  const entries = array(raw, path);
  for (const [i, value] of entries.entries()) {
    const p = `${path}[${i}]`;
    const entry = object(value, p);
    keys(entry, ['PeriodsForward', 'PeriodsBackward', 'PredictionInterval', 'Seasonality', 'CustomSeasonalityValue', 'UpperBoundary', 'LowerBoundary'], p);
    for (const name of ['PeriodsForward', 'PeriodsBackward'] as const) {
      const v = entry[name];
      if (v !== undefined && (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 100)) fail('INVALID_INPUT', `${p}.${name}`, 'expected an integer between 0 and 100');
    }
    if (entry.PredictionInterval !== undefined && ![80, 90, 95].includes(entry.PredictionInterval as number)) fail('INVALID_INPUT', `${p}.PredictionInterval`, 'prediction interval must be 80, 90 or 95');
    const seasonality = entry.Seasonality === undefined ? 'AUTOMATIC' : entry.Seasonality;
    if (!['AUTOMATIC', 'NONE', 'CUSTOM'].includes(seasonality as string)) fail('INVALID_INPUT', `${p}.Seasonality`, 'seasonality must be AUTOMATIC, NONE or CUSTOM');
    const custom = entry.CustomSeasonalityValue;
    if (seasonality === 'CUSTOM' && (typeof custom !== 'number' || !Number.isInteger(custom) || custom < 2 || custom > 366)) fail('INVALID_INPUT', `${p}.CustomSeasonalityValue`, 'a custom seasonality period between 2 and 366 is required');
    for (const name of ['LowerBoundary', 'UpperBoundary'] as const) {
      const v = entry[name];
      if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v))) fail('INVALID_INPUT', `${p}.${name}`, 'expected a finite number');
    }
    if (typeof entry.LowerBoundary === 'number' && typeof entry.UpperBoundary === 'number' && entry.LowerBoundary > entry.UpperBoundary) fail('INVALID_INPUT', p, 'lower boundary must not exceed upper boundary');
  }
  return entries.length;
}

/** One Insight computation field binding, reduced to its bound column and grain. */
interface InsightBoundField { fieldId: string; columnName: string; scalarType: Dimension['scalarType']; grain?: string; path: string }

function insightDimension(raw: unknown, path: string, binder: ExpressionBinder, expected: 'date' | 'category'): InsightBoundField {
  const [kind, f] = variant(raw, path);
  const fp = `${path}.${kind}`;
  const wanted = expected === 'date' ? 'DateDimensionField' : 'CategoricalDimensionField';
  if (kind !== wanted) fail('UNSUPPORTED_FEATURE', fp, `insight ${expected} binding must be a ${wanted}`);
  keys(f, expected === 'date' ? ['FieldId', 'Column', 'DateGranularity'] : ['FieldId', 'Column'], fp);
  const fieldId = string(f.FieldId, `${fp}.FieldId`);
  const name = column(f.Column, `${fp}.Column`, binder);
  const binding = binder.bind(name, fp);
  if (binding.level === 'aggregate' || binding.level === 'table') fail('TYPE_MISMATCH', fp, 'an aggregate calculation cannot be a grouping dimension');
  if (expected === 'date') {
    const grain = f.DateGranularity === undefined ? 'DAY' : string(f.DateGranularity, `${fp}.DateGranularity`);
    if (!['YEAR', 'QUARTER', 'MONTH', 'DAY'].includes(grain)) fail('UNSUPPORTED_FEATURE', `${fp}.DateGranularity`, 'unsupported date granularity');
    if (binding.scalarType !== 'datetime') fail('TYPE_MISMATCH', fp, 'insight time binding requires a datetime column');
    return { fieldId, columnName: name, scalarType: 'datetime', grain, path: fp };
  }
  if (binding.scalarType !== 'string') fail('TYPE_MISMATCH', fp, 'insight category binding requires a string column');
  return { fieldId, columnName: name, scalarType: 'string', path: fp };
}

function insightMeasure(raw: unknown, path: string, binder: ExpressionBinder): InsightBoundField {
  const [kind, f] = variant(raw, path);
  const fp = `${path}.${kind}`;
  if (kind !== 'NumericalMeasureField') fail('UNSUPPORTED_FEATURE', fp, 'insight value binding must be a NumericalMeasureField');
  keys(f, ['FieldId', 'Column', 'AggregationFunction'], fp);
  const fieldId = string(f.FieldId, `${fp}.FieldId`);
  const name = column(f.Column, `${fp}.Column`, binder);
  const aggregationObject = object(f.AggregationFunction, `${fp}.AggregationFunction`);
  keys(aggregationObject, ['SimpleNumericalAggregation'], `${fp}.AggregationFunction`);
  // The web narrative compiler (normalizeInsight) accepts only explicit SUM
  // value bindings; the secured planning path holds the same line.
  if (aggregationObject.SimpleNumericalAggregation !== 'SUM') fail('UNSUPPORTED_FEATURE', `${fp}.AggregationFunction`, 'insight computations require an explicit SUM value binding');
  if (binder.bind(name, fp).scalarType !== 'number') fail('TYPE_MISMATCH', fp, 'insight value binding requires a numeric column');
  return { fieldId, columnName: name, scalarType: 'number', path: fp };
}

/**
 * Issue #257 (Insight half): derive an InsightVisual's dimensions and
 * measures from its InsightConfiguration computations — the planner has no
 * field wells for this kind, the computations own the fields (the web
 * compiler's insightWells projection works the same way). Validation mirrors
 * the bundle-parser insight validation plus the web compiler's binding rules:
 * forecast properties share the chart forecast contract, movers bind
 * category+time and cannot combine with other computations, forecast,
 * period-to-date, period-over-period, growth-rate and anomaly need a
 * date dimension, metric comparison binds two required, distinct SUM
 * measures (from and target) against a generic date-or-category
 * dimension, the whole collection derives at most two distinct measures
 * (the narrative compiler's cardinality rule, enforced here before
 * querying — issue #321), and a uniqueValues-only insight
 * carries a plan-only COUNT measure (the author-query treatment) that the
 * narrative compiler discards. TotalAggregation binds only its SUM
 * measure and derives no dimension — the web flow takes the grouping
 * dimension from the visual's category well, which this planner does not
 * have — so a collection containing it must derive its single dimension
 * from a sibling computation, and a total-only collection fails the
 * exactly-one-dimension rule. Everything unvalidated fails closed.
 */
function insightFieldWells(visual: Visual, binder: ExpressionBinder, columns: readonly BoundColumn[]): { dimensions: Dimension[]; measures: Measure[] } {
  const { path, body } = visual;
  const cp = `${path}.InsightConfiguration`;
  const config = object(body.InsightConfiguration, cp);
  keys(config, ['Computations'], cp);
  const entries = array(config.Computations, `${cp}.Computations`);
  if (!entries.length || entries.length > 100) fail('INVALID_INPUT', `${cp}.Computations`, 'expected between 1 and 100 computations');
  const fieldIds = new Set<string>();
  const outputs = new Set<string>();
  const outputName = (fieldId: string, grain: string | undefined, p: string) => {
    unique(fieldIds, fieldId, `${p}.FieldId`);
    const alias = grain ? grain.toLowerCase() : fieldId;
    unique(outputs, alias, p);
    return alias;
  };
  const dimensionsById = new Map<string, Dimension>();
  const measuresById = new Map<string, Measure>();
  const addDimension = (bound: InsightBoundField): Dimension => {
    const existing = dimensionsById.get(bound.fieldId);
    if (existing) {
      if (existing.columnName !== bound.columnName || existing.granularity !== bound.grain) fail('UNRESOLVED_BINDING', bound.path, `field ${bound.fieldId} is bound inconsistently across computations`);
      return existing;
    }
    const dimension: Dimension = { fieldId: bound.fieldId, outputName: outputName(bound.fieldId, bound.grain, bound.path), columnName: bound.columnName,
      ...(bound.grain ? { granularity: bound.grain as NonNullable<Dimension['granularity']> } : {}), scalarType: bound.scalarType, path: bound.path };
    dimensionsById.set(bound.fieldId, dimension);
    return dimension;
  };
  const addMeasure = (bound: InsightBoundField): Measure => {
    const existing = measuresById.get(bound.fieldId);
    if (existing) {
      if (existing.columnName !== bound.columnName) fail('UNRESOLVED_BINDING', bound.path, `field ${bound.fieldId} is bound inconsistently across computations`);
      return existing;
    }
    const measure: Measure = { fieldId: bound.fieldId, outputName: outputName(bound.fieldId, undefined, bound.path), columnName: bound.columnName, aggregation: 'SUM', path: bound.path };
    measuresById.set(bound.fieldId, measure);
    return measure;
  };
  const computationIds = new Set<string>();
  const categoryIds = new Set<string>();
  const timeIds = new Set<string>();
  const kinds: string[] = [];
  for (const [i, value] of entries.entries()) {
    const ep = `${cp}.Computations[${i}]`;
    const [kind, c] = variant(value, ep);
    const kp = `${ep}.${kind}`;
    if (!['Forecast', 'PeriodToDate', 'UniqueValues', 'TopBottomMovers', 'Anomaly', 'MaximumMinimum', 'TopBottomRanked', 'PeriodOverPeriod', 'GrowthRate', 'MetricComparison', 'TotalAggregation'].includes(kind)) {
      fail('UNSUPPORTED_FEATURE', kp, 'insight computation is not executable in the native planning slice');
    }
    kinds.push(kind);
    const id = c.ComputationId;
    if (typeof id !== 'string' || !/^[\w-]{1,512}$/.test(id)) fail('INVALID_INPUT', `${kp}.ComputationId`, 'a computationId is required');
    unique(computationIds, id, `${kp}.ComputationId`);
    if (c.Name !== undefined && typeof c.Name !== 'string') fail('INVALID_INPUT', `${kp}.Name`, 'name must be a string');
    if (kind === 'Forecast' || kind === 'PeriodToDate' || kind === 'Anomaly') {
      keys(c, ['ComputationId', 'Name', 'Time', 'Value', kind === 'Forecast' ? 'ForecastProperties' : kind === 'PeriodToDate' ? 'PeriodTimeGranularity' : 'AnomalyDetection'], kp);
      if (kind === 'Forecast' && c.ForecastProperties !== undefined) forecastConfigurationCount([c.ForecastProperties], `${kp}.ForecastProperties`);
      if (kind === 'PeriodToDate' && c.PeriodTimeGranularity !== undefined && !['DAY', 'MONTH', 'QUARTER', 'YEAR'].includes(c.PeriodTimeGranularity as string)) fail('INVALID_INPUT', `${kp}.PeriodTimeGranularity`, 'periodTimeGranularity must be DAY, MONTH, QUARTER or YEAR');
      if (kind === 'Anomaly' && c.AnomalyDetection !== undefined) {
        const p = `${kp}.AnomalyDetection`, detection = object(c.AnomalyDetection, p);
        keys(detection, ['Direction', 'MinSensitivityPercentage'], p);
        if (detection.Direction !== undefined && !['HIGHER', 'LOWER', 'BOTH'].includes(detection.Direction as string)) fail('INVALID_INPUT', `${p}.Direction`, 'direction must be HIGHER, LOWER or BOTH');
        const percentage = detection.MinSensitivityPercentage;
        if (percentage !== undefined && (typeof percentage !== 'number' || !Number.isFinite(percentage) || percentage < 0 || percentage > 100)) fail('INVALID_INPUT', `${p}.MinSensitivityPercentage`, 'minSensitivityPercentage must be a finite number between 0 and 100');
      }
      if (c.Time !== undefined) timeIds.add(addDimension(insightDimension(c.Time, `${kp}.Time`, binder, 'date')).fieldId);
      if (c.Value !== undefined) addMeasure(insightMeasure(c.Value, `${kp}.Value`, binder));
    } else if (kind === 'PeriodOverPeriod' || kind === 'GrowthRate') {
      keys(c, kind === 'GrowthRate' ? ['ComputationId', 'Name', 'Time', 'Value', 'PeriodSize'] : ['ComputationId', 'Name', 'Time', 'Value'], kp);
      // GrowthRate's own PeriodSize: the web narrative compiler supports
      // only the latest period versus the previous period (PeriodSize 2);
      // any other value fails closed, as an omitted PeriodSize means the
      // same comparison. PeriodOverPeriod has no PeriodSize — it stays an
      // unknown key there.
      if (kind === 'GrowthRate' && c.PeriodSize !== undefined && c.PeriodSize !== 2) fail('UNSUPPORTED_FEATURE', `${kp}.PeriodSize`, 'only PeriodSize 2 (latest period versus previous period) is supported');
      if (c.Time !== undefined) timeIds.add(addDimension(insightDimension(c.Time, `${kp}.Time`, binder, 'date')).fieldId);
      if (c.Value !== undefined) addMeasure(insightMeasure(c.Value, `${kp}.Value`, binder));
    } else if (kind === 'UniqueValues') {
      keys(c, ['ComputationId', 'Name', 'Category'], kp);
      if (c.Category !== undefined) categoryIds.add(addDimension(insightDimension(c.Category, `${kp}.Category`, binder, 'category')).fieldId);
    } else if (kind === 'MaximumMinimum') {
      keys(c, ['ComputationId', 'Name', 'Time', 'Value', 'Type'], kp);
      if (c.Type !== 'MAXIMUM' && c.Type !== 'MINIMUM') fail('INVALID_INPUT', `${kp}.Type`, 'type must be MAXIMUM or MINIMUM');
      if (c.Time !== undefined) {
        // QuickSight types Time as a generic dimension field and the web
        // narrative resolves category ?? time against the insight's single
        // dimension, so a date or a category binding is admitted, dispatched
        // on the variant; any other variant fails closed in insightDimension.
        // Unlike forecast/period-to-date/period-over-period/anomaly, the narrative picks the
        // highest/lowest group of whatever dimension is bound, so no date
        // dimension is required.
        const [timeKind] = variant(c.Time, `${kp}.Time`);
        addDimension(insightDimension(c.Time, `${kp}.Time`, binder, timeKind === 'DateDimensionField' ? 'date' : 'category'));
      }
      if (c.Value !== undefined) addMeasure(insightMeasure(c.Value, `${kp}.Value`, binder));
    } else if (kind === 'TopBottomRanked') {
      keys(c, ['ComputationId', 'Name', 'Category', 'Value', 'Type', 'ResultSize'], kp);
      if (c.Type !== 'TOP' && c.Type !== 'BOTTOM') fail('INVALID_INPUT', `${kp}.Type`, 'type must be TOP or BOTTOM');
      if (c.ResultSize !== undefined && (typeof c.ResultSize !== 'number' || !Number.isInteger(c.ResultSize) || c.ResultSize < 1 || c.ResultSize > 20)) fail('INVALID_INPUT', `${kp}.ResultSize`, 'resultSize must be an integer between 1 and 20');
      if (c.Category !== undefined) {
        // QuickSight types Category as a generic dimension field and the web
        // narrative resolves category ?? time against the insight's single
        // dimension, so a category or a date binding is admitted, dispatched
        // on the variant; any other variant fails closed in insightDimension.
        // Unlike forecast/period-to-date/period-over-period/anomaly, the narrative ranks the
        // groups of whatever dimension is bound, so no date dimension is
        // required.
        const [categoryKind] = variant(c.Category, `${kp}.Category`);
        addDimension(insightDimension(c.Category, `${kp}.Category`, binder, categoryKind === 'DateDimensionField' ? 'date' : 'category'));
      }
      if (c.Value !== undefined) addMeasure(insightMeasure(c.Value, `${kp}.Value`, binder));
    } else if (kind === 'MetricComparison') {
      keys(c, ['ComputationId', 'Name', 'Time', 'FromValue', 'TargetValue'], kp);
      if (c.Time !== undefined) {
        // QuickSight types Time as a generic dimension field and the web
        // narrative resolves it against the insight's single dimension, so
        // a date or a category binding is admitted, dispatched on the
        // variant; any other variant fails closed in insightDimension.
        // Unlike the period computations, the narrative sums both measures
        // over all rows, so no date dimension is required.
        const [timeKind] = variant(c.Time, `${kp}.Time`);
        addDimension(insightDimension(c.Time, `${kp}.Time`, binder, timeKind === 'DateDimensionField' ? 'date' : 'category'));
      }
      // The web compiler resolves an omitted from/target binding
      // positionally (measure index 0 / target index 1), but this planner
      // derives measures by field identity, not position — an omitted
      // binding has no identity whose distinctness can be checked — so
      // both bindings are required here, and they must be distinct.
      if (c.FromValue === undefined) fail('INVALID_INPUT', `${kp}.FromValue`, 'metric comparison requires a from value binding');
      if (c.TargetValue === undefined) fail('INVALID_INPUT', `${kp}.TargetValue`, 'metric comparison requires a target value binding');
      const from = insightMeasure(c.FromValue, `${kp}.FromValue`, binder);
      addMeasure(from);
      const target = insightMeasure(c.TargetValue, `${kp}.TargetValue`, binder);
      addMeasure(target);
      if (from.fieldId === target.fieldId) fail('INVALID_INPUT', `${kp}.TargetValue`, 'metric comparison requires two distinct bound measures');
    } else if (kind === 'TotalAggregation') {
      keys(c, ['ComputationId', 'Name', 'Value'], kp);
      // TotalAggregation binds only a measure and derives no dimension:
      // in the web flow the grouping dimension comes from the visual's
      // category well, but this planner has no wells — the computations
      // own the fields — so the collection's single dimension must come
      // from a sibling computation, and a total-only collection fails
      // the exactly-one-dimension rule below (the contract decision in
      // docs/parity-insight-total-aggregation-planner.md). Value may be
      // omitted when a companion derives the measure, like the other
      // kinds' bindings.
      if (c.Value !== undefined) addMeasure(insightMeasure(c.Value, `${kp}.Value`, binder));
    } else {
      keys(c, ['ComputationId', 'Name', 'Time', 'Category', 'Value', 'MoverSize', 'SortOrder', 'Type'], kp);
      if (c.Type !== 'TOP' && c.Type !== 'BOTTOM') fail('INVALID_INPUT', `${kp}.Type`, 'type must be TOP or BOTTOM');
      if (c.MoverSize !== undefined && (typeof c.MoverSize !== 'number' || !Number.isInteger(c.MoverSize) || c.MoverSize < 1 || c.MoverSize > 20)) fail('INVALID_INPUT', `${kp}.MoverSize`, 'moverSize must be an integer between 1 and 20');
      if (c.SortOrder !== undefined && c.SortOrder !== 'PERCENT_DIFFERENCE' && c.SortOrder !== 'ABSOLUTE_DIFFERENCE') fail('INVALID_INPUT', `${kp}.SortOrder`, 'sortOrder must be PERCENT_DIFFERENCE or ABSOLUTE_DIFFERENCE');
      if (c.Category !== undefined) categoryIds.add(addDimension(insightDimension(c.Category, `${kp}.Category`, binder, 'category')).fieldId);
      if (c.Time !== undefined) timeIds.add(addDimension(insightDimension(c.Time, `${kp}.Time`, binder, 'date')).fieldId);
      if (c.Value !== undefined) addMeasure(insightMeasure(c.Value, `${kp}.Value`, binder));
    }
  }
  const movers = kinds.filter(k => k === 'TopBottomMovers').length;
  let dimensions: Dimension[];
  if (movers) {
    if (movers !== kinds.length) fail('UNSUPPORTED_FEATURE', cp, 'topBottomMovers computations cannot be combined with other computations');
    if (categoryIds.size !== 1 || timeIds.size !== 1) fail('INVALID_INPUT', cp, 'movers computations require exactly one category field and one time field');
    const category = dimensionsById.get([...categoryIds][0]!)!;
    const time = dimensionsById.get([...timeIds][0]!)!;
    if (category === time) fail('UNRESOLVED_BINDING', cp, 'movers category and time must bind distinct fields');
    dimensions = [category, time];
  } else {
    if (dimensionsById.size !== 1) fail('INVALID_INPUT', cp, 'insight computations must derive exactly one dimension');
    dimensions = [...dimensionsById.values()];
    if (kinds.some(kind => ['Forecast', 'PeriodToDate', 'Anomaly', 'PeriodOverPeriod', 'GrowthRate'].includes(kind)) && dimensions[0]!.granularity === undefined) {
      fail('UNSUPPORTED_FEATURE', cp, 'forecast, period-to-date, period-over-period, growth-rate and anomaly computations require a date dimension');
    }
  }
  const measures = [...measuresById.values()];
  // The web narrative compiler (normalizeInsight) accepts at most two
  // distinct measures for the whole collection — one, or two for comparison —
  // so a collection deriving three or more must fail here, before querying,
  // instead of planning successfully and being rejected by its consumer
  // (issue #321). Per-computation checks cannot see this: the bound is on
  // the distinct measures across every computation combined.
  if (measures.length > 2) fail('INVALID_INPUT', cp, 'insight computations must derive at most two distinct measures (one, or two for comparison)');
  if (!measures.length) {
    if (!kinds.every(k => k === 'UniqueValues')) fail('INVALID_INPUT', cp, 'at least one value binding is required unless every computation is uniqueValues');
    // A uniqueValues-only insight binds no measure; carry a COUNT like the
    // web author query does — the narrative compiler discards it. Binding it
    // through the binder keeps a denied carrier column fail-closed (#180).
    const carrierName = columns.find(c => c.scalarType === 'number')?.name ?? dimensions[0]!.columnName;
    binder.bind(carrierName, cp);
    measures.push({ fieldId: '__unique_count', outputName: outputName('__unique_count', undefined, cp), columnName: carrierName, aggregation: 'COUNT', path: cp });
  }
  return { dimensions, measures };
}

const wellKinds: Record<string, string> = {
  BarChartVisual: 'BarChartAggregatedFieldWells', LineChartVisual: 'LineChartAggregatedFieldWells',
  TableVisual: 'TableAggregatedFieldWells', PieChartVisual: 'PieChartAggregatedFieldWells', KPIVisual: '',
};
function fieldWells(visual: Visual, binder: ExpressionBinder, columns: readonly BoundColumn[]): { dimensions: Dimension[]; measures: Measure[] } {
  const { path, body, kind } = visual;
  const insight = kind === 'InsightVisual';
  if (!insight && !Object.hasOwn(wellKinds, kind)) fail('UNSUPPORTED_FEATURE', path, 'unsupported visual kind');
  keys(body, ['VisualId', 'Title', 'Subtitle', insight ? 'InsightConfiguration' : 'ChartConfiguration', 'Actions',
    'OpenSightPalette', 'OpenSightFormatting', 'OpenSightReferenceLines', 'OpenSightO'], path);
  // AI Assistant revision metadata is opaque to execution. The authoring compiler validates its contents.
  if (Object.hasOwn(body, 'OpenSightO')) object(body.OpenSightO, `${path}.OpenSightO`);
  emptyArray(body.Actions, `${path}.Actions`);
  if (insight) return insightFieldWells(visual, binder, columns);
  const cp = `${path}.ChartConfiguration`;
  const config = object(body.ChartConfiguration, cp);
  // These properties affect rendering only; query-affecting properties still fail closed.
  // ForecastConfigurations and the line Type are line-family only (issue #257):
  // on any other visual kind they remain unrecognized and fail closed above.
  const lineFamily = kind === 'LineChartVisual';
  const categoryChart = kind === 'BarChartVisual' || lineFamily || kind === 'PieChartVisual';
  keys(config, ['FieldWells', 'Legend', 'DataLabels', 'Tooltip', 'Orientation', 'BarsArrangement', 'DonutOptions', 'TotalOptions', 'OpenSightSubtotalOptions', ...(lineFamily ? ['ForecastConfigurations', 'Type'] : []), ...(categoryChart || kind === 'TableVisual' ? ['SortConfiguration'] : []), ...(kind === 'KPIVisual' ? ['SortConfiguration', 'KPIOptions'] : [])], cp);
  if (lineFamily && config.Type !== undefined && !['LINE', 'AREA', 'STACKED_AREA'].includes(config.Type as string)) fail('UNSUPPORTED_FEATURE', `${cp}.Type`, 'line chart type must be LINE, AREA or STACKED_AREA');
  const forecastCount = lineFamily ? forecastConfigurationCount(config.ForecastConfigurations, `${cp}.ForecastConfigurations`) : 0;
  let wp = `${cp}.FieldWells`;
  let wells = object(config.FieldWells, wp);
  const expectedKind = kind === 'KPIVisual' && Object.hasOwn(wells, 'KPIFieldWells') ? 'KPIFieldWells' : wellKinds[kind];
  if (expectedKind) {
    const [wellKind, wellBody] = variant(wells, wp);
    equals(wellKind, expectedKind, wp);
    wells = wellBody;
    wp += `.${wellKind}`;
  }
  const dimKey = kind === 'KPIVisual' ? 'TrendGroups' : kind === 'TableVisual' ? 'GroupBy' : 'Category';
  keys(wells, kind === 'KPIVisual' ? ['Values', 'TrendGroups', 'TargetValues'] : [dimKey, 'Values'], wp);

  const ids = new Set<string>();
  const outputs = new Set<string>();
  // Field IDs are stable output names; one month dimension keeps the fixture's 'month' alias.
  const outputName = (fieldId: string, grain: string | undefined, path: string) => {
    unique(ids, fieldId, `${path}.FieldId`);
    const alias = grain ? grain.toLowerCase() : fieldId;
    unique(outputs, alias, path);
    return alias;
  };
  const dimensions: Dimension[] = array(wells[dimKey] === undefined ? [] : wells[dimKey], `${wp}.${dimKey}`).map((value, i) => {
    const p = `${wp}.${dimKey}[${i}]`;
    const [kind, f] = variant(value, p);
    const fp = `${p}.${kind}`;
    if (kind !== 'CategoricalDimensionField' && kind !== 'DateDimensionField') fail('UNSUPPORTED_FEATURE', fp, 'unsupported dimension kind');
    keys(f, kind === 'DateDimensionField' ? ['FieldId', 'Column', 'DateGranularity'] : ['FieldId', 'Column'], fp);
    const fieldId = string(f.FieldId, `${fp}.FieldId`);
    const name = column(f.Column, `${fp}.Column`, binder);
    const binding = binder.bind(name, fp), type = binding.scalarType;
    if (binding.level === 'aggregate' || binding.level === 'table') fail('TYPE_MISMATCH', fp, 'an aggregate calculation cannot be a grouping dimension');
    const month = kind === 'DateDimensionField';
    const grain = month ? string(visual.kind === 'KPIVisual' ? f.DateGranularity ?? 'DAY' : f.DateGranularity, `${fp}.DateGranularity`) : undefined;
    if (grain && !['YEAR', 'QUARTER', 'MONTH', 'DAY'].includes(grain)) fail('UNSUPPORTED_FEATURE', `${fp}.DateGranularity`, 'unsupported date granularity');
    if (type !== (month ? 'datetime' : 'string')) fail('TYPE_MISMATCH', fp, 'dimension type does not match column type');
    return { fieldId, outputName: outputName(fieldId, grain, fp), columnName: name,
      ...(month ? { granularity: grain as NonNullable<Dimension['granularity']> } : {}), scalarType: type, path: fp };
  });
  const values = array(wells.Values, `${wp}.Values`);
  const targets = kind === 'KPIVisual' && wells.TargetValues !== undefined ? array(wells.TargetValues, `${wp}.TargetValues`) : [];
  if (targets.length > 1) fail('UNSUPPORTED_FEATURE', `${wp}.TargetValues`, 'KPI supports exactly one target measure');
  const measures: Measure[] = [...values.map((value, i) => ({ value, p: `${wp}.Values[${i}]`, target: false })),
    ...targets.map((value, i) => ({ value, p: `${wp}.TargetValues[${i}]`, target: true }))].map(({ value, p, target }) => {
    const [kind, f] = variant(value, p);
    equals(kind, 'NumericalMeasureField', p);
    const fp = `${p}.${kind}`;
    keys(f, ['FieldId', 'Column', 'AggregationFunction'], fp);
    const fieldId = string(f.FieldId, `${fp}.FieldId`);
    const name = column(f.Column, `${fp}.Column`, binder);
    const aggregationObject = object(f.AggregationFunction, `${fp}.AggregationFunction`);
    keys(aggregationObject, ['SimpleNumericalAggregation'], `${fp}.AggregationFunction`);
    const aggregationValue = aggregationObject.SimpleNumericalAggregation;
    if (typeof aggregationValue !== 'string' ||
        !['SUM', 'AVG', 'COUNT', 'MIN', 'MAX', 'DISTINCT_COUNT'].includes(aggregationValue)) {
      fail('UNSUPPORTED_FEATURE', `${fp}.AggregationFunction`, 'expected explicit SUM, AVG, COUNT, MIN, MAX or DISTINCT_COUNT');
    }
    if (target && aggregationValue !== 'SUM' && !name.startsWith('__metric_')) fail('UNSUPPORTED_FEATURE', `${fp}.AggregationFunction`, 'only explicit SUM result bindings are supported');
    // DISTINCT_COUNT counts distinct values of any scalar type; the other
    // aggregations are numeric-only.
    if (aggregationValue !== 'DISTINCT_COUNT' && binder.bind(name, fp).scalarType !== 'number') fail('TYPE_MISMATCH', fp, 'numerical measure requires a numeric column');
    return { fieldId, outputName: outputName(fieldId, undefined, fp), columnName: name,
      aggregation: aggregationValue as Aggregation, path: fp };
  });
  if (!values.length) fail('INVALID_INPUT', `${wp}.Values`, 'at least one explicit measure is required');
  // Issue #319: the web compiler (packages/web/src/compiler.ts) accepts only
  // explicit SUM measure bindings, plus non-SUM aggregations on governed
  // metric bindings (__metric_ columns). A native plan that executes for a
  // definition the renderer rejects fails later at compile or export, so
  // sort/limit admission validates the field wells against the same
  // capability contract before the plan is built. Definitions without a
  // sort/limit admission keep the planner's wider native allowances.
  const assertRendererCompatibleMeasures = () => {
    for (const m of measures) {
      if (m.aggregation !== 'SUM' && !(m.columnName.startsWith('__metric_') && ['AVG', 'COUNT', 'MIN', 'MAX', 'DISTINCT_COUNT'].includes(m.aggregation))) {
        fail('UNSUPPORTED_FEATURE', `${m.path}.AggregationFunction`, 'only explicit SUM result bindings are supported');
      }
    }
  };
  if (categoryChart && config.SortConfiguration !== undefined) {
    const sp = `${cp}.SortConfiguration`, sort = object(config.SortConfiguration, sp);
    // Preserve the existing whole-block rejection path for unsupported category-chart sorts.
    if (Object.keys(sort).some(key => key !== 'CategorySort' && key !== 'CategoryItemsLimit')) fail('UNSUPPORTED_FEATURE', sp, 'unrecognized execution property');
    if (sort.CategoryItemsLimit !== undefined) {
      // CategoryItemsLimit validates consumer limiting only; query fields and aggregations stay unchanged.
      const lp = `${sp}.CategoryItemsLimit`, limit = object(sort.CategoryItemsLimit, lp);
      keys(limit, ['ItemsLimit', 'OtherCategories'], lp);
      if (limit.ItemsLimit !== undefined && (!Number.isInteger(limit.ItemsLimit) || (limit.ItemsLimit as number) < 1 || (limit.ItemsLimit as number) > 100)) {
        fail('INVALID_INPUT', `${lp}.ItemsLimit`, 'category items limit must be an integer between 1 and 100');
      }
      if (limit.OtherCategories !== undefined && limit.OtherCategories !== 'INCLUDE' && limit.OtherCategories !== 'EXCLUDE') {
        fail('INVALID_INPUT', `${lp}.OtherCategories`, 'category items limit OtherCategories must be INCLUDE or EXCLUDE');
      }
    }
    if (sort.CategorySort !== undefined) {
      const entries = array(sort.CategorySort, `${sp}.CategorySort`);
      if (entries.length !== 1) fail('INVALID_INPUT', sp, 'expected exactly one category sort');
      const wrapper = object(entries[0], sp);
      keys(wrapper, ['FieldSort', 'AggregationSort'], sp);
      if (Object.keys(wrapper).length !== 1) fail('INVALID_INPUT', sp, 'expected exactly one FieldSort or AggregationSort');
      const aggregationSort = Object.hasOwn(wrapper, 'AggregationSort');
      const variant = aggregationSort ? 'AggregationSort' : 'FieldSort';
      const vp = `${sp}.CategorySort[0].${variant}`, entry = object(wrapper[variant], vp);
      keys(entry, aggregationSort ? ['FieldId', 'Direction', 'Column', 'AggregationFunction'] : ['FieldId', 'Direction'], vp);
      const fieldId = string(entry.FieldId, `${vp}.FieldId`);
      if (aggregationSort) {
        if (!dimensions.length || fieldId !== dimensions[0]!.fieldId) fail('INVALID_INPUT', sp, 'category sort must reference the bound category dimension');
      } else if (!dimensions.some(d => d.fieldId === fieldId) && !measures.some(m => m.fieldId === fieldId)) {
        // Issue #320: the category editor's 'By field' selector offers bound
        // measures alongside the category dimension, and the web compiler
        // admits any bound field — native FieldSort admission matches it.
        // AggregationSort above keeps the category-dimension requirement.
        fail('INVALID_INPUT', sp, 'category sort must reference a bound dimension or measure');
      }
      if (entry.Direction !== undefined && entry.Direction !== 'ASC' && entry.Direction !== 'DESC') fail('INVALID_INPUT', sp, 'invalid category sort direction');
      if (aggregationSort) {
        const name = column(entry.Column, `${vp}.Column`, binder);
        if (!measures.some(m => m.columnName === name)) fail('INVALID_INPUT', `${vp}.Column`, 'aggregation sort column must identify a bound measure');
        const fp = `${vp}.AggregationFunction`, aggregation = object(entry.AggregationFunction, fp);
        keys(aggregation, ['NumericalAggregationFunction'], fp);
        const np = `${fp}.NumericalAggregationFunction`, numerical = object(aggregation.NumericalAggregationFunction, np);
        keys(numerical, ['SimpleNumericalAggregation'], np);
        const value = string(numerical.SimpleNumericalAggregation, `${np}.SimpleNumericalAggregation`);
        if (!['SUM', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'DISTINCT_COUNT'].includes(value)) fail('UNSUPPORTED_FEATURE', `${np}.SimpleNumericalAggregation`, 'expected SUM, AVERAGE, MIN, MAX, COUNT or DISTINCT_COUNT');
      }
      // Both variants validate consumer ordering only; query fields and aggregations stay unchanged.
    }
    if (sort.CategorySort !== undefined || sort.CategoryItemsLimit !== undefined) {
      // Issue #319: admission is the execution gate — the wells themselves
      // must be renderer-compatible (see assertRendererCompatibleMeasures),
      // and the compiler's well-shape limits hold: exactly one category
      // dimension for category charts, exactly one measure for pie.
      assertRendererCompatibleMeasures();
      if (dimensions.length !== 1) fail('UNSUPPORTED_FEATURE', wp, 'category charts support exactly one category dimension');
      if (kind === 'PieChartVisual' && values.length !== 1) fail('UNSUPPORTED_FEATURE', `${wp}.Values`, 'pie supports exactly one measure');
    }
  }
  if (kind === 'TableVisual' && config.SortConfiguration !== undefined) {
    const sp = `${cp}.SortConfiguration`, sort = object(config.SortConfiguration, sp);
    // Preserve the whole-block rejection for every other table sort configuration key.
    if (Object.keys(sort).some(key => key !== 'RowSort')) fail('UNSUPPORTED_FEATURE', sp, 'unrecognized execution property');
    if (sort.RowSort !== undefined) {
      const entries = array(sort.RowSort, `${sp}.RowSort`);
      if (entries.length > 1) fail('INVALID_INPUT', sp, 'expected zero or one row sort');
      if (entries.length) {
        const wrapper = object(entries[0], sp);
        if (Object.keys(wrapper).length !== 1 || !Object.hasOwn(wrapper, 'FieldSort') && !Object.hasOwn(wrapper, 'AggregationSort')) {
          fail('INVALID_INPUT', sp, 'expected exactly one FieldSort');
        }
        if (Object.hasOwn(wrapper, 'AggregationSort')) fail('UNSUPPORTED_FEATURE', `${sp}.RowSort[0].AggregationSort`, 'aggregation sort is unsupported for table');
        const fp = `${sp}.RowSort[0].FieldSort`, entry = object(wrapper.FieldSort, fp);
        keys(entry, ['FieldId', 'Direction'], fp);
        const fieldId = string(entry.FieldId, `${fp}.FieldId`);
        if (!dimensions.some(d => d.fieldId === fieldId) && !measures.some(m => m.fieldId === fieldId)) fail('INVALID_INPUT', sp, 'row sort must reference a bound dimension or measure');
        if (entry.Direction !== undefined && entry.Direction !== 'ASC' && entry.Direction !== 'DESC') fail('INVALID_INPUT', sp, 'invalid row sort direction');
        // RowSort validates consumer ordering only; the complete query plan stays unchanged.
        // Issue #319: like the category admissions, a RowSort admission is
        // an execution gate — the measure wells must be renderer-compatible
        // (SUM or governed metric bindings).
        assertRendererCompatibleMeasures();
        // Issue #366: the renderer requires at least one table dimension
        // (web compiler: table/pivot need dimensions.length >= 1), so a
        // measure-only table admitted on its measure sort target would
        // execute work the requested visual cannot display. Apply the
        // same dimension requirement at this admission gate.
        if (!dimensions.length) fail('UNSUPPORTED_FEATURE', wp, 'table requires at least one dimension');
      }
    }
  }
  if (kind === 'KPIVisual') {
    if (config.KPIOptions !== undefined) parseKpiOptions(config.KPIOptions, true, `${cp}.KPIOptions`, (path, message) => fail('UNSUPPORTED_FEATURE', path, message));
    if (dimensions.length > 1) fail('UNSUPPORTED_FEATURE', wp, 'KPI supports exactly one trend dimension');
    if (dimensions.length && (values.length !== 1 || measures.some(m => m.aggregation !== 'SUM'))) fail('UNSUPPORTED_FEATURE', wp, 'trended KPI requires one SUM measure and an explicit SUM target binding');
    if (config.SortConfiguration !== undefined) {
      const sp = `${cp}.SortConfiguration`, sort = object(config.SortConfiguration, sp);
      keys(sort, ['TrendGroupSort'], sp);
      if (sort.TrendGroupSort !== undefined) {
        const entries = array(sort.TrendGroupSort, `${sp}.TrendGroupSort`);
        if (entries.length !== 1) fail('INVALID_INPUT', sp, 'expected exactly one trend group sort');
        const wrapper = object(entries[0], sp);
        keys(wrapper, ['FieldSort', 'AggregationSort'], sp);
        if (Object.keys(wrapper).length !== 1) fail('INVALID_INPUT', sp, 'expected exactly one FieldSort or AggregationSort');
        if (Object.hasOwn(wrapper, 'AggregationSort')) {
          const ap = `${sp}.TrendGroupSort[0].AggregationSort`, aggregate = object(wrapper.AggregationSort, ap);
          keys(aggregate, ['FieldId', 'Direction', 'Column', 'AggregationFunction'], ap);
          const fieldId = string(aggregate.FieldId, `${ap}.FieldId`);
          if (!dimensions.length || fieldId !== dimensions[0]!.fieldId) fail('INVALID_INPUT', sp, 'trend group sort must reference the bound trend dimension');
          if (aggregate.Direction !== undefined && aggregate.Direction !== 'ASC' && aggregate.Direction !== 'DESC') fail('INVALID_INPUT', sp, 'invalid trend sort direction');
          const name = column(aggregate.Column, `${ap}.Column`, binder);
          if (!measures.slice(0, values.length).some(m => m.columnName === name)) fail('INVALID_INPUT', `${ap}.Column`, 'aggregation sort column must identify a bound primary measure');
          const fp = `${ap}.AggregationFunction`, aggregation = object(aggregate.AggregationFunction, fp);
          keys(aggregation, ['NumericalAggregationFunction'], fp);
          const np = `${fp}.NumericalAggregationFunction`, numerical = object(aggregation.NumericalAggregationFunction, np);
          keys(numerical, ['SimpleNumericalAggregation'], np);
          const value = string(numerical.SimpleNumericalAggregation, `${np}.SimpleNumericalAggregation`);
          if (!['SUM', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'DISTINCT_COUNT'].includes(value)) fail('UNSUPPORTED_FEATURE', `${np}.SimpleNumericalAggregation`, 'expected SUM, AVERAGE, MIN, MAX, COUNT or DISTINCT_COUNT');
          // Like FieldSort, this validates consumer ordering without changing the query plan.
        } else {
          const fs = object(wrapper.FieldSort, sp);
          keys(fs, ['FieldId', 'Direction'], sp);
          if (!dimensions.length || fs.FieldId !== dimensions[0]!.fieldId) fail('INVALID_INPUT', sp, 'trend group sort must reference the bound trend dimension');
          if (fs.Direction !== undefined && fs.Direction !== 'ASC' && fs.Direction !== 'DESC') fail('INVALID_INPUT', sp, 'invalid trend sort direction');
        }
      }
    }
  }

  // A forecast is computed over a time series: without a date dimension there
  // is no series to project, so the configuration cannot execute as defined.
  if (forecastCount && !dimensions.some(d => d.granularity !== undefined)) fail('UNSUPPORTED_FEATURE', `${cp}.ForecastConfigurations`, 'forecast configurations require a date dimension');
  return { dimensions, measures };
}

function sql(plan: Omit<QueryPlan, 'sql' | 'parameters'>, parameters: ParameterValue[], countColumn?: string): string {
  const q = (value: string) => quoteIdentifier(value, plan.dialect);
  const bind = (value: ParameterValue): string => { parameters.push(value); return `$${parameters.length}`; };
  const ctes: string[] = [];
  // Choose internal relation names distinct from the physical name to avoid CTE shadowing.
  let prefix = '__opensight_';
  while (plan.tableName.toLowerCase().startsWith(prefix)) prefix += '_';
  let from = plan.tableSchema === undefined ? q(plan.tableName) : `${q(plan.tableSchema)}.${q(plan.tableName)}`;
  if (plan.rowSecurity) {
    const relation = q(`${prefix}security`);
    ctes.push(`${relation} AS (SELECT * FROM ${from} WHERE ${rowSecuritySql(plan.rowSecurity, plan.sourceColumns, bind, plan.dialect)})`);
    from = relation;
  }
  // #420: a row calculation may share its name with a source column the
  // binder never saw (a CLS-denied column, excluded at bind time). Projecting
  // `SELECT *, <expr> AS <name>` would leave two columns with that name and
  // engines resolve the reference to the physical one — leaking its values.
  // On a (case-insensitive) collision, project the incoming columns explicitly
  // without the shadowed physical one so the name denotes the calculation.
  const incoming = plan.sourceColumns.map(c => c.name);
  for (const [i, calculation] of plan.calculations.entries()) {
    if (calculation.expression.level !== 'row') continue;
    const relation = q(`${prefix}row_${i}`);
    const folded = calculation.name.toLowerCase();
    const shadowed = incoming.some(name => name.toLowerCase() === folded);
    const kept = shadowed ? incoming.filter(name => name.toLowerCase() !== folded) : incoming;
    const projection = shadowed ? `${kept.map(name => `${q(name)}, `).join('')}` : '*, ';
    ctes.push(`${relation} AS (SELECT ${projection}${expressionSql(calculation.expression, plan.dialect, bind)} AS ${q(calculation.name)} FROM ${from})`);
    from = relation;
    if (!shadowed) incoming.push(calculation.name);
  }
  if (plan.postProcess) {
    // Shared calculations need the complete source selection: a SQL LIMIT here
    // would corrupt aggregates. Executors must fail on result-budget overflow,
    // never pass truncated source rows to evaluateSqlPlan.
    const columns = [...plan.sourceColumns.filter(c => !plan.deniedColumns?.includes(c.name)).map(c => ({ name: c.name, type: c.scalarType })), ...plan.calculations.filter(c => c.expression.level === 'row').map(c => ({ name: c.name, type: c.expression.scalarType }))];
    const projections = columns.map(c => `${c.type === 'datetime' ? plan.dialect === 'athena' ? athenaTimestamp(q(c.name)) : plan.dialect === 'redshift' ? redshiftTimestamp(q(c.name)) : plan.dialect === 'mysql' ? mysqlTimestamp(q(c.name)) : plan.dialect === 'postgres' ? `TO_CHAR(${q(c.name)}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')` : `STRFTIME(${q(c.name)}, '%Y-%m-%dT%H:%M:%S.%gZ')` : q(c.name)} AS ${q(c.name)}`);
    return `${ctes.length ? `WITH ${ctes.join(',\n')}\n` : ''}SELECT ${projections.join(', ')} FROM ${from}`;
  }
  if (plan.filters.length) {
    const relation = q(`${prefix}filtered`);
    const predicates = plan.filters.map(f => rowFilterSql(f, plan.dialect, bind));
    ctes.push(`${relation} AS (SELECT * FROM ${from} WHERE ${predicates.join(' AND ')})`);
    from = relation;
  }
  const dimensions = plan.dimensions.map(d => {
    if (!d.granularity) return plan.dialect === 'mysql' && d.scalarType === 'string' ? `${q(d.columnName)} COLLATE utf8mb4_0900_bin` : q(d.columnName);
    if (plan.dialect === 'athena') return athenaGranularity(q(d.columnName), d.granularity);
    if (plan.dialect === 'redshift') return redshiftGranularity(q(d.columnName), d.granularity);
    if (plan.dialect === 'mysql') return d.granularity === 'QUARTER' ? `CONCAT(YEAR(${q(d.columnName)}), '-Q', QUARTER(${q(d.columnName)}))` : `DATE_FORMAT(${q(d.columnName)}, '${d.granularity === 'YEAR' ? '%Y' : d.granularity === 'DAY' ? '%Y-%m-%d' : '%Y-%m'}')`;
    const grain = d.granularity.toLowerCase(), value = `date_trunc('${grain}', ${q(d.columnName)})`;
    if (d.granularity === 'QUARTER') return plan.dialect === 'postgres'
      ? `to_char(${value}, 'YYYY-"Q"Q')`
      : `strftime(${value}, '%Y') || '-Q' || CAST(quarter(${value}) AS VARCHAR)`;
    const format = d.granularity === 'YEAR' ? ['YYYY', '%Y'] : d.granularity === 'DAY' ? ['YYYY-MM-DD', '%Y-%m-%d'] : ['YYYY-MM', '%Y-%m'];
    return plan.dialect === 'postgres' ? `to_char(${value}, '${format[0]}')` : `strftime(${value}, '${format[1]}')`;
  });
  const expand = (e: RowExpression): RowExpression => {
    if (e.kind === 'column') { const c = plan.calculations.find(c => c.name === e.columnName && c.expression.level !== 'row'); if (c) return expand(c.expression); }
    if (e.kind === 'binary') return { ...e, left: expand(e.left), right: expand(e.right) };
    if (e.kind === 'unary') return { ...e, operand: expand(e.operand) };
    if (e.kind === 'call') return { ...e, args: e.args.map(expand) };
    return e;
  };
  const projections = [
    ...dimensions.map((expression, i) => `${expression} AS ${q(plan.dimensions[i]!.outputName)}`),
    ...plan.measures.map(m => { const c = plan.calculations.find(c => c.name === m.columnName && c.expression.level === 'aggregate');
      return `${c ? expressionSql(expand(c.expression), plan.dialect, bind) : m.aggregation === 'COUNT' && countColumn !== undefined ? `COALESCE(SUM(${q(countColumn)}), 0)` : m.aggregation === 'DISTINCT_COUNT' ? `COUNT(DISTINCT ${q(m.columnName)})` : `${m.aggregation}(${q(m.columnName)})`} AS ${q(m.outputName)}`; }),
  ];
  const positions = dimensions.map((_, i) => i + 1).join(', ');
  return `${ctes.length ? `WITH ${ctes.join(',\n')}\n` : ''}SELECT ${projections.join(', ')}\nFROM ${from}` +
    (dimensions.length ? `\nGROUP BY ${positions}\nORDER BY ${dimensions.map((_, i) => `${i + 1} ASC${plan.dialect === 'mysql' ? '' : ' NULLS FIRST'}`).join(', ')}` : '');
}

/** Plan a synthetic local visual. Unknown execution semantics fail closed. */
export function planVisual(request: PlanRequest, options: PlanOptions = {}): QueryPlan {
  const opts = object(options, '$.options');
  keys(opts, ['dialect', 'aggregates'], '$.options');
  const dialect = opts.dialect === undefined ? 'duckdb' : opts.dialect;
  if (dialect !== 'duckdb' && dialect !== 'postgres' && dialect !== 'mysql' && dialect !== 'redshift' && dialect !== 'athena') fail('UNSUPPORTED_FEATURE', '$.options.dialect', 'expected duckdb, postgres, mysql, redshift or athena');
  const r = object(request, '$');
  keys(r, ['analysis', 'dataSet', 'dataSource', 'localData', 'visualId', 'parameterDeclarations', 'parameterBindings', 'parameterFilters', 'security'], '$');
  const metadata = bindMetadata(r.dataSet, r.dataSource, r.localData, r.security !== undefined);
  const aggregates = opts.aggregates === undefined ? [] : validateAggregates(opts.aggregates, metadata.columns);
  const security = r.security === undefined ? undefined : resolveSecurity(r.security, metadata.columns, metadata.localData.dataSetArn);
  if (metadata.localData.security.dataset === 'protected' && !security?.protected) fail('SECURITY_REJECTED', '$.security', 'protected dataset requires an active policy');
  const rowSecurity = security?.rowPredicate;
  const analysis = object(r.analysis, '$.analysis');
  keys(analysis, ['ResourceType', 'AnalysisId', 'Name', 'Definition'], '$.analysis');
  equals(analysis.ResourceType, 'Analysis', '$.analysis.ResourceType');
  string(analysis.AnalysisId, '$.analysis.AnalysisId');
  string(analysis.Name, '$.analysis.Name');
  const dp = '$.analysis.Definition';
  const definition = object(analysis.Definition, dp);
  keys(definition, ['DataSetIdentifierDeclarations', 'CalculatedFields', 'FilterGroups', 'Sheets', 'ParameterDeclarations', 'OpenSightTheme', 'OpenSightDescription'], dp);
  const declaredParameters = definitionParameters(definition.ParameterDeclarations);
  const declarations = array(definition.DataSetIdentifierDeclarations, `${dp}.DataSetIdentifierDeclarations`);
  if (declarations.length !== 1) fail('UNSUPPORTED_FEATURE', `${dp}.DataSetIdentifierDeclarations`, 'exactly one dataset is supported');
  const declaration = object(declarations[0], `${dp}.DataSetIdentifierDeclarations[0]`);
  keys(declaration, ['Identifier', 'DataSetArn'], `${dp}.DataSetIdentifierDeclarations[0]`);
  if (declaration.DataSetArn !== metadata.localData.dataSetArn) {
    fail('UNRESOLVED_BINDING', `${dp}.DataSetIdentifierDeclarations[0].DataSetArn`, 'dataset metadata does not resolve');
  }
  const identifier = string(declaration.Identifier, `${dp}.DataSetIdentifierDeclarations[0].Identifier`);
  validateDefinitionControls(definition.Sheets, definition.FilterGroups, declaredParameters.declarations);
  const all = visuals(definition.Sheets);
  const visualId = string(r.visualId, '$.visualId');
  const visual = all.find((v) => v.id === visualId);
  if (!visual) fail('UNRESOLVED_BINDING', '$.visualId', `unknown visual: ${visualId}`);
  let parameters: ReturnType<typeof validateParameters>;
  try {
    const supplied = validateParameters(r.parameterDeclarations, r.parameterBindings);
    parameters = validateParameters([...supplied.declarations, ...declaredParameters.declarations], { ...declaredParameters.bindings, ...supplied.bindings });
  } catch (e) { fail('INVALID_INPUT', '$.parameterBindings', e instanceof Error ? e.message : String(e)); }
  // #420 (option a, supersedes the #180 authorize callback): denied columns
  // never reach the binder, so a reference to one fails as unknown — the same
  // code and message as a missing column — and a calculated field named after
  // one is admitted like any other, closing the name-collision oracle. (The
  // old callback also fired on cached calculation bindings, which would have
  // kept the oracle alive for same-named calculated fields.)
  const authorizedColumns = metadata.columns.filter(c => !security?.deniedColumns.includes(c.name));
  const binder = new ExpressionBinder(identifier, authorizedColumns, definition.CalculatedFields, parameters.declarations, parameters.bindings);
  // #423: field wells see only the authorized projection too — the
  // uniqueValues COUNT carrier is chosen from these columns, and choosing
  // from the full schema would bind a denied carrier and disclose its name
  // in the unknown-column diagnostic for a field the caller never supplied.
  const fields = fieldWells(visual, binder, authorizedColumns);
  const sheetIds = new Set(array(definition.Sheets, `${dp}.Sheets`).map((s, i) => string(object(s, `${dp}.Sheets[${i}]`).SheetId, `${dp}.Sheets[${i}].SheetId`)));
  const predicates = filters(definition.FilterGroups, visual, all, sheetIds, binder, parameters);
  for (const [i, raw] of array(r.parameterFilters ?? [], '$.parameterFilters').entries()) {
    const path = `$.parameterFilters[${i}]`, f = object(raw, path);
    keys(f, ['columnName', 'parameterName', 'operator'], path);
    predicates.push(parameterPredicate(string(f.columnName, `${path}.columnName`), f.parameterName, f.operator ?? 'EQUALS', path, binder, parameters));
  }
  const nodes = (e: RowExpression): RowExpression[] => [e, ...expressionChildren(e).flatMap(nodes)];
  const allNodes = binder.calculations.flatMap(c => nodes(c.expression));
  const checkGroupField = (e: RowExpression, call: Extract<RowExpression, { kind: 'call' }>): void => {
    if (e.kind === 'column' && e.level === 'aggregate' || e.kind === 'call' && functionReference(e.name)?.stage) return;
    if (e.kind === 'column' && !fields.dimensions.some(d => d.columnName === e.columnName)) functionError(functionReference(call.name)!, call.location.path, `field ${e.columnName} must be a visual grouping dimension`);
    expressionChildren(e).forEach(a => checkGroupField(a, call));
  };
  for (const node of allNodes) if (node.kind === 'call' && node.level === 'table') {
    for (const arg of node.args) if (arg.kind === 'list') checkGroupField(arg, node);
    if (node.name.startsWith('periodOverPeriod')) checkGroupField(node.args[1]!, node);
  }
  let plan: Omit<QueryPlan, 'sql' | 'parameters'> = {
    executionSource: { kind: 'source' },
    ...(security?.protected ? { securityProtected: true, deniedColumns: security.deniedColumns } : {}),
    ...(rowSecurity ? { rowSecurity } : {}),
    dialect, mode: 'synthetic-local', visualId, dataSetIdentifier: identifier,
    tableName: metadata.tableName, sourceColumns: metadata.columns, localData: metadata.localData,
    ...(dialect !== 'duckdb' ? { tableSchema: metadata.tableSchema } : {}),
    ...(dialect === 'redshift' ? { tableDatabase: metadata.tableDatabase } : {}),
    calculations: binder.calculations, filters: predicates, ...fields,
    ...(allNodes.some(e => ['table', 'pre_filter', 'pre_agg'].includes(e.level)) || predicates.some(f => ['aggregate', 'table'].includes(binder.bind(f.columnName, f.path).level ?? 'row')) ? { postProcess: true } : {}),
    stages: ['source', 'row-calculations', 'row-filters', 'visual-aggregation', 'order'],
  };
  const aggregate = matchingAggregate(plan, aggregates);
  if (aggregate) {
    plan = { ...plan, tableName: aggregate.tableName, tableSchema: dialect === 'duckdb' ? undefined : aggregate.tableSchema,
      executionSource: { kind: 'aggregate', name: aggregate.name } };
  }
  const values: ParameterValue[] = [];
  const statement = sql(plan, values, aggregate?.countColumn);
  return { ...plan, ...(dialect === 'mysql' ? mysqlBindings(statement, values) : dialect === 'athena' ? athenaBindings(statement, values) : { sql: statement, parameters: values }) };
}
