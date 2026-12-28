import { useState } from 'react';
import { connectors } from '@opensight/query-engine/browser';
import type { createApiClient } from './api-client.js';
import { SnowflakeSetup } from './SnowflakeSetup.js';
import { ConnectorIcon } from './ConnectorIcon.js';
import { useAccess } from './access.js';
import { DataDialog, DataTable } from './DataSectionUI.js';
import { ConnectorDetails } from './DataSources.js';
import { databaseOffering, queryConnector } from './query-connectors.js';
import { rawSources, useDataCatalog } from './data-section.js';

export type DatasetCreationClient = Pick<ReturnType<typeof createApiClient>, 'listPrepSources' | 'listPrepDatasets' | 'uploadFile' | 'validateConnector' | 'connectSnowflake'>;
export const creationConnectors = connectors.filter(connector => connector.id === 'file' || connector.implementation === 'query');
/**
 * Shimmer table placeholder shown while the data-source catalog loads (issue
 * #108 polish). It is sized so the dialog body stays at its 320px min-height
 * for typical catalogs (empty or a few sources), so the loading -> loaded
 * swap does not move the dialog footer; larger catalogs grow the table
 * naturally. Reuses the shimmer row shapes from style.css; static under
 * prefers-reduced-motion.
 */
export function SourcePickerSkeleton() {
  const rows = Array.from({ length: 6 }, (_, index) => index);
  return <div className="source-picker-skeleton" role="status" aria-label="Loading data sources">
    <span className="sr-only">Loading data sources…</span>
    <div className="skeleton-rows" aria-hidden="true">
      {rows.map(index => <span key={index} className="skeleton-shape skeleton-row" />)}
    </div>
  </div>;
}
export function CreateDatasetDialog({ client, start = 'dataset', onClose, onPrep, onCreated }: { onCreated?: () => void; client?: DatasetCreationClient; start?: 'dataset' | 'source' | 'file'; onClose: () => void; onPrep: (source: string) => void }) {
  const access = useAccess(), catalog = useDataCatalog(client);
  const [stage, setStage] = useState<'dataset' | 'source' | 'config'>(start === 'file' ? 'config' : start);
  const [search, setSearch] = useState(''), [selectedSource, setSelectedSource] = useState('');
  const [connectorId, setConnectorId] = useState(start === 'file' ? 'file' : '');
  const sources = rawSources(catalog.data?.sources ?? []);
  const matchingSources = sources.filter(source => (source.name ?? source.id).toLowerCase().includes(search.trim().toLowerCase()));
  const source = !catalog.loading && !catalog.error ? matchingSources.find(source => source.id === selectedSource && source.available) : undefined;
  const connector = creationConnectors.find(connector => connector.id === connectorId);
  const warehouse = connector?.id === 'athena' || connector?.id === 'snowflake';
  const matchingConnectors = creationConnectors.filter(item =>
    `${item.name} ${databaseOffering(item.id)}`.toLowerCase().includes(search.trim().toLowerCase()));
  const nextStage = (next: typeof stage) => { setStage(next); setSearch(''); setSelectedSource(''); };
  const upload = () => { setConnectorId('file'); nextStage('config'); };
  const title = stage === 'dataset' ? 'Create dataset' : stage === 'source' ? 'Create data source' : `${connector?.name ?? 'Data source'} setup`;
  const querySources = access.mode === 'hosted' ? sources.filter(source => source.connectorId === connector?.id && !!queryConnector(source.connectorId) && source.available) : [];
  if (stage === 'config' && connector?.id === 'snowflake') return <SnowflakeSetup
    key={JSON.stringify([access.mode, access.session?.tenantId, access.session?.namespaceId, access.session?.id, !!access.embed])}
    connect={client?.connectSnowflake} sources={querySources} loading={catalog.loading} error={catalog.error} reload={catalog.reload}
    onBack={() => nextStage('source')} onClose={onClose} onPrep={onPrep} onCreated={onCreated} />;
  return <DataDialog title={title} description={stage === 'dataset' ? 'Choose a data source to create a dataset.' : stage === 'source' ? 'Choose a connector for your data.' : undefined} onClose={onClose}>
    <div className="data-dialog-body">
      {stage === 'dataset' ? <>
        <div className="data-dialog-tools"><input aria-label="Search data sources" type="search" placeholder="Search data sources" value={search} onChange={event => { setSearch(event.target.value); setSelectedSource(''); }} /><button onClick={upload}>Upload file</button><button onClick={() => nextStage('source')}>Create data source</button></div>
        {catalog.loading ? <SourcePickerSkeleton /> : catalog.error ? <p role="alert">Could not load data sources. {catalog.error} <button onClick={catalog.reload}>Retry</button></p> : <DataTable headings={['Select', 'Name', 'Type']} empty={!matchingSources.length ? search ? 'No data sources match your search.' : 'No data sources yet. Upload a file or create a data source.' : undefined}>{matchingSources.map(item => <tr key={item.id}><td><input type="radio" aria-label={`Select ${item.name ?? item.id}`} name="data-source" disabled={!item.available} checked={selectedSource === item.id} onChange={() => setSelectedSource(item.id)} /></td><td>{item.name ?? item.id}{!item.available && <small> · {item.errorCode ?? 'SOURCE_UNAVAILABLE'}</small>}</td><td>{item.connectorId === 'file' ? 'File' : item.connectorId}</td></tr>)}</DataTable>}
      </> : stage === 'source' ? <>
        <div className="data-dialog-tools"><input aria-label="Search connectors" type="search" placeholder="Search data sources" value={search} onChange={event => { setSearch(event.target.value); setConnectorId(''); }} /></div>
        <p className="data-note">In a hosted workspace, connect your own Snowflake table or choose an operator-configured connection.</p>
        <div className="data-connector-grid">{matchingConnectors.map(item => <label key={item.id} className="data-connector-tile" data-selected={connectorId === item.id}>
          <ConnectorIcon id={item.id} /><span><strong>{item.name}</strong><small>{item.id === 'file' ? '.csv, .tsv, .xlsx, .json, .xls' : databaseOffering(item.id)}</small></span><input type="radio" name="connector" aria-label={item.name} checked={connectorId === item.id} disabled={item.implementation === 'unimplemented'} onChange={() => setConnectorId(item.id)} />
        </label>)}</div>
        {!matchingConnectors.length && <p role="status">No connectors match your search.</p>}
      </> : connector && <>
        {queryConnector(connector.id) && <>{warehouse ? <>
          <p>Choose a table your workspace operator has approved for your account. Selecting it opens data preparation.</p>
          <p role="note">Previewing, querying or refreshing data can incur charges from your provider.</p>
        </> : <p>Database credentials are configured by the operator through environment variables. This form cannot create a database connection.</p>}
          {querySources.length > 0 && <label>Configured source<select aria-label={`Configured ${connector.name} source`} value={selectedSource} onChange={event => setSelectedSource(event.target.value)}><option value="">Choose a source</option>{querySources.map(item => <option value={item.id} key={item.id}>{item.name ?? item.id}</option>)}</select></label>}
          {catalog.loading ? <p role="status">Loading configured sources…</p> : catalog.error ? <p role="alert">{catalog.error}</p> : !querySources.length && <p role="status">No configured {connector.name} sources. {warehouse ? 'Ask your workspace operator to register a table for you.' : 'Needs hosted API and an operator-configured connection.'}</p>}</>}
        {!warehouse && <ConnectorDetails key={connector.id} id={connector.id} client={client} local={access.mode === 'local'} onUploaded={onPrep} />}
      </>}
      {!client && <p className="data-note">Static demo · Creating datasets needs a local or hosted API.</p>}
    </div>
    <footer>{stage !== 'dataset' && <button onClick={() => nextStage(stage === 'config' ? 'source' : 'dataset')}>Back</button>}<button onClick={onClose}>Cancel</button>
      {stage === 'dataset' && <button className="data-primary" disabled={!source} onClick={() => { if (source) onPrep(typeof source.ref === 'string' ? source.ref : source.id); }}>Select</button>}
      {stage === 'source' && <button className="data-primary" disabled={!connector || connector.implementation === 'unimplemented'} onClick={() => { if (connector && connector.implementation !== 'unimplemented') nextStage('config'); }}>Next</button>}
      {stage === 'config' && connector && queryConnector(connector.id) && querySources.length > 0 && <button className="data-primary" disabled={!client || catalog.loading || !!catalog.error || !querySources.some(item => item.id === selectedSource)} onClick={() => { const item = querySources.find(item => item.id === selectedSource); if (client && !catalog.loading && !catalog.error && item) onPrep(typeof item.ref === 'string' ? item.ref : item.id); }}>Select</button>}
    </footer>
  </DataDialog>;
}
