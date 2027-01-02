import { ErrorBanner } from './ErrorBanner.js';
import { ErrorReporting } from './ErrorReporting.js';
import { EmbeddedAnalysis } from './EmbeddedAnalysis.js';
import { AskOPage } from './AskOPage.js';
import { McpConnections } from './McpConnections.js';
import { BillingPage } from './TrialBilling.js';
import { Notebooks } from './Notebooks.js';
import { MetricDetail } from './MetricSubscriptions.js';
import { Ideas } from './Ideas.js';
import { PublishedDashboard } from './PublishedDashboard.js';
import { DataPrep } from './DataPrep.js';
import { DatasetDetail } from './DatasetDetail.js';
import { emptyDraft, type AuthorDraft } from './authoring.js';
import { DataLanding } from './DataLanding.js';
import { CreateDatasetDialog } from './CreateDatasetDialog.js';
import { useDataCatalog } from './data-section.js';
import { UserManagement } from './UserManagement.js';
import { AuthoringContext, RendererContext } from './renderer.js';
import { AISettings } from './AISettings.js';
import { Dashboard } from './Dashboard.js';
import { useAccess, allowed } from './access.js';
import { OrganizationNotice } from './OrganizationNotice.js';
import { useEffect, useState, type ReactNode } from 'react';
import type { Fixture } from './model.js';
import type { AuthorDataset } from './authoring.js';
import { Author } from './Author.js';
import { SecurityNotice } from './SecurityNotice.js';
import { AutomationNotice } from './AutomationNotice.js';
import { JobManagement } from './JobManagement.js';
import type { createApiClient } from './api-client.js';
import type { ResourceKind } from './api-client.js';
import { buildApiPreview } from './api-preview.js';
import { Analyses } from './Analyses.js';
import { CreateAnalysisDialog } from './CreateAnalysisDialog.js';
import { AppLink, AppNavigation, useAppRoute } from './AppNavigation.js';
import { pages, recordRecentPage, routeSurface, routeProblem, type Page } from './app-navigation.js';
import { browserDraftStorage, createDraftStore, draftStorageKey } from './local-drafts.js';
import { ToastProvider } from './Toasts.js';
import { BackToTop } from './BackToTop.js';
import { CommandPaletteProvider } from './CommandPalette.js';
import { GlobalSearchProvider } from './GlobalSearch.js';
import { LocalEmptyState } from './LocalEmptyState.js';
import { Dashboards, HostedDashboards } from './Dashboards.js';
import { FolderEmptyState, MyStuff } from './NavigationPages.js';

/** Access-gated route notice: a centered card, not a bare paragraph, so a blocked
 *  page still feels finished (issue #108 polish). */
export function RouteNotice({ problem }: { problem: string }) {
  return <ErrorBanner as="div" className="route-notice"><span aria-hidden="true"><svg width="30" height="30" viewBox="0 0 24 24" focusable="false"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M12 11v5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /><circle cx="12" cy="7.5" r="1.2" fill="currentColor" /></svg></span><p>{problem}</p></ErrorBanner>;
}

export function Application(props: { api: ReturnType<typeof createApiClient>; fixtures: Fixture[] }) {
  const access = useAccess();
  return <ToastProvider key={draftStorageKey(access)}><ErrorReporting api={props.api}><ApplicationWorkspace {...props} /></ErrorReporting></ToastProvider>;
}

