import { ErrorBanner } from './ErrorBanner.js';
import { useId, useRef, useState, type FormEvent } from 'react';
import { allowed, useAccess } from './access.js';
import type { CatalogPage, CatalogPhase, ConnectedTable, ConnectionClient, ConnectionInput, DatabaseId } from './connection-client.js';
import { ConnectionForm, credentialsFor, separateSchema } from './ConnectionForm.js';
import { SourcePreview, useConnectionAction } from './ConnectionDetails.js';
import { ConnectorIcon } from './ConnectorIcon.js';
import { DataDialog } from './DataSectionUI.js';
import type { PrepSourceSummary } from './data-prep.js';

interface SetupProps {
  id: DatabaseId; name: string; client?: ConnectionClient;
  sources: PrepSourceSummary[]; loading: boolean; error?: string;
  reload(): void; onBack(): void; onClose(): void; onCreated?(): void; onPrep(source: string): void;
}
interface Selection { database: string; schema: string; table: string }
const empty = { database: '', schema: '', table: '' };
type Catalog = Partial<Record<Exclude<CatalogPhase, 'test'>, CatalogPage>>;

function CatalogSelect({ label, value, page, onChange, disabled }: {
  label: string; value: string; page?: CatalogPage; onChange(value: string): void; disabled: boolean;
}) {
  return <label>{label}<select aria-label={label} value={value} disabled={disabled || !page?.items.length} onChange={event => onChange(event.target.value)}>
    <option value="">{page && !page.items.length ? 'No accessible results' : 'Choose ' + label.toLowerCase()}</option>
    {page?.items.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}
  </select></label>;
}

function TableBrowser({ id, formId, busy, catalog, onList, onSave, onEdit, onMissing }: {
  id: DatabaseId; formId: string; busy: boolean; catalog: Catalog;
  onList(selection: Selection): void; onSave(name: string, selection: Selection): void; onEdit(): void; onMissing(): void;
}) {
  const [manual, setManual] = useState(false), [target, setTarget] = useState(empty);
  const [filter, setFilter] = useState('');
  const schema = separateSchema(id);
  const matches = catalog.tables?.items.filter(item => item.name.toLowerCase().includes(filter.trim().toLowerCase()));
  function select(next: Selection) {
    setTarget(next); setFilter(''); onList(next);
  }
  function update(field: keyof Selection, value: string) {
    setTarget(prev => ({ ...prev, [field]: value })); onEdit();
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = (event.currentTarget.elements.namedItem('sourceName') as HTMLInputElement).value.trim();
    if (busy) return;
    if (!name || !target.database.trim() || schema && !target.schema.trim() || !target.table.trim()) return onMissing();
    if (!manual && !matches?.some(item => item.name === target.table)) return onMissing();
    onSave(name, target);
  }
  return <form id={formId} autoComplete="off" method="post" onSubmit={submit}>
    <div className="db-catalog-heading">
      <strong>Choose a table or view</strong>
      <button type="button" disabled={busy} onClick={() => { setManual(!manual); setTarget(empty); setFilter(''); onList(empty); }}>
        {manual ? 'Browse catalog' : 'Enter names manually'}
      </button>
    </div>
    <fieldset disabled={busy}>
      {manual ? <div className="db-fields">
        <label>Database<input required value={target.database} onChange={e => update('database', e.target.value)} /></label>
        {schema && <label>Schema<input required value={target.schema} onChange={e => update('schema', e.target.value)} /></label>}
        <label>Table or view<input required value={target.table} onChange={e => update('table', e.target.value)} /></label>
      </div> : <>
        <div className="db-fields">
          <CatalogSelect label="Database" value={target.database} page={catalog.databases} disabled={busy} onChange={database => select({ ...empty, database })} />
          {schema && <CatalogSelect label="Schema" value={target.schema} page={catalog.schemas} disabled={busy} onChange={value => select({ ...target, schema: value, table: '' })} />}
        </div>
        {matches && <div className="db-objects">
          <input aria-label="Search tables and views" type="search" value={filter} placeholder="Search tables and views" onChange={event => {
            setFilter(event.target.value); setTarget(prev => ({ ...prev, table: '' }));
          }} />
          <div role="radiogroup" aria-label="Tables and views">
            {matches.map(item => <label key={item.name} className="db-object">
              <input type="radio" name="table" value={item.name} checked={target.table === item.name} required onChange={() => update('table', item.name)} />
              <span>{item.name}</span><small>{item.kind === 'view' ? 'View' : item.kind === 'table' ? 'Table' : 'Table or view'}</small>
            </label>)}
            {!matches.length && <p role="status">{filter ? 'No matches. Try a different search.' : 'No accessible tables or views here.'}</p>}
          </div>
        </div>}
        {Object.values(catalog).some(page => page?.truncated) && <small>Showing up to 200 supported names. Enter an exact name to select an unlisted object.</small>}
        <small>Missing an object? Enter names manually if you have access but cannot list it.</small>
      </>}
      {id === 'snowflake' && <small>Use unquoted Snowflake names. OpenSight converts them to uppercase.</small>}
      <label>Data source name<input name="sourceName" required maxLength={128} pattern="[a-zA-Z0-9_\-]+" placeholder="sales_orders" title="Use letters, digits, underscores and hyphens." />
        <small>Choose a unique name in OpenSight. Saving verifies the fields and encrypts your connection details.</small>
      </label>
    </fieldset>
  </form>;
}

