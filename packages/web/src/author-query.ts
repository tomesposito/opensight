import { resolveMetricPublication } from '@opensight/query-engine/browser';
import { normalizeInsight, rebindInsight, uniqueValuesOnly, topBottomMoversTimeColumn, validateInsightConfiguration } from './insight-configuration.js';
import { unresolvedVisualFieldDiagnostics } from './unresolved-fields.js';
import { declaration, type AuthorParameter } from './parameters.js';
import type { AuthorControl } from './controls.js';
import { authorVisualProblem, insightMeasureId, kpiTargetFieldId, kpiTrendAggregationProblem, noDimensions, visualDimensions, dataFields, type AuthorDataset, type CalculatedField, type AuthorVisual } from './authoring.js';
import { FACETED_KINDS } from './facet-layout.js';
import type { createApiClient, QueryRequest, QueryResponse } from './api-client.js';
import { ApiError } from './api-client.js';
import type { Field, QueryTiming, Row } from './model.js';

export type QueryClient = Pick<ReturnType<typeof createApiClient>, 'queryDataset'> & Partial<Pick<ReturnType<typeof createApiClient>, 'listMetrics' | 'getDatasetRefreshStatus' | 'queryO' | 'getDatasetExecution' | 'setDatasetExecution' | 'refreshBlaze' | 'getPreparedRows' | 'listPrepSources' | 'onDemand'>> & { dataset?: AuthorDataset };
export interface AuthorRows extends QueryTiming { metrics?: QueryResponse['metrics']; rows: Row[] | null; message?: string; provenance?: QueryResponse['provenance'] }

/** Dimension well for one author field, mirroring serializeVisual's dimensionField. */
function insightDimensionWell(name: string, visual: AuthorVisual, calculations: readonly CalculatedField[], dataset?: AuthorDataset): unknown {
  const field = { fieldId: name, column: { dataSetIdentifier: 'sales_data', columnName: name } };
  return dataFields(calculations, dataset).find(f => f.name === name)?.type === 'DATETIME' ? { dateDimensionField: { ...field, dateGranularity: visual.dateGrain ?? 'MONTH' } }
    : !dataset && name === 'order_id' ? { numericalDimensionField: field } : { categoricalDimensionField: field };
}

/** Measure well for one author field, mirroring serializeVisual's measure fields. */
function insightMeasureWell(name: string, visual: AuthorVisual, dataset?: AuthorDataset): unknown {
  return { numericalMeasureField: { fieldId: insightMeasureId(visual, name), column: { dataSetIdentifier: 'sales_data', columnName: name }, aggregationFunction: { simpleNumericalAggregation: (dataset?.metrics ? resolveMetricPublication(name, dataset.metrics)?.defaultAggregation : undefined) ?? 'SUM' } } };
}

/** Compiler-shaped Field for one author dimension name. */
function insightDimensionField(name: string, visual: AuthorVisual, calculations: readonly CalculatedField[], dataset?: AuthorDataset): Field {
  return { id: name, column: name, dataSet: 'sales_data', ...(dataFields(calculations, dataset).find(f => f.name === name)?.type === 'DATETIME' ? { dateGranularity: visual.dateGrain ?? 'MONTH' } : {}) };
}

