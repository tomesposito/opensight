import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { allowed, useAccess } from './access.js';
import type { ConnectedTable, createApiClient, SnowflakeConnection } from './api-client.js';
import type { PrepSourceSummary } from './data-prep.js';
import { ConnectorIcon } from './ConnectorIcon.js';
import { DataDialog, DataTable } from './DataSectionUI.js';

type Connect = ReturnType<typeof createApiClient>['connectSnowflake'];
interface SetupProps {
  connect?: Connect;
  sources: PrepSourceSummary[];
  loading: boolean;
  error?: string;
  reload(): void;
  onBack(): void;
  onClose(): void;
  onCreated?(): void;
  onPrep(source: string): void;
}

function failure(error: unknown) {
  // Neither provider nor network errors can be assumed safe to display.
  switch (error && typeof error === 'object' && 'errorCode' in error && error.errorCode) {
    case 'SNOWFLAKE_AUTH_FAILED': return 'Snowflake declined the token. Check its type, expiration, role and network policy.';
    case 'SNOWFLAKE_STATEMENT_FAILED': return 'Check the warehouse, database, schema and table. Your role needs usage privileges and permission to read the table.';
    case 'SNOWFLAKE_UNSUPPORTED_COLUMNS': return 'Try a view with up to 256 distinct uppercase fields containing text, numbers, booleans, dates or timestamps.';
    case 'SNOWFLAKE_SETTINGS_INVALID': return 'Check the account identifier, unquoted object names and access token.';
    case 'SNOWFLAKE_CONNECTION_FAILED': return 'Could not reach or verify Snowflake. Check the account identifier and network policy. IPv6-only workspaces need a dual-stack Snowflake endpoint.';
    case 'METADATA_CONFLICT': return 'This source name is in use. Choose another name or use the saved source.';
    case 'SOURCE_ACCESS_DENIED': case 'METADATA_REVISED': return 'Your workspace access changed. Reload your data sources and try again.';
    case 'EXECUTION_CANCELLED': return 'The check was interrupted. Check the warehouse status and your saved sources before trying again.';
    default: return 'Could not confirm the connection. Check your saved sources before trying again.';
  }
}

const identifier = { required: true, maxLength: 255, pattern: '[A-Za-z_][A-Za-z0-9_$]*',
  title: 'Start with a letter or underscore. Use letters, digits, underscores and dollar signs.' };

function NewConnection({ formId, busy, onSubmit }: {
  formId: string; busy: boolean; onSubmit(event: FormEvent<HTMLFormElement>): void;
}) {
  const [oauth, setOAuth] = useState(false);
  return <form id={formId} method="post" autoComplete="off" onSubmit={onSubmit}>
    <fieldset disabled={busy}>
      <legend>Connection details</legend>
      <div className="snowflake-fields">
        <label>Data source name<input name="sourceName" required maxLength={128} pattern="[a-zA-Z0-9_\-]+" placeholder="sales_orders" title="Use letters, digits, underscores and hyphens." />
          <small>Choose a unique name using letters, digits, underscores or hyphens.</small></label>
        <label>Account identifier<input name="account" required maxLength={63} placeholder="myorg-myaccount" pattern="[a-zA-Z0-9]+-[a-zA-Z0-9](?:[a-zA-Z0-9\-]*[a-zA-Z0-9])?" title="Enter organization-account without the domain." spellCheck={false} />
          <small>Enter organization-account without .snowflakecomputing.com. Replace underscores with hyphens.</small></label>
      </div>
      <div className="snowflake-fields">
        <label>Warehouse<input name="warehouse" {...identifier} placeholder="COMPUTE_WH" /></label>
        <label>Role<input name="role" {...identifier} placeholder="ANALYST" /></label>
      </div>
      <div className="snowflake-fields">
        <label>Database<input name="database" {...identifier} placeholder="SALES" /></label>
        <label>Schema<input name="schema" {...identifier} defaultValue="PUBLIC" /></label>
        <label>Table or view<input name="table" {...identifier} placeholder="ORDERS" /></label>
      </div>
      <small>Use unquoted Snowflake names. OpenSight converts them to uppercase.</small>
    </fieldset>
    <fieldset disabled={busy}>
      <legend>Authentication</legend>
      <div className="snowflake-fields">
        <label>Token type<select name="tokenType" onChange={event => setOAuth(event.target.value === 'OAUTH')}>
          <option value="PROGRAMMATIC_ACCESS_TOKEN">Programmatic access token</option><option value="OAUTH">OAuth access token</option>
        </select></label>
        <label>Access token<input key={String(oauth)} name="token" type="password" required autoComplete="new-password" spellCheck={false} maxLength={8192} placeholder="Paste your token" /></label>
      </div>
      <small>Use a read-only role. Your token is encrypted and saved for your account only.{' '}
        <a href={oauth ? 'https://docs.snowflake.com/en/developer-guide/sql-api/authenticating' : 'https://docs.snowflake.com/en/user-guide/programmatic-access-tokens#generating-a-programmatic-access-token'}
          target="_blank" rel="noopener noreferrer">{oauth ? 'About Snowflake OAuth' : 'How to generate a token'}</a>
      </small>
    </fieldset>
    <label className="snowflake-consent"><input type="checkbox" name="consent" required disabled={busy} />
      <span>I authorize the test and future reads, which can incur Snowflake charges. This test checks column names and types without returning rows.</span>
    </label>
  </form>;
}

