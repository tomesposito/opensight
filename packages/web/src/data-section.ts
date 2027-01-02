import type { ConnectionClient } from './connection-client.js';
import { useEffect, useState } from 'react';
import { useAccess } from './access.js';
import type { BundleDataSet } from '@opensight/bundle-parser';
import type { createApiClient } from './api-client.js';
import { prepMessage, type PrepSourceSummary } from './data-prep.js';
import { prepResources, prepSources } from './prep-contracts.js';

type CatalogApi = ReturnType<typeof createApiClient>;
export type DataCatalogClient = Partial<ConnectionClient> & Pick<CatalogApi, 'listPrepDatasets' | 'listPrepSources'> & Partial<Pick<CatalogApi, 'listPrepSourceSummaries' | 'dismissSource'>> & import('./GovernedMetrics.js').MetricClient & import('./InputTables.js').InputTableClient & import('./ComputedTable.js').ComputedClient;
export interface DataCatalog { datasets: BundleDataSet[]; sources: PrepSourceSummary[]; versions?: Record<string, number>; persistence?: 'file' | 'ephemeral' | 'durable' }
export async function loadDataCatalog(client: DataCatalogClient, signal?: AbortSignal): Promise<DataCatalog> {
  // Read both authorized lists together and compose prepared schemas only once.
  // Older clients need the first response before they can list sources.
  const [saved, summaries] = await Promise.all([client.listPrepDatasets(signal), client.listPrepSourceSummaries?.(signal)]);
  signal?.throwIfAborted();
  const sources = client.listPrepSourceSummaries ? summaries : await client.listPrepSources(saved);
  if (!Array.isArray(sources)) throw new Error('Invalid source catalog.');
  return { datasets: prepResources(saved), sources: prepSources(saved, sources), persistence: saved.persistence,
    ...(saved.persistence === 'durable' ? { versions: Object.fromEntries(saved.datasets.map(entry => [entry.resource.dataSetId, entry.version])) } : {}) };
}
export interface DataCatalogState { scope: number; data?: DataCatalog; error?: string; loading: boolean; reload(): void }
/** One mounted page owns the request. A new access scope also resets dialog
 * inputs, whereas a reload replaces the list without remounting the form. */
export function useDataCatalog(client?: DataCatalogClient, page?: string): DataCatalogState {
  const { mode, session, embed } = useAccess();
  const identity = JSON.stringify([page, mode, session?.tenantId, session?.namespaceId, session?.id, session?.role]);
  const [request, setRequest] = useState({ client, identity, embed, scope: 0 });
  const [result, setResult] = useState<{ request: typeof request; data?: DataCatalog; error?: string }>();
  if (request.client !== client || request.identity !== identity || request.embed !== embed) {
    setRequest({ client, identity, embed, scope: request.scope + 1 });
    setResult(undefined);
  }
  useEffect(() => {
    const { client } = request;
    if (!client) return;
    const controller = new AbortController(), { signal } = controller;
    // Suppress superseded mounts (including Strict Mode's effect replay)
    // before either HTTP request leaves the browser.
    void Promise.resolve().then(() => {
      signal.throwIfAborted();
      return loadDataCatalog(client, signal);
    }).then(data => {
      if (!signal.aborted) setResult({ request, data });
    }).catch((error: unknown) => {
      if (signal.aborted) return;
      controller.abort();
      setResult({ request, error: prepMessage(error) });
    });
    return () => controller.abort();
  }, [request]);
  const current = result?.request === request ? result : undefined;
  return { scope: request.scope, data: current?.data, error: current?.error, loading: !!client && !current,
    reload: () => setRequest(previous => ({ ...previous })) };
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
