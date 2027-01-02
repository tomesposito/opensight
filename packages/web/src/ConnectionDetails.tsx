import { ErrorBanner } from './ErrorBanner.js';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useAccess, allowed } from './access.js';
import type { ConnectedTable, ConnectionClient, DatabaseId, TablePreview } from './connection-client.js';
import { ConnectorIcon } from './ConnectorIcon.js';
import { ConnectionForm, credentialsFor } from './ConnectionForm.js';
import { DataDialog, DataTable } from './DataSectionUI.js';
import { queryConnector } from './query-connectors.js';

export function connectionError(error: unknown) {
  // Provider and network messages can contain credentials or private endpoint details.
  switch (error && typeof error === 'object' && 'errorCode' in error && error.errorCode) {
    case 'SNOWFLAKE_AUTH_FAILED': return 'Snowflake declined the token. Check its type, expiration, role and network policy.';
    case 'SNOWFLAKE_STATEMENT_FAILED': return 'Check warehouse and object names. Your role needs usage privileges and permission to read the table.';
    case 'SNOWFLAKE_CONNECTION_FAILED': return 'Check the account identifier and network policy. IPv6-only workspaces need a dual-stack Snowflake endpoint.';
    case 'SNOWFLAKE_SETTINGS_INVALID': return 'Check the account identifier, unquoted object names and token.';
    case 'ATHENA_AUTH_FAILED': return 'Check your AWS credentials, session expiration and permissions for this workgroup and catalog.';
    case 'ATHENA_WORKGROUP_INVALID': return 'Use an enabled Athena engine v3 workgroup with a scan cutoff and matching S3 output location.';
    case 'ATHENA_CONNECTION_FAILED': return 'Check the AWS region and your workspace’s access to Athena.';
    case 'ATHENA_TABLE_UNAVAILABLE': return 'Check that your credentials can read this catalog, database and table.';
    case 'ATHENA_SETTINGS_INVALID': return 'Check your AWS region, workgroup, catalog, S3 output location and credentials.';
    case 'RELATIONAL_ENDPOINT_DENIED': return 'Use a public DNS hostname and the standard database port. Private endpoints need operator setup.';
    case 'RELATIONAL_CONNECTION_FAILED': return 'Check the host, database and certificate. Ask your operator to verify outbound database access from this workspace.';
    case 'RELATIONAL_AUTH_FAILED': return 'Sign-in failed. Check your database username, password and access to the selected database.';
    case 'RELATIONAL_QUERY_FAILED': return 'Check the selected database, object name and permissions to read it.';
    case 'RELATIONAL_SETTINGS_INVALID': case 'PERSONAL_SETTINGS_INVALID': return 'Check each connection field and use simple object names.';
    case 'ATHENA_UNSUPPORTED_COLUMNS': case 'SNOWFLAKE_UNSUPPORTED_COLUMNS': case 'RELATIONAL_UNSUPPORTED_COLUMNS':
      return 'Try a view with simple field names and supported columns such as text, numbers, booleans and dates.';
    case 'SOURCE_BINDING_CHANGED': return 'The table columns have changed. Create a new source instead of updating these credentials.';
    case 'METADATA_CONFLICT': return 'The source name is in use or the saved version changed. Choose a unique name or reload your sources.';
    case 'SOURCE_ACCESS_DENIED': case 'METADATA_REVISED': return 'Workspace access changed. Reload your data sources and try again.';
    case 'EXECUTION_CANCELLED': return 'The request was interrupted. Check saved sources before retrying.';
    default: return 'Could not complete the request. Check the connection settings, access and saved sources before retrying.';
  }
}

export function useConnectionAction() {
  const [problem, setProblem] = useState(''), [pending, setPending] = useState('');
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => { active.current?.abort(); }, []);
  async function run(message: string, work: (signal: AbortSignal) => Promise<void>) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(message); setProblem('');
    try {
      await work(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) setProblem(connectionError(error));
    } finally {
      if (!controller.signal.aborted) setPending('');
      active.current = null;
    }
  }
  return { busy: !!pending, pending, problem, setProblem, run };
}