export function SnowflakeSetup({ connect, sources, loading, error, reload, onBack, onClose, onCreated, onPrep }: SetupProps) {
  const access = useAccess(), formId = useId();
  const canConnect = access.mode === 'hosted' && !access.embed && allowed(access, 'build') && !!connect;
  const [create, setCreate] = useState(false), [selected, setSelected] = useState('');
  const [saved, setSaved] = useState<ConnectedTable>(), [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false), pending = useRef<AbortController | null>(null);
  useEffect(() => () => { pending.current?.abort(); }, [connect]);
  const item = sources.find(source => source.id === selected);
  const ready = !loading && !error && !saved;
  const useSaved = ready && sources.length > 0 && !(canConnect && create);
  const showForm = ready && canConnect && !useSaved;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || !showForm || !connect) return;
    const fields = event.currentTarget.elements;
    const input = (name: string) => fields.namedItem(name) as HTMLInputElement;
    const value = (name: string) => input(name).value.trim();
    if (!input('consent').checked) return;
    const id = value('sourceName');
    if (sources.some(source => source.id === id)) { setProblem(failure({ errorCode: 'METADATA_CONFLICT' })); return; }
    const connection: SnowflakeConnection = {
      account: value('account'), warehouse: value('warehouse'), database: value('database'),
      schema: value('schema'), table: value('table'), role: value('role'),
      tokenType: value('tokenType') === 'OAUTH' ? 'OAUTH' : 'PROGRAMMATIC_ACCESS_TOKEN', token: value('token'),
    };
    const controller = new AbortController();
    pending.current = controller;
    setProblem(''); setBusy(true);
    try {
      const receipt = await connect(id, connection, true, controller.signal);
      if (controller.signal.aborted) return;
      input('token').value = '';
      setSaved(receipt); onCreated?.();
    } catch (e) {
      if (!controller.signal.aborted) setProblem(failure(e));
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return <DataDialog title={saved ? 'Snowflake connected' : 'Connect to Snowflake'} icon={<ConnectorIcon id="snowflake" />} onClose={onClose}>
    <div className="data-dialog-body snowflake-setup">
      {saved ? <>
        <p role="status"><strong>{saved.id}</strong> is saved. Snowflake returned {saved.columns.length} {saved.columns.length === 1 ? 'field' : 'fields'}.</p>
        <DataTable headings={['Field', 'Type']}>{saved.columns.map(column => <tr key={column.name}><td>{column.name}</td><td>{column.type}</td></tr>)}</DataTable>
        <p>Opening data preparation can run a preview and incur Snowflake charges.</p>
      </> : loading ? <p role="status">Checking saved sources…</p> : error ? <p role="alert">Could not load your saved sources. <button onClick={reload}>Retry</button></p> : <>
        {canConnect && sources.length > 0 && <div className="snowflake-modes">
          <button type="button" disabled={busy} aria-pressed={useSaved} onClick={() => { setCreate(false); setProblem(''); }}>Saved sources</button>
          <button type="button" disabled={busy} aria-pressed={showForm} onClick={() => setCreate(true)}>New connection</button>
        </div>}
        {useSaved ? <>
          <label>Configured source<select aria-label="Configured Snowflake source" value={selected} onChange={event => setSelected(event.target.value)}>
            <option value="">Choose a source</option>{sources.map(source => <option key={source.id} value={source.id}>{source.name ?? source.id}</option>)}
          </select></label>
          <p role="note">Previewing, querying or refreshing data can incur charges from Snowflake.</p>
        </> : showForm ? <NewConnection formId={formId} busy={busy} onSubmit={submit} /> : <>
          <p role="status">To connect a table or view, open a hosted workspace with author access.</p>
          <p>Have your Snowflake account identifier, warehouse, role, database, schema and table ready. You’ll need a programmatic or OAuth access token.</p>
          <p>Testing and reading a table can incur Snowflake charges.</p>
        </>}
        {problem && <p role="alert">{problem}</p>}
      </>}
    </div>
    <footer>
      {!saved && <button disabled={busy} onClick={onBack}>Back</button>}
      <button onClick={onClose}>{saved ? 'Done' : 'Cancel'}</button>
      {showForm && <button type="submit" className="data-primary" form={formId} disabled={busy}>{busy ? 'Connecting…' : 'Test and connect'}</button>}
      {useSaved && <button className="data-primary" disabled={!item} onClick={() => { if (item) onPrep(typeof item.ref === 'string' ? item.ref : item.id); }}>Select</button>}
      {saved && <button className="data-primary" onClick={() => onPrep(saved.id)}>Open data preparation</button>}
    </footer>
  </DataDialog>;
}