export function buildAuthorQuery(visual: AuthorVisual, calculations: readonly CalculatedField[] = [], parameters: readonly AuthorParameter[] = [], dataset?: AuthorDataset): QueryRequest | null {
  if (authorVisualProblem(visual) || unresolvedVisualFieldDiagnostics(visual, calculations, dataset, parameters).length) return null;
  // A trended KPI whose primary or target binding aggregates as non-SUM can
  // never render (the planner and compiler reject it); fail closed here with
  // the shared eligibility check instead of executing the grouped query (#318).
  if (kpiTrendAggregationProblem(visual, dataset)) return null;
  let dimensions = visualDimensions(visual);
  // A uniqueValues-only insight binds no measure; its grouped query is category-only.
  let uvOnly = false;
  if (visual.kind === 'insight' && visual.insightConfiguration !== undefined) {
    // A configured insight must pass the same complete validation the compiler
    // applies — structural rules, the Movers-only collection rule and field
    // bindings against this visual's own wells (the configuration rebound onto
    // those wells, exactly as serializeVisual projects it) — before any query
    // is built. A malformed or mixed configuration fails closed with no query;
    // it never substitutes an ordinary query the compiler would reject (#267).
    // Validate explicit binding shapes before well changes can replace them
    // and conceal malformed or unsupported nested fields (#297).
    try {
      validateInsightConfiguration(visual.insightConfiguration);
      // A movers insight groups by (category, time): the time field lives in
      // the insight configuration, not the author's single dimension well.
      const moversTime = topBottomMoversTimeColumn(visual.insightConfiguration);
      if (moversTime && !dimensions.includes(moversTime)) dimensions = [...dimensions, moversTime];
      const rebound = rebindInsight(visual.insightConfiguration,
        dimensions.map(name => insightDimensionWell(name, visual, calculations, dataset)),
        visual.measures.map(name => insightMeasureWell(name, visual, dataset)));
      normalizeInsight(rebound,
        dimensions.map(name => insightDimensionField(name, visual, calculations, dataset)),
        visual.measures.map((name): Field => ({ id: insightMeasureId(visual, name), column: name, dataSet: 'sales_data' })));
      uvOnly = uniqueValuesOnly(rebound);
    } catch { return null; }
  }
  if ((!visual.measures.length && !uvOnly) || (!noDimensions(visual.kind) && !dimensions.length)) return null;
  // Faceted small multiples group by (dimension, facet): the query groups at
  // that grain so the renderer can draw one panel per facet value.
  const facetNames = FACETED_KINDS.includes(visual.kind) ? visual.smallMultiples ?? [] : [];
  // Waterfall breakdowns group by (dimension, breakdown): the query groups at
  // that grain so the renderer can interleave per-breakdown delta bars.
  const breakdownNames = visual.kind === 'waterfall' ? visual.breakdowns ?? [] : [];
  const measures = [...visual.measures, ...(visual.kind === 'kpi' && visual.targetField ? [visual.targetField] : [])];
  const relevant = queryDependencies([...dimensions, ...facetNames, ...breakdownNames, ...measures, ...visual.tooltipExtraFields.map(e => e.field), ...visual.filters.map(f => f.columnName), ...(visual.interactionFilters ?? []).map(f => f.columnName)], calculations);
  const names = new Set([...visual.filters.flatMap(f => f.parameterName ? [f.parameterName] : []), ...relevant.flatMap(c => [...c.expression.matchAll(/\$\{([^}]+)\}/g)].map(m => m[1]!))]);
  const used = parameters.filter(p => names.has(p.name));
  const dynamic = (visual.interactionFilters ?? []).map((filter, i) => {
    let name = `OSInteraction${i}`;
    while (parameters.some(p => p.name === name)) name += 'X';
    return { filter, parameter: { name, type: filter.type, multiple: filter.values.length !== 1, id: name, values: filter.values, defaultValues: filter.values } };
  });
  const bound = [...used, ...dynamic.map(d => d.parameter)];
  const dimensionDescriptor = (name: string) =>
    ({ fieldId: name, columnName: name, ...(dataFields(calculations, dataset).find(f => f.name === name)?.type === 'DATETIME' ? { granularity: visual.dateGrain ?? 'MONTH' } : {}) });
  return {
    dimensions: [...dimensions.map(dimensionDescriptor), ...facetNames.map(dimensionDescriptor), ...breakdownNames.map(dimensionDescriptor)],
    measures: [...measures.map((name, index) => ({ fieldId: index >= visual.measures.length ? kpiTargetFieldId(visual)! : name, columnName: name, aggregation: (index >= visual.measures.length ? visual.targetAggregation : undefined) ?? (dataset?.metrics ? resolveMetricPublication(name, dataset.metrics)?.defaultAggregation : undefined) ?? 'SUM' })),
      // A uniqueValues-only insight groups by category alone; the planner still
      // requires one explicit measure, so carry a COUNT like buildDistinctQuery
      // does — it is discarded by the compiler, never shown as narrative data.
      ...(uvOnly && !visual.measures.length ? [{ fieldId: '__unique_count', columnName: dataset?.columns.find(c => c.type === 'INTEGER' || c.type === 'DECIMAL')?.name ?? (dataset ? dimensions[0]! : 'revenue'), aggregation: 'COUNT' as const }] : []),
      // Extra tooltip measures aggregate at the visual's existing grain; they never change grouping.
      ...visual.tooltipExtraFields.map(e => ({ fieldId: e.field, columnName: e.field, aggregation: e.aggregation }))],
    filters: [...visual.filters.map(f => f.parameterName ? { columnName: f.columnName, parameterName: f.parameterName, ...(f.operator ? { operator: f.operator } : {}) } : { columnName: f.columnName, values: f.values }), ...dynamic.map(({ filter, parameter }) => ({ columnName: filter.columnName, parameterName: parameter.name, ...(filter.operator ? { operator: filter.operator } : {}) }))],
    ...(relevant.length ? { calculatedFields: relevant.map(({ name, expression }) => ({ name, expression })) } : {}),
    ...(bound.length ? { parameterDeclarations: bound.map(declaration), parameterBindings: Object.fromEntries(bound.map(p => [p.name, p.values])) } : {}),
  };
}

