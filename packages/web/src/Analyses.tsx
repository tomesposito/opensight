import { ErrorBanner } from './ErrorBanner.js';
import { useEffect, useMemo, useState } from 'react';
import { useAccess } from './access.js';
import { AppLink, type Navigate } from './AppNavigation.js';
import { LocalDrafts } from './LocalDrafts.js';
import { EmptyPageState } from './LocalEmptyState.js';
import { CollectionPage } from './CollectionPage.js';
import { browserDraftStorage, createDraftStore, draftStorageError, draftStorageKey } from './local-drafts.js';
import type { createApiClient, HostedAnalysisSummary } from './api-client.js';

/** Hosted analyses saved in this workspace (#471): opening one reopens it in
 * the editor under the normal session, at the revision that was saved. */
export function HostedAnalyses({ navigate, client }: { navigate: Navigate; client?: Pick<ReturnType<typeof createApiClient>, 'listHostedAnalyses'> }) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ items?: HostedAnalysisSummary[]; error?: string }>();
  useEffect(() => {
    const abort = new AbortController(); setState(undefined);
    if (!client?.listHostedAnalyses) { setState({ error: 'HOSTED_API_REQUIRED: Analysis collection is unavailable.' }); return; }
    void client.listHostedAnalyses(abort.signal).then(items => { if (!abort.signal.aborted) setState({ items }); })
      .catch((error: unknown) => { if (!abort.signal.aborted) setState({ error: error instanceof Error ? error.message : String(error) }); });
    return () => abort.abort();
  }, [client, attempt]);
  return <section aria-label="Hosted analyses">
    <h2>Saved in this workspace</h2>
    {!state && <p role="status">Loading hosted analyses…</p>}
    {state?.error && <ErrorBanner>{state.error}</ErrorBanner>}
    {state?.items?.length === 0 && <p>No hosted analyses are saved in this workspace yet. Analyses you save here, or an agent saves for you, will appear in this list.</p>}
    {!!state?.items?.length && <ul className="dashboard-collection">{state.items.map(item => <li key={item.id}><AppLink to={{ page: 'author', analysisId: item.id }} navigate={navigate}>{item.name}</AppLink></li>)}</ul>}
    <button type="button" onClick={() => setAttempt(value => value + 1)}>Refresh hosted analyses</button>
  </section>;
}

export function Analyses({ navigate, client }: { navigate: Navigate; client?: Pick<ReturnType<typeof createApiClient>, 'listHostedAnalyses'> }) {
  const access = useAccess(), key = draftStorageKey(access);
  const store = useMemo(() => createDraftStore(access.embed?.storage ?? browserDraftStorage, access), [key]);
  const read = () => {
    try { return { entries: store.list(), message: '' }; }
    catch (error) { return { entries: [], message: draftStorageError(error) }; }
  };
  const [state, setState] = useState(read);
  const change = (action: () => void) => {
    try { action(); setState(read()); }
    catch (error) { setState(previous => ({ ...previous, message: draftStorageError(error) })); }
  };
  const empty = !state.entries.length && !state.message;
  const createAnalysis = <AppLink className="primary-button" to={{ page: 'author', newAnalysis: true }} navigate={navigate}>New analysis</AppLink>;
  return <div className="analyses-home"><CollectionPage title="My analyses" introduction="Create interactive analyses" description="Explore your data with charts and tables. Save drafts on this device and export definitions to share your work." actions={(!empty || access.mode === 'hosted') && createAnalysis}>
    {access.mode === 'hosted' && <><HostedAnalyses navigate={navigate} client={client} />{empty && <p>{createAnalysis}</p>}</>}
    {empty && access.mode !== 'hosted' && <EmptyPageState guidance="Create your first analysis and find it here.">{createAnalysis}<button type="button" className="empty-state-secondary" onClick={() => setState(read())}>Refresh drafts</button></EmptyPageState>}
    {state.message && <ErrorBanner>{state.message}</ErrorBanner>}
    {!empty && <LocalDrafts expanded entries={state.entries} onRefresh={() => setState(read())} onOpen={draftId => navigate({ page: 'author', draftId })} onRename={(id, name) => change(() => { store.rename(id, name); })} onDelete={id => change(() => store.delete(id))} />}
  </CollectionPage></div>;
}
