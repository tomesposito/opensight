import { adminHelp } from './admin-help.js';
import { localVerifiedAnswers } from './verified-answer-routes.js';
import { workspaceDownloads } from './table-download.js';
import { lookupMetrics } from './metric-consumption.js';
import { assetKey } from './asset-model.js';
import { metricRecord } from './metric-model.js';
import { analyticsSettingsRoute } from './analytics-settings.js';
import { localAnalytics } from './analytics-local.js';
import type { Analytics } from './analytics.js';
import { TenantQueryTimeouts } from './query-timeout-config.js';
import { QueryWatch } from './query-watch.js';
import { budgetEnvironment } from './budget-store.js';
import { TenantBudgets } from './budgets.js';
import { blazeLimits } from './blaze.js';
import { localBudgetConfig } from './local-table-download.js';
import { TenantRenderers } from './renderer-config.js';
import { LocalAssets } from './local-assets.js';
import type { Identity } from './security.js';
import { MetadataError } from './metadata-db.js';
import type { HostedUsage } from './hosted-usage.js';
import { describeDashboard } from './dashboard-model.js';
import { LocalDashboards } from './local-dashboards.js';
import { V1Routes } from './v1-routes.js';
import { LocalAnalyses } from './local-analyses.js';
import { PrepRoutes, type PrepPostgresBinding } from './prep-routes.js';
import { NotebookRoutes } from './notebook-routes.js';
import { NotebookStore } from './notebooks.js';
import { InputTableRoutes } from './input-table-routes.js';
import { InputTableStore } from './input-tables.js';
import { ConnectorRoutes } from './connector-routes.js';
import { invitationRoute } from './invitations.js';
import { askLocalQuestion, generativeRoute } from './o-generative.js';
import { AISettings, aiFromEnvironment, type AIOptions } from './ai-settings.js';
import { oRoute } from './o-routes.js';
import { EmbeddingService, localEmbedUrls, type EmbeddingOptions } from './embedding.js';
import { sharingRoute } from './sharing.js';
import { OrganizationService } from './organization.js';
import { namespaceRoute, scopePath } from './namespace-routes.js';
import { SecurityService, SecurityError, type SecurityOptions } from './security.js';
import { realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { DefinitionStore, RESOURCE_ID } from './store.js';
import { hasCapability, QueryEngineError } from '@opensight/query-engine';
import { readQuery, RequestError, SalesQuery } from './query.js';
import { AutomationStore } from './automation-store.js';
import { emptyRefreshState, RefreshService, validateRefreshState } from './refresh.js';
import { Scheduler } from './schedule.js';
import { AlertService, DashboardMetrics } from './alerts.js';
import { DashboardSnapshots, ReportService } from './reports.js';
import { smtpFromEnvironment, type MailTransport } from './mail.js';
import { refreshRoute, reportRoute, alertRoute, method } from './automation-routes.js';

export { createHostedApiServer, createBuiltinHostedServer } from './hosted-server.js';
export type { HostedServerOptions } from './hosted-server.js';

function queryWatchParameters(query: string) {
  const params = new URLSearchParams(query);
  const invalid = () => new MetadataError('QUERY_WATCH_INVALID_PARAMETERS', 400);
  for (const name of params.keys()) if (name !== 'windowHours' && name !== 'limit') throw invalid();
  const integer = (name: string, fallback: number, max: number) => {
    const values = params.getAll(name);
    if (!values.length) return fallback;
    const value = values[0]!;
    if (values.length !== 1 || !/^[1-9]\d*$/.test(value) || Number(value) > max) throw invalid();
    return Number(value);
  };
  return { windowHours: integer('windowHours', 24, 168), limit: integer('limit', 20, 100) };
}

export interface ApiOptions {
  /** Explicit single-user local file workspace; never a hosted auth fallback. */
  localData?: boolean;
  /** Trusted local DuckDB path. Omit for ephemeral library/test staging. */
  localUploadPath?: string;
  prepStorePath?: string;
  /** Trusted workspace download setting; defaults to OPENSIGHT_DOWNLOADS_ENABLED. */
  downloadsEnabled?: boolean;
  /** Issue #161: governed input tables store; omit for ephemeral library use. */
  inputTableStorePath?: string;
  /** Local/organization notebook assets, runs and snapshots. */
  notebookStorePath?: string;
  prepPostgresBindings?: readonly PrepPostgresBinding[];
  ai?: AIOptions;
  analytics?: Analytics;
  queryWatch?: QueryWatch;
  analyticsStorePath?: string;
  /** Trusted durable tenant accounting for AI-enabled compositions; omitted for plain self-hosted. */
  hostedUsage?: HostedUsage;
  embedding?: EmbeddingOptions;
  security?: SecurityOptions;
  /** Trusted startup roots. Unconfigured namespaces start empty; IDs never become paths. */
  namespaceDataRoots?: Readonly<Record<string, string>>;
  /** Directory of local fixtures/bundles, or one .qs/.json file. Loaded at startup. */
  dataRoot: string;
  /** A single-process, atomic JSON resource store; omit for ephemeral library use. */
  automationStorePath?: string;
  /** Inject a stub in tests. Real SMTP configuration is environment-only. */
  mailTransport?: MailTransport;
}

/** Loads a complete snapshot before returning an unbound HTTP server. */
export async function createApiServer(options: ApiOptions): Promise<Server> {
  if (options.localUploadPath && !options.localData) throw new Error('LOCAL_DATA_MODE_CONFLICT');
  if (options.localData && (options.security || options.prepPostgresBindings?.length || process.env.OPENSIGHT_MODE === 'hosted')) throw new Error('LOCAL_DATA_MODE_CONFLICT');
  const localIdentity = options.localData ? { namespaceId: 'local', userId: 'local' } : undefined;
  // The recursive default scan must never absorb another tenant's directory.
  const roots = [options.dataRoot, ...Object.values(options.namespaceDataRoots ?? {})];
  const directories: string[] = [];
  for (const root of roots.length > 1 ? roots : []) {
    const canonical = await realpath(root);
    const directory = (await stat(canonical)).isDirectory() ? canonical : dirname(canonical);
    const contains = (parent: string, child: string) => {
      const path = relative(parent, child);
      return path === '' || !isAbsolute(path) && path !== '..' && !path.startsWith('../');
    };
    if (directories.some(other => contains(other, directory) || contains(directory, other))) throw new Error('Namespace data roots must not overlap');
    directories.push(directory);
  }
  const store = await DefinitionStore.load(options.dataRoot);
  const sales = await SalesQuery.load(options.dataRoot);
  const schema = options.security && sales ? sales.securitySchema() : undefined;
  const security = options.security ? await SecurityService.load(options.security, schema?.columns ?? [], schema?.localData.dataSetArn ?? '') : undefined;
  if (sales) sales.security = security;
  const namespaceStores = new Map([['default', store]]);
  const namespaceQueries = new Map([['default', sales]]);
  for (const [namespaceId, root] of Object.entries(options.namespaceDataRoots ?? {})) {
    if (!security || namespaceId === 'default' || !RESOURCE_ID.test(namespaceId) || !security.store.read().namespaces.some(n => n.id === namespaceId)) throw new Error('Namespace data root requires a registered non-default namespace');
    const definitions = await DefinitionStore.load(root), source = await SalesQuery.load(root);
    if (source && JSON.stringify(source.securitySchema().columns) !== JSON.stringify(schema?.columns)) throw new Error('Namespace sales schemas must match the configured sales binding');
    if (source) source.security = security;
    namespaceStores.set(namespaceId, definitions); namespaceQueries.set(namespaceId, source);
  }
  const localTracking = options.analytics ? undefined : await localAnalytics(['default', 'local', ...(security?.store.read().namespaces.map(n => n.id) ?? [])], options.analyticsStorePath);
  const analytics = options.analytics ?? localTracking!.analytics;
  const ai = await AISettings.load({ ...(options.ai ?? aiFromEnvironment()),
    ...(options.hostedUsage ? { aiMeter: options.hostedUsage.aiMeter() } : {}) });
  const organization = security ? new OrganizationService(security, namespaceStores) : undefined;
  if (options.embedding && !organization) throw new Error('Embedding requires security configuration');
  if (security) security.hasAssets = namespaceId => !!namespaceStores.get(namespaceId)?.list().length || !!namespaceQueries.get(namespaceId);
  const automation = await AutomationStore.load(emptyRefreshState(), options.automationStorePath, validateRefreshState);
  const refresh = new RefreshService(automation, new Map(sales ? [['sales', sales]] : []));
  await refresh.recover();
  const mail = options.mailTransport ?? smtpFromEnvironment();
  const reports = new ReportService(automation, new DashboardSnapshots(store, sales), mail);
  await reports.recover();
  const alerts = new AlertService(automation, new DashboardMetrics(store, sales), mail);
  await alerts.recover();
  refresh.onSuccess = (datasetId, run) => alerts.afterRefresh(datasetId, run);
  const scheduler = new Scheduler(async () => { await connectorRoutes.expire(); await refresh.tick(); await reports.tick(); await prepRoutes.tick(identity => { if (localIdentity && identity.namespaceId === localIdentity.namespaceId && identity.userId === localIdentity.userId) return; if (!security) throw new SecurityError(503, 'SECURITY_NOT_CONFIGURED', 'Authentication required'); security.require(identity, 'build'); }); });
  const connectorRoutes = new ConnectorRoutes(!!localIdentity, analytics);
  const prepRoutes = await PrepRoutes.create(connectorRoutes, options.prepStorePath, options.prepPostgresBindings);
  const queryWatch = security ? options.queryWatch ?? new QueryWatch() : undefined;
  prepRoutes.queryWatch = queryWatch;
  prepRoutes.analytics = analytics;
  prepRoutes.downloadUsage = options.hostedUsage;
  prepRoutes.downloadsEnabled = options.downloadsEnabled ?? workspaceDownloads();
  if (options.hostedUsage) prepRoutes.storageLimit = identity => options.hostedUsage!.entitlement({ tenantId: identity.namespaceId, namespaceId: identity.namespaceId }).storageBytes;
  const inputTableStore = await InputTableStore.load(options.inputTableStorePath);
  inputTableStore.onChange = (namespaceId, id) => prepRoutes.invalidateInputTable(namespaceId, id);
  const inputTables = new InputTableRoutes(inputTableStore, {
    security, localIdentity,
    workspaceUserIds: identity => security ? security.store.read().users.filter(u => u.namespaceId === identity.namespaceId).map(u => u.id) : undefined,
  });
  prepRoutes.inputTableSources = identity => inputTables.prepSourcesFor(identity);
  prepRoutes.inputTableTables = identity => inputTables.prepTablesFor(identity);
  prepRoutes.inputTableSamples = (identity, ids, limit) => inputTables.prepSamplesFor(identity, ids, limit);
  const notebooks = new NotebookRoutes(await NotebookStore.load(options.notebookStorePath), {
    security, localIdentity,
    accessStamp: identity => createHash('sha256').update(JSON.stringify(security ? { role: security.user(identity).role, context: security.context(identity) } : identity)).digest('hex'),
    sources: async identity => {
      if (security) security.user(identity);
      const sources = await prepRoutes.notebookSources(identity);
      const query = localIdentity ? sales : namespaceQueries.get(identity.namespaceId);
      if (query) try { sources.push(query.notebookSource(identity)); } catch { /* No permitted fixture source for this caller. */ }
      return sources;
    },
    table: async (identity, ref) => {
      if (security) security.user(identity);
      const query = localIdentity ? sales : namespaceQueries.get(identity.namespaceId);
      return ref === 'sales' && query ? query.notebookTable(identity) : prepRoutes.notebookTable(identity, ref);
    },
  });
  const metricAssets = (identity: Identity) => {
    const ns = identity.namespaceId, local = !security;
    return new LocalAssets(local ? store : namespaceStores.get(ns), prepRoutes, identity, async () => { if (security) security.user(identity); }, organization,
      local || ns === 'default' ? options.dataRoot : options.namespaceDataRoots?.[ns], !!options.security?.storePath, local ? sales : namespaceQueries.get(ns));
  };
  prepRoutes.metricLookup = identity => lookupMetrics(metricAssets(identity));
  prepRoutes.checkMetricDelete = async (identity, id) => metricAssets(identity).transaction(false, a => {
    if (a.resources.some(r => r.kind === 'metric' && assetKey(metricRecord(r).dataset) === assetKey({ kind: 'prepared-dataset', id, ownerId: identity.userId }))) throw new MetadataError('DATASET_DELETE_BLOCKED_BY_METRIC', 409);
  });
  for (const [ns, query] of namespaceQueries) if (query) query.metricLookup = identity => lookupMetrics(metricAssets(identity ?? localIdentity ?? { namespaceId: ns, userId: 'local' }));

  if (options.localUploadPath) await connectorRoutes.openLocal(options.localUploadPath);
  const dashboardBackend = (identity: Identity) => {
    const root = identity.namespaceId === 'default' ? options.dataRoot : options.namespaceDataRoots?.[identity.namespaceId];
    const scopedStore = namespaceStores.get(identity.namespaceId), scopedSales = namespaceQueries.get(identity.namespaceId);
    const recheck = async () => { security!.user(identity); };
    const analyses = new LocalAnalyses(scopedStore, scopedSales, prepRoutes, identity, recheck, organization, root, !!options.security?.storePath);
    return new LocalDashboards(analyses, scopedStore, scopedSales, prepRoutes, identity, recheck, organization, root, !!options.security?.storePath);
  };
  const settings = security && !options.hostedUsage && process.env.OPENSIGHT_MODE !== 'hosted' ? security : undefined;
  const queryTimeouts = settings ? await TenantQueryTimeouts.open(settings, options.security?.storePath) : undefined;
  const queryBudgets = settings && queryTimeouts ? new TenantBudgets(
    [process.env.OPENSIGHT_NODE_LIMITS, process.env.OPENSIGHT_TENANT_LIMIT_DEFAULTS, process.env.OPENSIGHT_TENANT_LIMIT_OVERRIDES].some(v => v !== undefined)
      ? budgetEnvironment() : localBudgetConfig(blazeLimits()),
    context => settings.user(context),
    (id, defaultMs) => queryTimeouts.effectiveMs(id, defaultMs),
  ) : undefined;
  prepRoutes.queryBudgets = queryBudgets;
  for (const query of namespaceQueries.values()) if (query) {
    query.queryBudgets = queryBudgets;
    query.queryWatch = queryWatch;
  }
  const renderers = settings ? await TenantRenderers.open(settings, options.security?.storePath) : undefined;
  const localUrls = options.embedding && !options.hostedUsage ? await localEmbedUrls(options.security?.storePath) : undefined;
  const embedding = organization ? new EmbeddingService(options.embedding, organization, options.hostedUsage?.db ?? localUrls, dashboardBackend, analytics, renderers) : undefined;
  const v1 = new V1Routes(undefined, process.env, { analytics, auditDatabase: renderers?.db });
  const server = createServer((request, response) => {
    void (async () => {
      const requestId = randomUUID();
      const error = (status: number, type: string, message: string): void => {
        send(response, status, { Type: type, Message: message, RequestId: requestId });
      };
      const url = request.url ?? '';
      const queryOffset = url.indexOf('?');
      let path = queryOffset === -1 ? url : url.slice(0, queryOffset);
      const query = queryOffset === -1 ? '' : url.slice(queryOffset + 1);
      if (['x-user', 'x-user-id', 'x-principal', 'x-groups', 'x-group-ids', 'x-namespace', 'x-namespace-id', 'x-role', 'x-roles', 'x-capabilities', 'x-tenant', 'x-tenant-id', 'x-subject'].some(k => request.headers[k] !== undefined)) throw new SecurityError(403, 'FORGED_PRINCIPAL', 'Caller-supplied principal headers are not supported');
      if (/^\/api\/(?:namespaces\/[^/]+\/)?(?:admin\/)?error-reports(?:\/|$)/.test(path)) throw new MetadataError('RESOURCE_NOT_FOUND', 404);
      if (/^\/api\/(?:namespaces\/[^/]+\/)?(?:host\/)?ideas(?:\/|$)/.test(path)) throw new MetadataError('IDEAS_HOSTED_ONLY', 409);
      if (!security && request.headers.authorization) throw new SecurityError(503, 'SECURITY_NOT_CONFIGURED', 'Credential verification is not configured');
      if (path.startsWith('/embed/')) {
        if (!embedding) throw new SecurityError(503, 'EMBEDDING_NOT_CONFIGURED', 'Embedding requires configured authentication');
        if (await embedding.render(request, response, path, query, namespaceQueries)) return;
      }
      if (embedding?.cors(request, response, path)) return;
      if (path === '/api/invitations/accept') {
        if (!security) throw new SecurityError(503, 'SECURITY_NOT_CONFIGURED', 'Hosted authentication required');
        const invitedIdentity = await security.verify(request);
        await invitationRoute(request, response, path, query, invitedIdentity, security, analytics); return;
      }
      const identity = await security?.authenticate(request);
      if (identity) path = scopePath(path, identity);
      if (path === '/api/local-data') {
        if (!localIdentity) throw new SecurityError(503, 'SECURITY_NOT_CONFIGURED', 'Local data is not enabled');
        method(request, response, ['GET']);
        if (query) throw new RequestError(400, 'Query parameters are not supported');
        send(response, 200, { mode: 'local', maxUploadBytes: 8 * 1024 * 1024, uploadTtlSeconds: 86400 }); return;
      }
      if (path === '/api/session') {
        if (!security || !identity) throw new SecurityError(503, 'SECURITY_NOT_CONFIGURED', 'Hosted authentication is not configured');
        method(request, response, ['GET']);
        if (query) throw new RequestError(400, 'Query parameters are not supported');
        const renderer = await renderers?.preference(identity.namespaceId);
        send(response, 200, { ...security.user(identity), ...(renderer ? { renderer } : {}) }); return;
      }
      if (security && identity && (/^\/(?:api\/)?analyses(?:\/|$)/.test(path) || /^\/api\/datasets(?:\/sales\/query)?$/.test(path))) security.require(identity, 'build');
      const namespaceId = identity?.namespaceId ?? 'default';
      const scopedStore = namespaceStores.get(namespaceId), scopedSales = namespaceQueries.get(namespaceId);
      if (path.startsWith('/api/v1/')) {
        if (query) throw new RequestError(400, 'Query parameters are not supported');
        const v1Identity = identity ?? localIdentity ?? { namespaceId: 'default', userId: 'local' };
        const recheck = async () => {
          if (security) {
            const current = await security.authenticate(request);
            if (!current || current.namespaceId !== v1Identity.namespaceId || current.userId !== v1Identity.userId) throw new SecurityError(403, 'UNKNOWN_PRINCIPAL', 'Principal changed');
            // The individual v1 operation enforces its capability; dashboard readers need no build capability.
          }
        };
        const root = namespaceId === 'default' ? options.dataRoot : options.namespaceDataRoots?.[namespaceId];
        const analyses = new LocalAnalyses(scopedStore, scopedSales, prepRoutes, v1Identity, recheck, organization, root, !!options.security?.storePath);
        await v1.local(request, response, path, analyses, new LocalDashboards(analyses, scopedStore, scopedSales, prepRoutes, v1Identity, recheck, organization, root, !!options.security?.storePath), new LocalAssets(scopedStore, prepRoutes, v1Identity, recheck, organization, root, !!options.security?.storePath, scopedSales),
          security && identity && organization ? () => askLocalQuestion(request, response, identity, security, organization, ai, scopedSales, analytics, recheck) : undefined,
          path === '/api/v1/workspace/action-history' && renderers && identity
            ? { tenantId: renderers.scope(identity.namespaceId) ?? 'unconfigured', recheck } : undefined,
          security && identity ? localVerifiedAnswers(identity, security, scopedSales, recheck) : undefined); return;
      }
      if (/^\/api\/notebooks(?:\/|$)/.test(path)) {
        await notebooks.route(request, response, path, query, localIdentity ?? identity); return;
      }
      if (path.startsWith('/api/input-tables')) {
        if (!localIdentity && (!security || !identity)) throw new SecurityError(503, 'SECURITY_NOT_CONFIGURED', 'Needs hosted API with authentication configured');
        if (await inputTables.route(request, response, path, query, localIdentity ?? identity)) return;
      }
      const preparedResource = /^\/api\/(prep-sources|prep-datasets)(?:\/|$)/.test(path)
        || /^\/api\/datasets\/[^/]+\/(prep(?:\/|$)|execution$|rows$|publish$|download$)/.test(path)
        || /^\/api\/datasets\/(?!sales\/)[A-Za-z0-9_-]{1,128}\/refresh$/.test(path);
      // Preserve the unauthenticated fixture API's existing ID/method/404 validation.
      const preparedQuery = (!!security || !!localIdentity) && /^\/api\/datasets\/(?!sales\/)[A-Za-z0-9_-]{1,128}\/query$/.test(path);
      if (preparedResource || preparedQuery) {
        if (!localIdentity && (!security || !identity)) throw new SecurityError(503, 'SECURITY_NOT_CONFIGURED', 'Needs hosted API with authentication configured');
        if (security && identity) security.require(identity, 'build');
        await prepRoutes.route(request, response, path, query, localIdentity ?? identity!); return;
      }
      if (/^\/api\/(connectors|uploads)(?:\/|$)/.test(path)) {
        if (localIdentity && /^\/api\/uploads(?:\/|$)/.test(path)) {
          await connectorRoutes.route(request, response, path, query, localIdentity); return;
        }
        if (!security || !identity) throw new SecurityError(503, 'SECURITY_NOT_CONFIGURED', 'Needs hosted API with authentication configured');
        security.require(identity, 'build');
        await connectorRoutes.route(request, response, path, query, identity); return;
      }
      if (path.startsWith('/api/invitations')) {
        if (!security || !identity) throw new SecurityError(503, 'SECURITY_NOT_CONFIGURED', 'Hosted authentication required');
        if (await invitationRoute(request, response, path, query, identity, security, analytics)) return;
      }
      if (path === '/api/query-timeout/config') {
        if (!queryTimeouts || !queryBudgets || !identity) throw new MetadataError('QUERY_TIMEOUT_UNAVAILABLE', 409);
        await queryTimeouts.route(request, response, identity, query, queryBudgets.limits(namespaceId).executionMs); return;
      }
      if (path === '/api/renderer/config') {
        if (!security || !identity) throw new SecurityError(503, 'SECURITY_NOT_CONFIGURED', 'Authenticated administrator required');
        if (!renderers) throw new MetadataError('RENDERER_SELF_HOSTED_ONLY', 409);
        await renderers.route(request, response, identity, query); return;
      }
      if (path === '/api/admin/analytics') {
        if (!security || !identity) throw new SecurityError(503, 'SECURITY_NOT_CONFIGURED', 'Hosted administrator access required');
        if (await analyticsSettingsRoute(request, response, path, query, analytics, { tenantId: identity.namespaceId, namespaceId: identity.namespaceId }, async () => { security.admin(identity); })) return;
      }
      if (path === '/api/admin/help') {
        if (!security || !identity) throw new SecurityError(503, 'SECURITY_NOT_CONFIGURED', 'Authenticated administrator required');
        security.admin(identity);
        method(request, response, ['GET']);
        if (query) throw new RequestError(400, 'Query parameters are not supported');
        send(response, 200, adminHelp(false)); return;
      }
      if (path === '/api/admin/query-watch') {
        if (!security || !identity || !queryWatch) throw new SecurityError(503, 'SECURITY_NOT_CONFIGURED', 'Authenticated administrator required');
        security.admin(identity);
        method(request, response, ['GET']);
        const { windowHours, limit } = queryWatchParameters(query), generatedAt = Date.now();
        const views = queryWatch.watch(identity.namespaceId, { windowMs: windowHours * 3_600_000, limit, now: generatedAt });
        send(response, 200, { windowHours, generatedAt, ...views }); return;
      }
      if (path.startsWith('/api/admin/ai')) {
        if (!security || !identity) throw new SecurityError(503, 'SECURITY_NOT_CONFIGURED', 'Hosted authentication required');
        if (await ai.route(request, response, path, query, identity, security)) return;
      }
      if (path.startsWith('/api/o/')) {
        if (!security || !identity || !organization) throw new SecurityError(503, 'SECURITY_NOT_CONFIGURED', 'Hosted authentication required');
        if (await generativeRoute(request, response, path, query, identity, security, organization, ai, scopedSales, analytics)) return;
        if (await oRoute(request, response, path, query, identity, security, organization, scopedSales)) return;
      }
      if (/^\/(?:api\/)?dashboards\/[^/]+\/embed-url$/.test(path)) {
        if (!embedding || !identity) throw new SecurityError(503, 'EMBEDDING_NOT_CONFIGURED', 'Embedding requires configured authentication');
        if (await embedding.issue(request, response, path, query, identity)) return;
      }
      if (/^\/api\/(namespaces|groups|users)(?:\/[^/]+)?$/.test(path)) {
        if (!security || !identity) throw new SecurityError(503, 'SECURITY_NOT_CONFIGURED', 'Needs a hosted API with authentication configured');
        if (await namespaceRoute(request, response, path, query, identity, security)) {
          if (request.method === 'DELETE' && path.startsWith('/api/namespaces/')) queryWatch?.clear(identity.namespaceId);
          return;
        }
      }
      if (/^\/api\/(folders|assets\/)/.test(path)) {
        if (!security || !identity || !organization) throw new SecurityError(503, 'SECURITY_NOT_CONFIGURED', 'Needs a hosted API with authentication configured');
        if (await organization.route(request, response, path, query, identity)) return;
      }
      if (/^\/(?:api\/)?(analyses|dashboards)\/[^/]+\/(shares|visuals)(?:\/|$)/.test(path)) {
        if (!security || !identity || !organization) throw new SecurityError(503, 'SECURITY_NOT_CONFIGURED', 'Needs a hosted API with authentication configured');
        if (await sharingRoute(request, response, path, query, identity, organization, scopedSales, dashboardBackend, analytics)) return;
      }
      if (['/api/assets', '/analyses', '/dashboards', '/api/datasets'].includes(path)) {
        method(request, response, ['GET']);
        if (query) throw new RequestError(400, 'Query parameters are not supported');
        const assets = [...(identity && organization ? organization.list(identity) : scopedStore?.list() ?? []), ...(scopedSales && (!identity || !security || hasCapability(security.user(identity).role, 'build')) ? [{ kind: 'dataset', id: 'sales', name: 'Sales' }] : [])];
        send(response, 200, assets.filter(a => path === '/api/assets' || path === '/analyses' && a.kind === 'analysis' || path === '/dashboards' && a.kind === 'dashboard' || path === '/api/datasets' && a.kind === 'dataset'));
        return;
      }
      if (/^\/api\/datasets\/[^/]+\/(row-rules|column-grants)/.test(path)) {
        if (!security || !identity) throw new SecurityError(503, 'SECURITY_NOT_CONFIGURED', 'Needs a hosted API with authentication configured');
        if (!scopedSales) throw new RequestError(404, 'Dataset not found');
        if (await security.route(request, response, path, query, identity)) return;
      }
      if (path === '/api/automation-status' || path.startsWith('/api/users/') || path.startsWith('/api/alert-rules') || path === '/api/refresh-schedules' || /^\/api\/datasets\/[^/]+\/refresh-/.test(path)) {
        if (security && identity) {
          if (namespaceId !== 'default') throw new SecurityError(404, 'RESOURCE_NOT_FOUND', 'Resource not found');
          security.admin(identity);
        }
        void (async () => {
          if (path === '/api/automation-status') {
            method(request, response, ['GET']);
            if (query) throw new RequestError(400, 'Query parameters are not supported');
            send(response, 200, { scheduler: 'api-process', smtp: mail.configured ? 'configured' : 'not-configured', persistence: options.automationStorePath ? 'file' : 'ephemeral' });
            return true;
          }
          return await refreshRoute(request, response, path, query, refresh) || await reportRoute(request, response, path, query, reports) || await alertRoute(request, response, path, query, alerts);
        })().then(handled => {
          if (!handled) error(404, 'ResourceNotFoundException', 'Route not found');
        }).catch(cause => {
          request.resume();
          if (cause instanceof QueryEngineError) send(response, 422, { errorCode: cause.code, message: cause.message, path: cause.path });
          else send(response, cause instanceof RequestError ? cause.status : 500, { Message: cause instanceof RequestError ? cause.message : 'Unable to process automation resource' });
        });
        return;
      }
      const queryMatch = /^\/api\/datasets\/([^/]+)\/query$/u.exec(path);
      if (queryMatch) {
        void (async () => {
          try {
            if (request.method !== 'POST') {
              response.setHeader('Allow', 'POST');
              throw new RequestError(405, 'Only POST is supported');
            }
            let id: string;
            try { id = decodeURIComponent(queryMatch[1]!); }
            catch { throw new RequestError(400, 'Invalid dataset ID encoding'); }
            if (!RESOURCE_ID.test(id)) throw new RequestError(400, 'Invalid dataset ID');
            if (query) throw new RequestError(400, 'Query parameters are not supported');
            if (id !== 'sales' || !scopedSales) throw new RequestError(404, 'Dataset has no resolved local sales CSV binding');
            send(response, 200, await scopedSales.execute(await readQuery(request), identity));
          } catch (cause) {
            request.resume();
            if (cause instanceof QueryEngineError) send(response, 422, { errorCode: cause.code, message: cause.message, path: cause.path });
            else if (cause instanceof SecurityError || cause instanceof MetadataError) send(response, cause.status, { errorCode: cause.code, Message: cause.message });
            else if (cause instanceof RequestError) send(response, cause.status, { Message: cause.message });
            else send(response, 500, { Message: 'Unable to execute local query' });
          }
        })();
        return;
      }
      const match = /^\/(analyses|dashboards)\/([^/]+)\/definition$/u.exec(path);
      if (!match) {
        error(404, 'ResourceNotFoundException', 'Route not found');
        return;
      }
      if (request.method !== 'GET') {
        response.setHeader('Allow', 'GET');
        error(405, 'MethodNotAllowed', 'Only GET is supported');
        return;
      }
      let id: string;
      try {
        id = decodeURIComponent(match[2]!);
      } catch {
        error(400, 'InvalidParameterValueException', 'Invalid resource ID encoding');
        return;
      }
      if (!RESOURCE_ID.test(id)) {
        error(400, 'InvalidParameterValueException', 'Invalid resource ID');
        return;
      }
      // Version/alias selection and other query semantics have no local implementation.
      if (query !== '') {
        error(400, 'InvalidParameterValueException', 'Query parameters are not supported');
        return;
      }
      const kind = match[1] === 'analyses' ? 'analysis' : 'dashboard';
      const body = identity && organization
        ? organization.canRead(identity, kind, id) ? organization.definition(identity.namespaceId, kind, id) : undefined
        : scopedStore?.get(kind, id);
      if (!body) {
        error(404, 'ResourceNotFoundException', 'Definition not found');
        return;
      }
      try {
        // A pre-pinning store can still have an old denormalized envelope.
        // Only versioned releases use the adapter. Imported files stay intact.
        const published = kind === 'dashboard' && (identity && organization
          ? organization.asset(organization.security.store.read(), identity.namespaceId, kind, id)?.dashboard
          : scopedStore?.dashboards().find(d => d.id === id));
        if (kind === 'dashboard') analytics.track({ tenantId: namespaceId, namespaceId }, { name: 'dashboard_viewed' });
        send(response, 200, { ...(published ? describeDashboard(published) : body), RequestId: requestId });
      } catch {
        error(500, 'InternalFailureException', 'Unable to serialize definition');
      }
    })().catch(cause => {
      request.resume();
      if (/^\/api\/(?:namespaces\/[^/]+\/)?v1\//.test(request.url ?? '')) { v1.sendError(response, cause); return; }
      if (cause instanceof QueryEngineError) send(response, 422, { errorCode: cause.code, message: cause.message, path: cause.path });
      else if (cause instanceof MetadataError) send(response, cause.status, { errorCode: cause.code, Message: cause.message,
        ...(cause.detail === undefined ? {} : { detail: cause.detail }) });
      else if (cause instanceof SecurityError) send(response, cause.status, { errorCode: cause.code, Message: cause.message });
      else if (cause instanceof RequestError) send(response, cause.status, { Message: cause.message });
      else send(response, 500, { Message: 'Unable to process request' });
    });
  });
  server.once('listening', () => scheduler.start());
  server.once('close', () => { v1.close(); void localUrls?.close(); void renderers?.db.close(); void queryTimeouts?.db.close(); queryBudgets?.close(); scheduler.stop(); void scheduler.idle().then(async () => { await analytics.close(); await localTracking?.close(); await connectorRoutes.close(); }); });
  return server;
}

function send(response: ServerResponse, status: number, body: object): void {
  // Serialize before committing headers so failures can still return JSON/500.
  const json = JSON.stringify(body);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(json);
}

export { StubMailTransport } from './mail.js';
export type { MailTransport, MailMessage } from './mail.js';

export { emptySecurityState } from './security.js';
export type { SecurityOptions, SecurityState, Identity } from './security.js';

export type { EmbeddingOptions } from './embedding.js';

export type { AIOptions, AiMeter } from './ai-settings.js';

export type { PrepPostgresBinding } from './prep-routes.js';