function ApplicationWorkspace({ api, fixtures }: { api: ReturnType<typeof createApiClient>; fixtures: Fixture[] }) {
  const access = useAccess();
  const connected = access.mode === 'hosted' || access.mode === 'local';
  const { route, navigate, entry, routePending, routeError } = useAppRoute();
  const [dialog, setDialog] = useState<{ scope: number; start: 'dataset' | 'source' }>();
  const [authorDataset, setAuthorDataset] = useState<AuthorDataset>();
  const [newAnalysisChoice, setNewAnalysisChoice] = useState<{ entry: number; dataset?: AuthorDataset; initialDraft?: AuthorDraft }>();
  const [sampleLoaded, setSampleLoaded] = useState(false);
  const [fixtureId, setFixtureId] = useState(access.mode === 'demo' ? fixtures.find(f => f.id === 'renderable-sales')?.id ?? fixtures[0]?.id : fixtures[0]?.id);
  const fixture = fixtures.find(f => f.id === fixtureId);
  const sample = fixtures.find(f => f.id === 'renderable-sales');
  const mode = route?.page;
  const problem = mode && routeProblem(access, mode);
  const [visitedPages, setVisitedPages] = useState<Page[]>([]);
  useEffect(() => { setVisitedPages(previous => recordRecentPage(previous, mode, access)); }, [mode, access]);
  const recentPages = visitedPages.filter(page => page !== mode && !routeProblem(access, page)).slice(0, 5);
  const activeSurface = route && routeSurface(access, route);
  const dataPage = activeSurface === 'visible' && !problem && !routeError &&
    (mode === 'data-sources' || (mode === 'data' && !route?.datasetId));
  const catalog = useDataCatalog(dataPage && connected ? api : undefined, dataPage ? mode : undefined);
  // Scope creation to the active page without a mount effect that could
  // dismiss an action taken before the first catalog response.
  const creation = dialog?.scope === catalog.scope ? dialog.start : undefined;
  const setCreation = (start?: 'dataset' | 'source') => setDialog(start && { scope: catalog.scope, start });
  const authoring = access.embed?.surface?.actions.authoring ?? 'visible';
  const choosingDataset = activeSurface === 'visible' && !problem && route?.page === 'author' && route.newAnalysis && newAnalysisChoice?.entry !== entry;
  useEffect(() => { if (typeof document !== 'undefined') document.title = `${route ? pages[route.page].title : 'Page not found'} · OpenSight`; }, [mode]);
  const editing = activeSurface === 'visible' && mode === 'author' && !choosingDataset && !problem;
  const identity = (title?: ReactNode) => <>
    <AppNavigation route={route} navigate={navigate} recentPages={recentPages}>{title}{!problem && (mode === 'fixtures' || mode === 'api') && <label className="fixture-picker">Definition example<select value={fixtureId} onChange={event => setFixtureId(event.target.value)}>{fixtures.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}</select></label>}</AppNavigation>
    {access.mode === 'local' && <aside className="fixture-demo-banner workspace-banner" aria-label="Local data workspace"><span><strong>Local workspace</strong> · Files stay on this computer · Uploads survive restarts and expire after 24 hours</span>{sampleLoaded && <><span>Sample sales data loaded · Synthetic data</span><button type="button" onClick={() => setSampleLoaded(false)}>Remove sample data</button></>}</aside>}
  </>;
  const content = () => {
    if (routePending && !route) return <p role="status">Checking access…</p>;
    if (routeError) return <RouteNotice problem={routeError} />;
    if (!route) return <section className="not-found-page"><h1>Page not found</h1><p>Choose a section in the navigation to continue.</p><AppLink to={{ page: 'home' }} navigate={navigate}>Go to Home</AppLink></section>;
    if (activeSurface === 'hidden') return <p role="status">This page is unavailable in this embed.</p>;
    if (activeSurface === 'disabled') return <button type="button" disabled>{pages[route.page].title}</button>;
    if (problem) return <RouteNotice problem={problem} />;
    switch (route.page) {
      case 'ask-o': return <AskOPage client={api} />;
      case 'home': if (access.mode === 'hosted') return <section className="home-page" aria-label="Home"><HostedDashboards home client={api} navigate={navigate} /></section>;
      return <section className="home-page" aria-label="Home">{access.mode === 'local' && !sampleLoaded ? <LocalEmptyState onSources={() => navigate({ page: 'data-sources' })} onSample={() => setSampleLoaded(true)} /> : sample ? <Dashboard key="sample" fixture={sample} sample /> : <p role="status">The sample dashboard is not included in this build. Ask the operator to restore the pinned sales sample.</p>}</section>;
      case 'dashboards': return access.mode === 'hosted' && route.dashboardId ? <PublishedDashboard key={route.dashboardId} id={route.dashboardId} client={api} navigate={navigate} /> : <Dashboards navigate={navigate} client={api} />;
      case 'notebooks': return <Notebooks key={route.notebookId ?? 'list'} id={route.notebookId} client={connected ? api : undefined} onOpen={notebookId => navigate({ page: 'notebooks', ...(notebookId ? { notebookId } : {}) })} />;
      case 'metric': return <MetricDetail key={route.metricId} id={route.metricId ?? ''} client={access.mode === 'hosted' ? api : undefined} />;
      case 'ideas': return <Ideas client={access.mode === 'hosted' ? api : undefined} surface={route.ideaSurface ?? 'ideas'} />;
      case 'my-stuff': return <MyStuff recentPages={recentPages} navigate={navigate} />;
      case 'my-folders': return <FolderEmptyState shared={false} navigate={navigate} />;
      case 'shared-folders': return <FolderEmptyState shared navigate={navigate} />;
      case 'analyses': return <Analyses navigate={navigate} client={api} />;
      case 'author': if (route.analysisId) return <EmbeddedAnalysis key={route.analysisId} id={route.analysisId} navigate={navigate} client={api} />;
      return choosingDataset ? <Analyses navigate={navigate} client={api} /> : <Author key={entry} renderIdentity={identity} sampleLoaded={sampleLoaded} onTrySample={() => setSampleLoaded(true)} inApp draftId={route.draftId} newAnalysis={route.newAnalysis} initialDraft={route.newAnalysis ? newAnalysisChoice?.initialDraft : undefined} onDraftChange={draftId => navigate({ page: 'author', draftId }, true)} onSources={() => navigate({ page: 'data-sources' })} onDatasetChange={setAuthorDataset} dataset={route.draftId ? undefined : route.newAnalysis ? newAnalysisChoice?.dataset : authorDataset} onPrep={() => navigate({ page: 'data-prep' })} client={connected ? api : undefined} />;
      case 'data': if (route.datasetId) return <DatasetDetail key={route.datasetId} datasetId={route.datasetId} client={connected ? api : undefined} navigate={navigate} onGenerate={dataset => { const draftId = createDraftStore(access.embed?.storage ?? browserDraftStorage, access).save({ ...emptyDraft(), dataset }); navigate({ page: 'author', draftId }); }} />;
      // Data sources is a bookmarkable tab of the Data landing page.
      // falls through
      case 'data-sources': return <DataLanding key={catalog.scope} catalog={catalog} onSuggestIdea={() => navigate({ page: 'ideas', ideaSurface: 'data-empty' })} initialTab={route.page === 'data-sources' ? 'Data sources' : 'Datasets'} client={connected ? api : undefined} onCreate={() => setCreation('dataset')} onCreateSource={() => setCreation('source')} onOpen={dataset => navigate({ page: 'data', datasetId: dataset.dataSetId })} onEdit={dataset => navigate({ page: 'data-prep', datasetId: dataset.dataSetId })} onPrep={source => navigate({ page: 'data-prep', sourceId: source.id })} />;
      case 'data-prep': return <DataPrep key={entry} initialSource={route.baseDatasetId ? { dataset: route.baseDatasetId } : route.sourceId} initialDatasetId={route.datasetId} onDatasets={() => navigate({ page: 'data' })} onSaved={dataset => navigate({ page: 'data', datasetId: dataset.dataSetId })} onBuild={access.mode === 'local' ? dataset => { setAuthorDataset(dataset); navigate({ page: 'author' }); } : undefined} client={connected ? api : undefined} onSources={() => navigate({ page: 'data-sources' })} onAuthor={() => navigate({ page: 'author' })} />;
      case 'mcp-connections': return <McpConnections client={api} />;
      case 'billing': return <BillingPage client={api} />;
      case 'users': return <UserManagement client={api} />;
      case 'ai-settings': return <AISettings client={api} />;
      case 'organization': return <OrganizationNotice />;
      case 'security': return <SecurityNotice />;
      case 'automation': return access.mode === 'hosted' ? <JobManagement client={api} /> : <AutomationNotice />;
      case 'api': return <ApiExplorer key={fixtureId} example={fixture} api={api} fixtures={fixtures} />;
      case 'fixtures': return fixture ? <Dashboard key={fixture.id} fixture={fixture} /> : <p role="status">No definition examples are included in this build. Use API definition preview to load a definition from a hosted API.</p>;
    }
  };
  const workspace = <div className="app-shell" data-embed-navigation={access.embed?.surface?.menus.navigation} data-embed-header={access.embed?.surface?.chrome.header} data-workspace={access.mode} data-page={mode}>
    {!editing && identity()}
    <main className={mode === 'author' && !choosingDataset ? 'author-main' : undefined}><RendererContext.Provider value={access.session?.renderer}><AuthoringContext.Provider value={mode === 'author'}>{content()}</AuthoringContext.Provider></RendererContext.Provider></main>
    {choosingDataset && <CreateAnalysisDialog client={connected ? api : undefined} sampleAvailable={access.mode === 'demo' || sampleLoaded} offline={!connected}
      onSelect={(dataset, initialDraft) => { setAuthorDataset(dataset); setNewAnalysisChoice({ entry, dataset, initialDraft }); }}
      onCreateDataset={() => navigate({ page: 'data', createDataset: true })}
      onClose={() => navigate({ page: 'analyses' }, true)} />}
    {authoring === 'visible' && dataPage && (creation || route?.createDataset) && <CreateDatasetDialog key={catalog.scope} catalog={catalog} onCreated={catalog.reload} client={connected ? api : undefined} start={creation ?? 'dataset'} onClose={() => { setCreation(undefined); if (route?.createDataset) navigate({ page: 'data' }, true); }} onPrep={sourceId => { setCreation(undefined); navigate({ page: 'data-prep', sourceId }); }} />}
    <footer className="app-footer">OpenSight · Local rendering preview · visual fidelity not measured</footer>
    <BackToTop />
  </div>;
  if (access.embed?.surface && access.embed.surface.menus.navigation !== 'visible') return workspace;
  return <CommandPaletteProvider navigate={navigate}>{authoring === 'visible'
    ? <GlobalSearchProvider navigate={navigate}>{workspace}</GlobalSearchProvider> : workspace}</CommandPaletteProvider>;
}

