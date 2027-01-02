import { allowed, type Access } from './access.js';

export const pages = {
  'ask-o': { path: '/ask-o', section: 'AI Assistant', title: 'AI Assistant' },
  'mcp-connections': { path: '/account/connections', section: 'Account', title: 'MCP connections' },
  billing: { path: '/admin/billing', section: 'Admin', title: 'Billing' },
  notebooks: { path: '/notebooks', section: 'Notebooks', title: 'Notebooks' },
  metric: { path: '/metrics', section: 'Data', title: 'Governed metric' },
  ideas: { path: '/ideas', section: 'Ideas', title: 'Ideas' },
  home: { path: '/home', section: 'Home', title: 'Home' },
  'my-stuff': { path: '/my-stuff', section: 'My stuff', title: 'My stuff' },
  'my-folders': { path: '/folders/mine', section: 'My folders', title: 'My folders' },
  'shared-folders': { path: '/folders/shared', section: 'Shared folders', title: 'Shared folders' },
  dashboards: { path: '/dashboards', section: 'Dashboards', title: 'Dashboards' },
  analyses: { path: '/analyses', section: 'Analyses', title: 'My analyses' },
  author: { path: '/analyses/author', section: 'Analyses', title: 'Author' },
  data: { path: '/data', section: 'Data', title: 'Data' },
  'data-prep': { path: '/data/preparation', section: 'Data', title: 'Data preparation' },
  'data-sources': { path: '/data/sources', section: 'Data', title: 'Data sources' },
  security: { path: '/admin/security', section: 'Admin', title: 'Security & namespaces' },
  organization: { path: '/admin/organization', section: 'Admin', title: 'Folders, sharing & embedding' },
  automation: { path: '/admin/automation', section: 'Admin', title: 'Schedules & alerts' },
  'ai-settings': { path: '/admin/ai-settings', section: 'Admin', title: 'AI provider settings' },
  users: { path: '/admin/users', section: 'Admin', title: 'Users and invitations' },
  fixtures: { path: '/admin/developer/fixtures', section: 'Admin', title: 'Developer fixture preview' },
  api: { path: '/admin/developer/api', section: 'Admin', title: 'API definition preview' },
} as const;
export type Page = keyof typeof pages;
export type AppRoute = { page: Page; notebookId?: string; metricId?: string; dashboardId?: string; analysisId?: string; draftId?: string; newAnalysis?: boolean; createDataset?: boolean; sourceId?: string; datasetId?: string; baseDatasetId?: string; ideaSurface?: string };
export const productSections = [
  { title: 'My stuff', page: 'my-stuff' },
  { title: 'Analyses', page: 'analyses' }, { title: 'Dashboards', page: 'dashboards' },
  { title: 'Data', page: 'data' }, { title: 'Notebooks', page: 'notebooks' },
  { title: 'My folders', page: 'my-folders' }, { title: 'Shared folders', page: 'shared-folders' },
] as const;
export const dataPages: Page[] = ['data', 'data-prep', 'data-sources', 'notebooks'];
// Keep all four pages in dataPages for access checks. The strip omits Data
// (in product navigation) and Data sources (a tab on the Data landing page).
export const dataSectionPages: Page[] = ['data-prep', 'notebooks'];
export const adminPages: Page[] = ['security', 'organization', 'automation', 'ai-settings', 'users', 'billing'];
export const developerPages: Page[] = ['fixtures', 'api'];

/** Session-only page history. Never retain a draft URL or imply asset activity. */
export function recordRecentPage(recents: readonly Page[], page: Page | undefined, access: Access): Page[] {
  const permitted = recents.filter(item => item !== 'author' && item !== 'metric' && !routeProblem(access, item));
  if (!page || page === 'author' || page === 'metric' || routeProblem(access, page)) return permitted;
  return [page, ...permitted.filter(item => item !== page)].slice(0, 6);
}