export function DatabaseSetup({ id, name, client, sources, loading, error, reload, onBack, onClose, onCreated, onPrep }: SetupProps) {
  const access = useAccess(), formId = useId();
  const canConnect = access.mode === 'hosted' && !access.embed && allowed(access, 'build') && !!client?.browseConnection;
  // Start in saved mode only when a choice is already available. A late
  // catalog response must never replace an active form or clear its inputs.
  const [create, setCreate] = useState(loading || !!error || sources.length === 0), [selected, setSelected] = useState('');
  const [saved, setSaved] = useState<ConnectedTable>();
  const [catalog, setCatalog] = useState<Catalog>();
  // No credentials in navigation, React state, error output or persistent draft storage.
  const settings = useRef<ConnectionInput | null>(null);
  const { busy, pending, problem, setProblem, run } = useConnectionAction();
  const item = sources.find(source => source.id === selected);
  const ready = !loading && !error && !saved;
  const useSaved = ready && sources.length > 0 && !(canConnect && create);
  const showForm = !saved && canConnect && !useSaved;
  const step = saved ? 2 : catalog ? 1 : 0;

  function testConnection(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!client || !showForm || busy || catalog || !(form.elements.namedItem('consent') as HTMLInputElement).checked) return;
    void run('Testing access and loading databases…', async signal => {
      const connection = credentialsFor(id, form, false);
      await client.browseConnection(id, 'test', connection, true, signal);
      signal.throwIfAborted();
      settings.current = connection;
      form.reset();
      setCatalog({});
      const databases = await client.browseConnection(id, 'databases', connection, true, signal);
      signal.throwIfAborted(); setCatalog({ databases });
    });
  }
  function list({ database, schema }: Selection) {
    const connection = settings.current;
    if (!connection || !client || busy) return;
    setProblem('');
    const { databases, schemas } = catalog ?? {};
    const listSchemas = separateSchema(id) && !schema;
    setCatalog({ databases, ...(schema ? { schemas } : {}) });
    if (!database) return;
    const phase = listSchemas ? 'schemas' : 'tables';
    void run(listSchemas ? 'Loading schemas…' : 'Loading tables and views…', async signal => {
      const page = await client.browseConnection(id, phase, { ...connection, database, ...(schema ? { schema } : {}) }, true, signal);
      signal.throwIfAborted(); setCatalog(prev => ({ ...prev, [phase]: page }));
    });
  }
  function save(sourceName: string, target: Selection) {
    const connection = settings.current;
    if (!client || !catalog || !connection || busy) return;
    if (sources.some(source => source.id === sourceName)) { setProblem('This source name is in use. Choose another name.'); return; }
    void run('Checking fields and saving…', async signal => {
      const receipt = await client.saveConnection(sourceName, id, { ...connection, database: target.database,
        ...(separateSchema(id) ? { schema: target.schema } : {}), table: target.table }, true, signal);
      signal.throwIfAborted();
      settings.current = null;
      setSaved(receipt); onCreated?.();
    });
  }
  function back() {
    if (!catalog) { onBack(); return; }
    settings.current = null; setCatalog(undefined); setProblem('');
  }
  return <DataDialog title={saved ? name + ' connected' : 'Connect to ' + name} icon={<ConnectorIcon id={id} />} onClose={onClose}>
    <div className="data-dialog-body db-setup">
      {!saved && loading && <p role="status">Checking saved sources…</p>}
      {!saved && error && <ErrorBanner>Could not load your saved sources. <button type="button" disabled={busy} onClick={reload}>Retry</button></ErrorBanner>}
      {ready && canConnect && sources.length > 0 && !catalog && <div className="db-modes">
        <button type="button" disabled={busy} aria-pressed={useSaved} onClick={() => { setCreate(false); setProblem(''); }}>Saved sources</button>
        <button type="button" disabled={busy} aria-pressed={showForm} onClick={() => setCreate(true)}>New connection</button>
      </div>}
      {(showForm || saved) && <ol className="db-steps" aria-label="Connection steps">
        {['Connection', 'Choose table', 'Preview'].map((label, i) => <li key={label} aria-current={i === step ? 'step' : undefined} data-done={i < step}>
          <span aria-hidden="true">{i < step ? '✓' : i + 1}</span>{label}
        </li>)}
      </ol>}
      {saved && client ? <>
        <p role="status" className="db-success">Data source saved. Review the fields or preview a sample before creating your dataset.</p>
        <SourcePreview source={saved} client={client} />
      </> : useSaved ? <>
          <label>Configured source<select aria-label={'Configured ' + name + ' source'} value={selected} onChange={event => setSelected(event.target.value)}>
            <option value="">Choose a source</option>{sources.map(source => <option key={source.id} value={source.id}>{source.name ?? source.id}</option>)}
          </select></label>
          <p role="note">Previewing, querying or refreshing data can incur charges from your provider.</p>
        </> : !showForm ? ready && <>
          <p role="status">To connect a table or view, open a hosted workspace with author access.</p>
          <p>{id === 'snowflake' ? 'Bring your account identifier, warehouse, role and a programmatic or OAuth access token.'
            : id === 'athena' ? 'Bring your AWS credentials, region, catalog, workgroup and S3 result location.'
            : 'Bring a public database hostname, initial database and read-only login. Private databases need operator setup.'}</p>
          <p>Testing, browsing and reading data can incur charges.</p>
        </> : catalog ? <TableBrowser id={id} formId={formId} busy={busy} catalog={catalog} onList={list} onSave={save} onEdit={() => setProblem('')} onMissing={() => setProblem('Choose a table or view and enter a unique data source name.')} />
          : <ConnectionForm id={id} formId={formId} busy={busy} onSubmit={testConnection} />}
      {pending && <p role="status">{pending}</p>}
      {problem && <ErrorBanner>{problem}</ErrorBanner>}
    </div>
    <footer>
      {!saved && <button disabled={busy} onClick={back}>Back</button>}
      <button onClick={onClose}>{saved ? 'Done' : 'Cancel'}</button>
      {showForm && <button type="submit" className="data-primary" form={formId} disabled={busy}>{catalog ? 'Save source' : 'Test connection'}</button>}
      {useSaved && <button className="data-primary" disabled={!item} onClick={() => { if (item) onPrep(typeof item.ref === 'string' ? item.ref : item.id); }}>Select</button>}
      {saved && <button className="data-primary" onClick={() => onPrep(saved.id)}>Create dataset</button>}
    </footer>
  </DataDialog>;
}
