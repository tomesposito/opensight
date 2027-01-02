import { ErrorBanner } from './ErrorBanner.js';
import { SurfaceControl } from './SurfaceControl.js';
import { Tables } from './Tables.js';
import { GovernedMetrics } from './GovernedMetrics.js';
import { InputTablesPanel } from './InputTables.js';
import { useState } from 'react';
import type { BundleDataSet } from '@opensight/bundle-parser';
import { isDatabaseId, type ConnectionClient, type DatabaseId } from './connection-client.js';
import { ManageConnection } from './ConnectionDetails.js';
import { allowed, useAccess } from './access.js';
import { DataMenu, DataTable, DataTabs } from './DataSectionUI.js';
import { datasetBadges, datasetSource, filterDatasets, rawSources, useDataCatalog, type DataCatalogClient, type DataCatalogState, type DatasetFilter } from './data-section.js';
import type { PrepSourceSummary } from './data-prep.js';

const sourceName = (source: PrepSourceSummary) => source.name ?? (source.connectorId === 'file' ? 'Uploaded file' : source.id);

function unavailableReason(code?: string) {
  switch (code) {
    case 'UPLOAD_EXPIRED': return 'Upload expired';
    case 'SOURCE_RETIRED': return 'Removed';
    case 'ROW_ACCESS_DENIED': return 'Access denied';
    case 'SOURCE_POLICY_REQUIRED': return 'Needs a security policy';
    case 'SOURCE_ENDPOINT_DENIED': return 'Connection not allowed';
    case 'SOURCE_MIGRATION_REQUIRED': return 'Needs an update';
    case 'EMBED_TAG_CONFIGURATION_REQUIRED': return 'Needs embed setup';
    default: return 'Unavailable';
  }
}

function ExpiredUploadActions({ source, onCreateSource, dismissSource, reload }: {
  source: PrepSourceSummary; onCreateSource: () => void; dismissSource: DataCatalogClient['dismissSource']; reload: () => void;
}) {
  const [removing, setRemoving] = useState(false);
  const [failed, setFailed] = useState(false);
  const { id, version } = source;
  const remove = async () => {
    if (!dismissSource || !version || removing) return;
    setRemoving(true); setFailed(false);
    try {
      await dismissSource(id, version);
      reload();
    } catch {
      setFailed(true);
    } finally {
      setRemoving(false);
    }
  };
  return <>
    <button onClick={onCreateSource}>Upload again</button>
    {dismissSource && version !== undefined && version > 0 && <button disabled={removing} onClick={remove}>{removing ? 'Removing…' : 'Remove'}</button>}
    {failed && <ErrorBanner as="span">Could not remove this upload. Reload data and try again.</ErrorBanner>}
  </>;
}

/**
 * Shimmer table placeholder shown while the data catalog loads (issue #108
 * polish). It reserves roughly the content height of the loaded table/empty
 * state, so the loading -> loaded swap does not shift the page and footer.
 * Reuses the shimmer row shapes from style.css; static under
 * prefers-reduced-motion.
 */
export function DataCatalogSkeleton() {
  const rows = Array.from({ length: 10 }, (_, index) => index);
  return <div className="data-skeleton" role="status" aria-label="Loading datasets">
    <span className="sr-only">Loading datasets…</span>
    <div className="skeleton-rows" aria-hidden="true">
      <span className="skeleton-shape skeleton-row-head" />
      {rows.map(index => <span key={index} className="skeleton-shape skeleton-row" />)}
    </div>
  </div>;
}