/** Analysis editing and data preparation share the tenant authoring capability. */
export function routeSurface(access: Access, route: AppRoute) {
  if (route.page === 'ask-o') return access.embed?.surface?.actions.question ?? 'visible';
  if (route.page === 'analyses' || route.page === 'author' || route.page === 'data-prep' || route.page === 'data-sources' || route.createDataset)
    return access.embed?.surface?.actions.authoring ?? 'visible';
  return 'visible';
}
export function visiblePage(access: Access, page: Page): boolean {
  if (page === 'ask-o') return access.mode === 'hosted' && allowed(access, 'ai');
  if (page === 'billing') return access.mode === 'hosted' && allowed(access, 'admin') && !!access.session?.billing;
  if (page === 'notebooks') return true;
  if (page === 'dashboards') return access.mode !== 'demo';
  if (page === 'analyses' || page === 'author' || dataPages.includes(page)) return allowed(access, 'build');
  if (page === 'ai-settings' || page === 'users') return access.mode === 'hosted' && allowed(access, 'admin');
  if (page === 'fixtures') return access.mode === 'demo' || allowed(access, 'build');
  return true;
}
export function routeProblem(access: Access, page: Page): string | undefined {
  if (page === 'dashboards' && access.mode === 'demo') return 'Publishing dashboards needs a hosted API.';
  if (page === 'api' && access.mode === 'demo') return 'Needs hosted API · The fixture demo does not connect to the API.';
  if (visiblePage(access, page)) return;
  return page === 'ai-settings' || page === 'users' || page === 'billing'
    ? 'SECURITY_ADMIN_REQUIRED: Hosted administrator access required.'
    : 'SECURITY_BUILD_REQUIRED: Author access required.';
}
export function routeHash(route: AppRoute): string {
  if (route.page === 'author' && route.analysisId) return `#/analyses/author/${encodeURIComponent(route.analysisId)}`;
  if (route.page === 'notebooks' && route.notebookId) return `#/notebooks/${encodeURIComponent(route.notebookId)}`;
  if (route.page === 'metric' && route.metricId) return `#/metrics/${encodeURIComponent(route.metricId)}`;
  if (route.page === 'ideas' && route.ideaSurface) return `#/ideas/from/${encodeURIComponent(route.ideaSurface)}`;
  if (route.page === 'dashboards' && route.dashboardId) return `#/dashboards/${encodeURIComponent(route.dashboardId)}`;
  if ((route.page === 'data' || route.page === 'data-prep') && route.datasetId) return `#${route.page === 'data' ? '/data/datasets' : '/data/preparation/edit'}/${encodeURIComponent(route.datasetId)}`;
  if (route.page === 'data-prep' && route.baseDatasetId) return `#/data/preparation/dataset/${encodeURIComponent(route.baseDatasetId)}`;
  if (route.page === 'data' && route.createDataset) return '#/data/new';
  if (route.page === 'data-prep' && route.sourceId) return `#/data/preparation/source/${encodeURIComponent(route.sourceId)}`;
  return route.page === 'author' && route.draftId ? `#/analyses/drafts/${encodeURIComponent(route.draftId)}`
    : route.page === 'author' && route.newAnalysis ? '#/analyses/new' : `#${pages[route.page].path}`;
}
/** Scroll target for route changes. A new page starts at the top instead of
 * inheriting the previous page's scroll position — the production-app feel
 * the #108 polish pass asks for. Structural (not Window) so tests can pass a
 * fake; a missing scrollTo is a silent no-op. */
export function resetRouteScroll(scope?: { scrollTo?: (x: number, y: number) => void }): void {
  scope?.scrollTo?.(0, 0);
}
export function parseRoute(hash: string): AppRoute | undefined {
  const analysis = /^#\/analyses\/author\/([A-Za-z0-9_-]{1,512})$/.exec(hash);
  if (analysis) return { page: 'author', analysisId: analysis[1] };
  const notebook = /^#\/notebooks\/([A-Za-z0-9_-]{1,128})$/.exec(hash);
  if (notebook) return { page: 'notebooks', notebookId: notebook[1] };
  const metric = /^#\/metrics\/([A-Za-z0-9_-]{1,512})$/.exec(hash);
  if (metric) return { page: 'metric', metricId: metric[1] };
  const idea = /^#\/ideas\/from\/([A-Za-z0-9_-]{1,80})$/.exec(hash);
  if (idea) return { page: 'ideas', ideaSurface: idea[1] };
  const dashboard = /^#\/dashboards\/([A-Za-z0-9_-]{1,512})$/.exec(hash);
  if (dashboard) return { page: 'dashboards', dashboardId: dashboard[1] };
  if (!hash || hash === '#' || hash === '#/') return { page: 'home' };
  const dataset = /^#\/data\/(datasets|preparation\/edit|preparation\/dataset)\/([A-Za-z0-9_-]{1,128})$/.exec(hash);
  if (dataset) return dataset[1] === 'datasets' ? { page: 'data', datasetId: dataset[2] } : dataset[1] === 'preparation/edit' ? { page: 'data-prep', datasetId: dataset[2] } : { page: 'data-prep', baseDatasetId: dataset[2] };
  if (hash === '#/data/new') return { page: 'data', createDataset: true };
  const source = /^#\/data\/preparation\/source\/([^/]{1,512})$/.exec(hash);
  if (source) {
    try { const sourceId = decodeURIComponent(source[1]!); if (sourceId.length <= 128 && !/[\x00-\x1f]/.test(sourceId)) return { page: 'data-prep', sourceId }; } catch { /* Malformed links fail closed. */ }
    return;
  }
  if (hash === '#/analyses/new') return { page: 'author', newAnalysis: true };
  const draft = /^#\/analyses\/drafts\/([a-zA-Z0-9-]{1,80})$/.exec(hash);
  if (draft) return { page: 'author', draftId: draft[1] };
  const page = (Object.keys(pages) as Page[]).find(page => hash === `#${pages[page].path}`);
  return page ? { page } : undefined;
}
