import type { DashboardPins } from './dashboard-revisions.js';
import { resolveMetricDefinition, resolveMetricQuery, queryUsesMetrics, type MetricDataset, type InteractiveQuery, type PublishedMetric, type MetricResolution } from '@opensight/query-engine';
import { assetKey, type AssetBackend } from './asset-model.js';
import { MetricCatalog } from './metric-model.js';
export type MetricLookup = (ref: MetricDataset, pins?: DashboardPins) => Promise<MetricResolution>;
export const lookupMetrics = (backend: AssetBackend): MetricLookup => (ref, pins) => backend.metricExecution ? backend.metricExecution(ref, pins) : backend.transaction(false, c => new MetricCatalog(c).execution(ref, pins));
export async function metricQuery(query: InteractiveQuery, ref: MetricDataset, lookup: MetricLookup, resolved?: (metrics: readonly PublishedMetric[]) => void, pins?: DashboardPins) {
  if (!queryUsesMetrics(query)) return query;
  return resolveMetricQuery(query, await lookup(ref, pins), resolved);
}
export async function metricDefinition(definition: Record<string, unknown>, bindings: Record<string, MetricDataset>, lookup: MetricLookup, resolved?: (metrics: readonly PublishedMetric[]) => void, pins?: DashboardPins) {
  // Resolve only definitions that contain a reserved reference. No extra data admission for ordinary visuals.
  if (!JSON.stringify(definition).includes('__metric_')) return definition;
  const lookups = new Map<string, Promise<MetricResolution>>();
  const resolutions = await Promise.all(Object.entries(bindings).map(async ([id, ref]) => {
    const key = assetKey(ref);
    let resolution = lookups.get(key);
    if (!resolution) { resolution = lookup(ref, pins); lookups.set(key, resolution); }
    return [id, await resolution] as const;
  }));
  return resolveMetricDefinition(definition, new Map(resolutions), resolved);
}

/** Compile the AI Assistant's closed-vocabulary query against the dashboard's one durable binding. */
export function dashboardQuestion(query: InteractiveQuery, version: import('./dashboard-model.js').DashboardVersion): Record<string, unknown> {
  const declarations = version.definition.dataSetIdentifierDeclarations;
  if (declarations.length !== 1) throw new Error('DASHBOARD_DATASET_UNSUPPORTED');
  const d = declarations[0]!;
  const definition = (interactiveRequest(query, { dataSet: { DataSet: { Arn: d.dataSetArn } }, dataSource: {}, localData: {} }).analysis as { Definition: Record<string, unknown> }).Definition;
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    const o = value as Record<string, unknown>;
    if (o.DataSetIdentifier === 'sales_data') o.DataSetIdentifier = d.identifier;
    if (o.Identifier === 'sales_data') o.Identifier = d.identifier;
    Object.values(o).forEach(visit);
  };
  visit(definition); return definition;
}
import { interactiveRequest } from '@opensight/query-engine';