export function DataLanding({ client, catalog: shared, initialTab = 'Datasets', onCreate, onCreateSource, onOpen, onEdit, onPrep, onSuggestIdea }: {
  catalog?: DataCatalogState;
  onSuggestIdea?: () => void; client?: DataCatalogClient; initialTab?: 'Datasets' | 'Data sources'; onCreate: () => void; onCreateSource: () => void;
  onOpen: (dataset: BundleDataSet) => void; onEdit: (dataset: BundleDataSet) => void; onPrep: (source: PrepSourceSummary) => void;
}) {
  const access = useAccess(), standalone = useDataCatalog(shared ? undefined : client), catalog = shared ?? standalone;
  const [managed, setManaged] = useState<{ source: PrepSourceSummary & { version: number }; id: DatabaseId }>();
  const manager = access.mode === 'hosted' && !access.embed && allowed(access, 'build') &&
    client?.updateCredentials && client.retireConnection && client.previewConnection ? client as ConnectionClient : undefined;
  const authoring = access.embed?.surface?.actions.authoring;
  const [tab, setTab] = useState<'Datasets' | 'Topics' | 'Data sources' | 'Metrics' | 'Tables' | 'Input tables'>(initialTab);
  const [search, setSearch] = useState(''), [filter, setFilter] = useState<DatasetFilter>('all');
  const data = catalog.data ?? { datasets: [], sources: [] };
  const rows = filterDatasets(data, search, filter, access.mode === 'hosted');
  const sources = rawSources(data.sources).filter(source => sourceName(source).toLowerCase().includes(search.trim().toLowerCase()));
  const suggestion = access.mode === 'hosted' && access.session?.tenantId && client && onSuggestIdea ? <button onClick={onSuggestIdea}>Suggest an idea</button> : null;
  return <section className="data-page" aria-labelledby="data-title"><h1 id="data-title">Data</h1>
    <div className="data-card"><div className="data-toolbar"><DataTabs label="Data" tabs={['Datasets', 'Topics', 'Data sources', 'Metrics', 'Tables', 'Input tables']} state={tab => tab === 'Datasets' || tab === 'Topics' ? 'visible' : authoring} selected={tab} select={next => { setTab(next); setSearch(''); }} />
      {tab !== 'Tables' && <SurfaceControl state={authoring}><div className="data-split"><button className="data-primary" onClick={onCreate}>Create dataset</button><details className="data-menu"><summary aria-label="More create options"><svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg></summary><div className="data-menu-items"><button onClick={onCreateSource}>Create data source</button></div></details></div></SurfaceControl>}</div>
      <section role="tabpanel" aria-label={tab}>
      {tab === 'Tables' ? <Tables client={client} catalog={data} loading={catalog.loading} catalogError={catalog.error} onCreate={onCreate} onEdit={onEdit} onChanged={catalog.reload} /> : tab === 'Metrics' ? <GovernedMetrics client={client} /> : tab === 'Input tables' ? <InputTablesPanel client={client} /> : tab === 'Topics' ? <div className="data-empty"><h2>No topics available</h2><p>Topics need a hosted API with topic support.</p>{suggestion}</div> : <>
        <div className="data-tools"><label><span className="sr-only">{tab === 'Datasets' ? 'Search datasets by name' : 'Search data sources'}</span><input type="search" placeholder={tab === 'Datasets' ? 'Search datasets by name' : 'Search data sources'} value={search} onChange={event => setSearch(event.target.value)} /></label>
          {tab === 'Datasets' ? <select aria-label="Filter datasets" value={filter} onChange={event => setFilter(event.target.value as DatasetFilter)}><option value="all">All datasets</option><option value="mine" disabled={access.mode !== 'hosted'}>Owned by me</option><option value="cached">Cached datasets</option><option value="direct">Direct query datasets</option><option value="rls">RLS enabled</option><option value="rules">Rules datasets</option></select> : <button onClick={onCreateSource}>Create data source</button>}
          {client && <button className="data-reload" onClick={catalog.reload}>Reload data</button>}</div>
        {catalog.loading ? <DataCatalogSkeleton /> : catalog.error ? <ErrorBanner>Could not load data. {catalog.error}</ErrorBanner> : tab === 'Datasets' ? <>
          <DataTable headings={['Name', 'Owner', 'Last Modified', 'Action']}>{rows.map(dataset => <tr key={dataset.dataSetId}>
            <td><button className="data-name" onClick={() => onOpen(dataset)}>{dataset.name}</button><span className="data-badges">{datasetBadges(dataset, datasetSource(dataset, data.sources)).map(badge => <span className="data-badge" key={badge}>{badge}</span>)}</span></td>
            <td>{access.mode === 'hosted' ? 'Me' : 'Local workspace'}</td><td><span title="Modification time is not supplied by the dataset API">Not available</span></td>
            <td><DataMenu label={`Actions for ${dataset.name}`}><button onClick={() => onOpen(dataset)}>View dataset</button><SurfaceControl state={authoring}><button onClick={() => onEdit(dataset)}>Edit dataset</button></SurfaceControl></DataMenu></td>
          </tr>)}</DataTable>
          {!rows.length && <div className="data-empty"><span aria-hidden="true"><svg width="36" height="36" viewBox="0 0 24 24" focusable="false"><rect x="4" y="5" width="16" height="14" rx="1" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M4 9.5h16M4 14h16" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg></span><h2>{data.datasets.length ? 'No datasets match your filters' : 'No datasets yet'}</h2><p>{data.datasets.length ? 'Try another name or dataset type.' : 'Create a dataset to prepare data for your analyses.'}</p>{!data.datasets.length && <SurfaceControl state={authoring}><button onClick={onCreate}>Create dataset</button></SurfaceControl>}{suggestion}</div>}
        </> : <DataTable headings={['Name', 'Type', 'Action']} empty={!sources.length ? search ? 'No data sources match your search.' : 'No data sources yet. Upload a file or configure a data source to get started.' : undefined}>{sources.map(source => <tr key={source.id}>
          <td>{sourceName(source)}</td><td>{source.connectorId === 'file' ? 'File' : source.connectorId}</td>
          <td><div className="data-source-actions">
            {!source.available && <span>{unavailableReason(source.errorCode)}</span>}
            {!source.available && source.errorCode === 'UPLOAD_EXPIRED' && (source.connectorId === 'file' || source.connectorId === 's3') &&
              <ExpiredUploadActions source={source} onCreateSource={onCreateSource} dismissSource={client?.dismissSource} reload={catalog.reload} />}
            <button disabled={!source.available} onClick={() => onPrep(source)}>Create dataset</button>
            {manager && source.personal && source.available && source.version && isDatabaseId(source.connectorId) &&
              <button aria-label={'Manage ' + source.id} onClick={() => {
                if (isDatabaseId(source.connectorId) && source.version) setManaged({ id: source.connectorId, source: { ...source, version: source.version } });
              }}>Manage</button>}
          </div></td></tr>)}</DataTable>}
      </>}
      {tab === 'Data sources' && !catalog.loading && !catalog.error && !sources.length && <div className="data-empty">{suggestion}</div>}
      </section>
      {manager && managed && <ManageConnection id={managed.id} source={managed.source} client={manager}
      onClose={() => setManaged(undefined)} onPrep={() => { setManaged(undefined); onPrep(managed.source); }}
      onChanged={() => {
        setManaged(previous => previous && { ...previous, source: { ...previous.source, version: previous.source.version + 1 } });
        catalog.reload();
      }} />}
    {!client && <p className="data-note">Static demo · Dataset storage and uploads need a local or hosted API.</p>}
    </div>
  </section>;
}
