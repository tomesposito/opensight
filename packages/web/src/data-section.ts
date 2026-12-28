import type { ConnectionClient } from './connection-client.js';
import { useEffect, useState } from 'react';
import type { BundleDataSet } from '@opensight/bundle-parser';
import type { createApiClient } from './api-client.js';
import { prepMessage, type PrepSourceSummary } from './data-prep.js';
import { prepResources, prepSources } from './prep-contracts.js';

export type DataCatalogClient = Partial<ConnectionClient> & Pick<ReturnType<typeof createApiClient>, 'listPrepDatasets' | 'listPrepSources'> & import('./GovernedMetrics.js').MetricClient & import('./InputTables.js').InputTableClient & import('./ComputedTable.js').ComputedClient;
export interface DataCatalog { datasets: BundleDataSet[]; sources: PrepSourceSummary[]; versions?: Record<string, number>; persistence?: 'file' | 'ephemeral' | 'durable' }
export async function loadDataCatalog(client: DataCatalogClient): Promise<DataCatalog> {
  const saved = await client.listPrepDatasets();
  const sources = await client.listPrepSources(saved);
  return { datasets: prepResources(saved), sources: prepSources(saved, sources), persistence: saved.persistence,
    ...(saved.persistence === 'durable' ? { versions: Object.fromEntries(saved.datasets.map(entry => [entry.resource.dataSetId, entry.version])) } : {}) };
}
/** Discard old catalogs immediately when the client or revision changes. */
export function useDataCatalog(client?: DataCatalogClient) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ client: DataCatalogClient; revision: number; data?: DataCatalog; error?: string }>();
  useEffect(() => {
    if (!client) return;
    let active = true;
    void loadDataCatalog(client).then(data => {
      if (active) setResult({ client, revision, data });
    }).catch((error: unknown) => { if (active) setResult({ client, revision, error: prepMessage(error) }); });
    return () => { active = false; };
  }, [client, revision]);
  const current = result?.client === client && result?.revision === revision ? result : undefined;
  return { data: current?.data, error: current?.error, loading: !!client && !current, reload: () => setRevision(value => value + 1) };
}
export function datasetSource(dataset: BundleDataSet, sources: readonly PrepSourceSummary[]) {
  return sources.find(source => typeof source.ref === 'object' && 'dataset' in source.ref && source.ref.dataset === dataset.dataSetId);
}
export function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
export function datasetBadges(dataset: BundleDataSet, source?: PrepSourceSummary): string[] {
  const rls = objectValue(dataset.rowLevelPermissionDataSet);
  return [
    ...(source?.execution?.mode === 'STORED' ? ['STORED · Computed table'] : []),
    ...(source?.execution?.mode === 'BLAZE' ? ['BLAZE · Cached'] : []),
    ...(rls && rls.status !== 'DISABLED' ? ['RLS enabled'] : []),
    ...(dataset.useAs === 'RLS_RULES' ? ['Rules dataset'] : []),
  ];
}
export const rawSources = (sources: readonly PrepSourceSummary[]) => sources.filter(source => !source.ref || typeof source.ref === 'string');
export type DatasetFilter = 'all' | 'mine' | 'cached' | 'direct' | 'rls' | 'rules';
export function filterDatasets(data: DataCatalog, search: string, filter: DatasetFilter, owned: boolean) {
  return data.datasets.filter(dataset => {
    if (!dataset.name.toLowerCase().includes(search.trim().toLowerCase())) return false;
    const source = datasetSource(dataset, data.sources), badges = datasetBadges(dataset, source);
    return filter === 'all' || (filter === 'mine' && owned) || (filter === 'cached' && source?.execution?.mode === 'BLAZE')
      || (filter === 'direct' && source?.execution?.mode === 'DIRECT_QUERY') || (filter === 'rls' && badges.includes('RLS enabled')) || (filter === 'rules' && badges.includes('Rules dataset'));
  });
}