export function SourcePreview({ source, client }: { source: ConnectedTable; client: Pick<ConnectionClient, 'previewConnection'> }) {
  const [preview, setPreview] = useState<TablePreview>();
  const { run, busy, problem } = useConnectionAction();
  return <>
    <div className="db-preview-heading">
      <div><strong>{source.id}</strong><small>{source.columns.length} {source.columns.length === 1 ? 'field' : 'fields'}</small></div>
      <button disabled={busy} onClick={() => void run('Loading preview…', async signal => {
        setPreview(undefined);
        const result = await client.previewConnection(source.id, signal);
        signal.throwIfAborted(); setPreview(result);
      })}>{busy ? 'Loading preview…' : preview ? 'Refresh preview' : 'Preview data'}</button>
    </div>
    <small>Preview shows up to 10 rows. The provider may scan more data. Preview and data preparation can incur charges.</small>
    {problem && <ErrorBanner>{problem}</ErrorBanner>}
    {preview ? <DataTable headings={preview.columns.map(c => c.name)} empty={!preview.rows.length ? 'The table returned no rows.' : undefined}>
      {preview.rows.map((row, index) => <tr key={index}>{preview.columns.map(({ name }) =>
        <td key={name}>{row[name] === null ? <em>NULL</em> : String(row[name])}</td>)}</tr>)}
    </DataTable> : <DataTable headings={['Field', 'Type']}>{source.columns.map(column =>
      <tr key={column.name}><td>{column.name}</td><td>{column.type}</td></tr>)}</DataTable>}
  </>;
}

export function ManageConnection({ id, source, client, onClose, onChanged, onPrep }: {
  id: DatabaseId; source: ConnectedTable & { version: number }; client: ConnectionClient;
  onClose(): void; onChanged(): void; onPrep(): void;
}) {
  const access = useAccess(), formId = useId();
  const [mode, setMode] = useState<'summary' | 'update' | 'retire'>('summary');
  const [updated, setUpdated] = useState(false);
  const { run, pending, busy, problem, setProblem } = useConnectionAction();
  if (access.mode !== 'hosted' || access.embed || !allowed(access, 'build')) return null;
  function update(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!(form.elements.namedItem('consent') as HTMLInputElement).checked) return;
    void run('Testing new credentials…', async signal => {
      await client.updateCredentials(source.id, source.version, credentialsFor(id, form, true), true, signal);
      signal.throwIfAborted();
      form.reset(); setMode('summary'); setUpdated(true); onChanged();
    });
  }
  const name = queryConnector(id)?.name;
  return <DataDialog title={'Manage ' + name + ' connection'} icon={<ConnectorIcon id={id} />} onClose={onClose}>
    <div className="data-dialog-body db-setup">
      {mode === 'summary' ? <>
        {updated && <p role="status" className="db-success">Credentials verified and updated.</p>}
        <SourcePreview client={client} source={source} />
        <div className="db-manage"><button onClick={() => setMode('update')}>Update credentials</button>
          <button onClick={() => setMode('retire')}>Remove connection</button></div>
      </> : mode === 'update' ? <>
        <p>OpenSight will test access to <strong>{source.id}</strong> and verify the same fields before replacing the credentials.</p>
        <ConnectionForm id={id} busy={busy} formId={formId} update onSubmit={update} />
      </> : <p>Remove <strong>{source.id}</strong> and delete its stored credentials? Datasets that use it will stop working. This cannot be undone.</p>}
      {pending && <p role="status">{pending}</p>}
      {problem && <ErrorBanner>{problem}</ErrorBanner>}
    </div>
    <footer>
      {mode === 'summary' ? <><button onClick={onClose}>Done</button><button className="data-primary" onClick={onPrep}>Create dataset</button></> :
        <button disabled={busy} onClick={() => { setProblem(''); setMode('summary'); }}>Cancel</button>}
      {mode === 'update' && <button type="submit" className="data-primary" disabled={busy} form={formId}>Test and update</button>}
      {mode === 'retire' && <button className="data-danger" disabled={busy} onClick={() => void run('Removing connection…', async signal => {
        await client.retireConnection(source.id, source.version, signal);
        signal.throwIfAborted(); onClose(); onChanged();
      })}>Remove connection</button>}
    </footer>
  </DataDialog>;
}