function ApiExplorer({ example, api, fixtures }: { example?: Fixture; api: ReturnType<typeof createApiClient>; fixtures: Fixture[] }) {
  const access = useAccess();
  const [kind, setKind] = useState<ResourceKind>(allowed(access, 'build') ? example?.apiResource?.kind ?? 'analysis' : 'dashboard');
  const [id, setId] = useState(example?.id ?? 'renderable-sales');
  const [request, setRequest] = useState({ kind, id });
  const [state, setState] = useState<{ request: typeof request; fixture?: Fixture; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const load = request.kind === 'analysis' ? api.getAnalysisDefinition : api.getDashboardDefinition;
    void load(request.id, controller.signal)
      .then(response => buildApiPreview(response, request.kind, fixtures))
      .then(fixture => { if (active) setState({ request, fixture }); })
      .catch((error: unknown) => { if (active) setState({ request, error: error instanceof Error ? error.message : String(error) }); });
    return () => { active = false; controller.abort(); };
  }, [request, api, fixtures]);
  const current = state?.request === request ? state : undefined;
  return <>
    <form className="api-picker" onSubmit={event => { event.preventDefault(); setRequest({ kind, id: id.trim() }); }}>
      <label>Resource<select value={kind} onChange={event => setKind(event.target.value === 'dashboard' ? 'dashboard' : 'analysis')}>{allowed(access, 'build') && <option value="analysis">Analysis</option>}<option value="dashboard">Dashboard</option></select></label>
      <label className="resource-id">Resource ID<input value={id} onChange={event => setId(event.target.value)} required pattern={'[A-Za-z0-9_\\-]{1,512}'} /></label>
      <button type="submit">Load definition</button>
    </form>
    <p className="fixture-notice">Dashboard charts use fixed, precomputed fixture results. AI Assistant answer previews query the hosted API with your data permissions.</p>
    {!current && <p role="status">Loading definition…</p>}
    {current?.error && <ErrorBanner as="div" className="visual-error"><strong>Unable to load definition</strong><p>{current.error}</p><p>Check that the API is running, then use Load definition to retry.</p></ErrorBanner>}
    {current?.fixture && <Dashboard key={`${request.kind}/${request.id}`} fixture={current.fixture} hosted client={api} dashboardId={request.kind === 'dashboard' ? request.id : undefined} />}
  </>;
}