/** One grouped query supplies category choices; its SUM is discarded, never used as preview data. */
export function buildDistinctQuery(columnName: string, calculations: readonly CalculatedField[], parameters: readonly AuthorParameter[] = [], dataset?: AuthorDataset): QueryRequest {
  const relevant = queryDependencies([columnName], calculations);
  const names = new Set(relevant.flatMap(c => [...c.expression.matchAll(/\$\{([^}]+)\}/g)].map(m => m[1]!)));
  const used = parameters.filter(p => names.has(p.name));
  return { dimensions: [{ fieldId: columnName, columnName }], measures: [{ fieldId: '__distinct_count', columnName: dataset?.columns.find(c => c.type === 'INTEGER' || c.type === 'DECIMAL')?.name ?? (dataset ? columnName : 'revenue'), aggregation: 'COUNT' }], filters: [],
    ...(relevant.length ? { calculatedFields: relevant.map(({ name, expression }) => ({ name, expression })) } : {}),
    ...(used.length ? { parameterDeclarations: used.map(declaration), parameterBindings: Object.fromEntries(used.map(p => [p.name, p.values])) } : {}),
  };
}

/** Errors never fall back to fixture rows. Cancellation remains a rejected request. */
export async function loadAuthorRows(client: QueryClient, request: QueryRequest, signal: AbortSignal): Promise<AuthorRows> {
  try {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        const result = await client.queryDataset(client.dataset?.id ?? 'sales', request, signal);
        signal.throwIfAborted();
        return {
          rows: result.rows,
          ...(result.elapsedMs !== undefined ? { elapsedMs: result.elapsedMs } : {}),
          ...(result.queueMs !== undefined ? { queueMs: result.queueMs } : {}),
          ...(result.metrics ? { metrics: result.metrics } : {}),
          ...(result.provenance ? { provenance: result.provenance } : {}),
        };
      } catch (error) {
        // A reopened visual can arrive before the cancelled previous read has
        // released the local prepared-data gate. Retry only that named conflict.
        if (!(error instanceof ApiError) || error.status !== 409 || !error.message.startsWith('BLAZE_BUSY:') || attempt >= 3) throw error;
        await retryDelay(250 * 2 ** attempt, signal);
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    const message = error instanceof Error ? error.message : String(error);
    return { rows: null, message: client.dataset && /PREP_SOURCE_NOT_FOUND|PREP_NOT_FOUND/.test(message) ? `Source data expired or is unavailable — re-upload the file, prepare it, then reopen and reconnect this draft. ${message}` : message };
  }
}

function retryDelay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cancel = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, ms);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

/** Reachability prevents unrelated controls/calculations from invalidating visual results. */
export function queryDependencies(fields: readonly string[], calculations: readonly CalculatedField[]): CalculatedField[] {
  const seen = new Set<string>();
  const visit = (name: string): void => {
    if (seen.has(name)) return; seen.add(name);
    const c = calculations.find(c => c.name === name);
    if (c) for (const m of c.expression.matchAll(/(?<!\$)\{([^}]+)\}/g)) visit(m[1]!);
  };
  fields.forEach(visit);
  return calculations.filter(c => seen.has(c.name));
}
export function buildControlQuery(control: AuthorControl, controls: readonly AuthorControl[], parameters: readonly AuthorParameter[], dataset?: AuthorDataset): QueryRequest | undefined {
  if (!control.source?.local) return;
  const parents = (control.cascade ?? []).map(c => ({ ...c, parameter: parameters.find(p => p.id === controls.find(parent => parent.id === c.controlId)?.parameterId) }));
  if (parents.some(p => !p.parameter)) return;
  const used = [...new Map(parents.map(p => [p.parameter!.name, p.parameter!])).values()];
  return { dimensions: [{ fieldId: control.source.columnName, columnName: control.source.columnName }], measures: [{ fieldId: '__count', columnName: dataset?.columns.find(c => c.type === 'INTEGER' || c.type === 'DECIMAL')?.name ?? (dataset ? control.source.columnName : 'revenue'), aggregation: 'COUNT' }],
    filters: parents.map(p => ({ columnName: p.columnName, parameterName: p.parameter!.name })),
    ...(used.length ? { parameterDeclarations: used.map(declaration), parameterBindings: Object.fromEntries(used.map(p => [p.name, p.values])) } : {}),
  };
}
