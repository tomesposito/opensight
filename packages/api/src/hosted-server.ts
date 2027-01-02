import { WarehouseSources } from './source-warehouse.js';
import { adminHelp } from './admin-help.js';
import { McpOAuth } from './mcp/oauth.js';
import { serveMcp } from './mcp/server.js';
import { isMcpToolRequest } from './runtime-http-bridge.js';
import { downloadAdmission, workspaceDownloads } from './table-download.js';
import { storedFileKey } from './retained-generations.js';
import { StoredTableFiles, isStoredGeneration } from './stored-tables.js';
import { hostedS3Settings } from './source-s3-config.js';
import { HostedAIReceipts, initializeAiAnswerReceipts } from './hosted-ai-receipts.js';
import { DigestStore } from './digest-store.js';
import { unsubscribeRoute } from './digest-routes.js';
import { ErrorReports, initializeErrorReports, limitErrorReports } from './error-reports.js';
import { githubIssues, type IssueClient } from './error-issues.js';
import { initializeIdeas, limitIdeas, listIdeas, myIdeas, submitIdea, transitionIdea } from './ideas.js';
import { analyticsSettingsRoute } from './analytics-settings.js';
import { accessRequestNotifyTo, accessRequestRate, initializeAccessRequests, limitAccessRequests, listAccessRequests, notifyAccessRequests, storeAccessRequest } from './access-requests.js';
import { Analytics, analyticsFromEnvironment } from './analytics.js';
import { AnalyticsStore, initializeAnalytics } from './analytics-store.js';
import { EmbedSessions, embedSessionKey } from './embed-sessions.js';
import { EmbedContent } from './embed-content.js';
import { EmbedApp } from './embed-app.js';
import { EmbedSources } from './embed-sources.js';
import { embedSessionRoute, type EmbedResult } from './embed-session-routes.js';
import { loadBudgets } from './budget-store.js';
import { embedConfigFields, embeddingPolicy, expectedEmbedRevision, HostedEmbedding, initializeEmbedding } from './embedding-config.js';
import { assertHostedSourcesReady, expireUploads } from './source-maintenance.js';
import { HostedSources } from './hosted-sources.js';
import { HostedData } from './hosted-data.js';
import { HostedDataRoutes } from './hosted-data-routes.js';
import { sourceEndpoints } from './source-schema.js';
import { QueryEngineError, UploadError, ConnectorError, S3SourceError } from '@opensight/query-engine';
import { PrepError } from '@opensight/bundle-parser/prep';
import { BlazeError } from './blaze.js';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { hasCapability } from '@opensight/query-engine';
import { readRefreshCookie, sessionCookieHeaders } from './session-cookie.js';
import { DuplicateSignIn, HostedAuth, verifiedScopeActor, type BrowserSession } from './hosted-auth.js';
import { initializeAuth } from './auth-schema.js';
import { equal } from './auth-crypto.js';
import { hostedConfig } from './hosted-config.js';
import { HostedProvisioning } from './hosted-provisioning.js';
import { MetadataError, type Database, type SqlRow } from './metadata-db.js';
import { TenantMetadata, type TenantContext } from './metadata.js';
import type { TenantBudgets } from './budgets.js';
import { identifier, object } from './metadata-resources.js';
import { workspaceLabel } from './workspace-naming.js';
import type { Identity, SecurityOptions } from './security.js';
import { scopePath } from './namespace-routes.js';
import { readBody, RequestError, SecurityError } from './query.js';
import { method, send } from './automation-routes.js';
import { smtpFromEnvironment, type MailTransport } from './mail.js';
import { initializeJobs } from './job-schema.js';
import { JobStore } from './job-store.js';
import { JobRenderer } from './job-renderer.js';
import { JobRunner } from './job-runner.js';
import { JobOwnership, disposition } from './job-ownership.js';
import { jobRoute } from './job-routes.js';
import { Scheduler } from './schedule.js';
import { hostedReadiness } from './hosted-health.js';
import { HostedUsage, usageMonth, initializeUsage, entitlementConfig } from './hosted-usage.js';
import { billingConfig, waitlistBillingConfig, HostedBilling, httpStripeClient, initializeBilling, parseStripeEvent, readRawBody, verifyStripeSignature, type StripeFetcher } from './hosted-billing.js';
import { initializeTenantMail, TenantMailTransport } from './hosted-mail.js';
import { identityCollisions } from './identity-operator.js';
import { SignupOperator } from './hosted-signup-operator.js';
import { exportWorkspace } from './workspace-export.js';
import { HostedSignup, initializeSignups, signupConfig, type ChallengeVerifier } from './hosted-signup.js';
import { HostedAI } from './hosted-ai.js';
import type { HostedAIOptions } from './hosted-ai-settings.js';
import { AIError } from './ai-providers.js';
import type { AiMeter } from './ai-settings.js';
import { appendOperatorAudit, assertAuditReady, readOperatorAudit } from './operator-audit.js';
import { recordWorkspaceAction, workspaceAuditAction } from './workspace-audit.js';
import { referenceConfig, referenceDisclosure, assertReferenceSurfaces } from './single-node-config.js';
import { V1Routes, type DurableV1Factory } from './v1-routes.js';
import { publicQuotaMessage } from './storage-breakdown.js';

function egressChunkBytes(chunk: unknown, encoding: unknown): number {
  if (typeof chunk === 'string') return Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding as BufferEncoding : 'utf8');
  if (chunk instanceof Uint8Array) return chunk.byteLength;
  return 0;
}
const invocationFinishes = new WeakMap<Server, () => Promise<void>>();
export async function finishHostedInvocation(server: Server): Promise<void> { await invocationFinishes.get(server)?.(); }
const drains = new WeakMap<Server, () => Promise<void>>();
const handlers = new WeakMap<Server, (request: IncomingMessage, response: ServerResponse) => Promise<void>>();
export async function drainHostedServer(server: Server): Promise<void> { await drains.get(server)?.(); }
/** Invoke the exact HTTP handler without binding a listener or creating a loopback request. */
export async function dispatchHostedRequest(server: Server, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const handle = handlers.get(server);
  if (!handle) throw new MetadataError('HOSTED_HANDLER_REQUIRED', 503);
  await handle(request, response);
}

export interface HostedInvocationAdapters {
  data: HostedDataRoutes;
  ai?: HostedAI;
  embedContent: EmbedContent;
  jobs?: JobStore;
  mail?: MailTransport;
  v1?: DurableV1Factory;
  invitations?: import('./hosted-provisioning.js').InvitationDispatch;
  allows(path: string): boolean;
  capabilities: Readonly<Record<string, unknown>>;
  resultMaxBytes?: number;
  idleReconnect?: boolean;
  embedResult?: EmbedResult;
  embedOperation?(request: IncomingMessage, response: ServerResponse, path: string, sessions: EmbedSessions): Promise<boolean>;
  route(request: IncomingMessage, response: ServerResponse, path: string, context: TenantContext, recheck: () => Promise<void>): Promise<boolean>;
  finish(): Promise<void>;
}
export interface HostedServerOptions {
  membershipDatabase: Database;
  tenantDatabase: Database;
  /** A verifier router may select several credential adapters; never caller-asserted subjects. */
  security: Pick<SecurityOptions, 'authenticate'>;
  builtinAuth?: HostedAuth;
  env?: NodeJS.ProcessEnv;
  mailTransport?: MailTransport;
  /** Test seam for the Stripe REST client (issue #194); production uses fetch. */
  stripeFetcher?: StripeFetcher;
  errorIssueClient?: IssueClient;
  signupChallengeVerifier?: ChallengeVerifier;
  clock?: () => number;
  /** Provider transport seam; tests never call a live model. */
  ai?: HostedAIOptions;
  analytics?: Analytics;
  /** Invocation mode never runs DDL, activates keys, recovers jobs or starts interval work. */
  invocation?: { signal: AbortSignal; usage?: HostedUsage; compose?(metadata: TenantMetadata, budgets: TenantBudgets, auth?: HostedAuth, aiMeter?: AiMeter, analytics?: Analytics): HostedInvocationAdapters };
}
const forgedHeaders = ['x-user', 'x-user-id', 'x-principal', 'x-groups', 'x-group-ids', 'x-namespace', 'x-namespace-id', 'x-tenant', 'x-tenant-id', 'x-subject', 'x-role', 'x-roles', 'x-capabilities'];
const forgedFields = ['subject', 'principal', 'userId', 'namespaceId', 'groups', 'security', 'capabilities', 'issuer', 'audience'];
async function body(request: IncomingMessage, allowed: readonly string[]) {
  const value = object(await readBody(request));
  if (forgedFields.some(k => Object.hasOwn(value, k))) throw new MetadataError('FORGED_PRINCIPAL', 403);
  return object(value, allowed);
}
function code(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{6}$/.test(value)) throw new MetadataError('AUTHENTICATION_FAILED', 401);
  return value;
}
function rememberMe(value: unknown): boolean {
  if (value !== undefined && typeof value !== 'boolean') throw new MetadataError('HOSTED_REQUEST_INVALID', 400);
  return value === true;
}
function sendBrowserSession(response: ServerResponse, session: BrowserSession, origin: string, now: number): void {
  response.setHeader('Set-Cookie', sessionCookieHeaders(session.refreshToken, session.expiresAt, origin, now));
  send(response, 200, { token: session.token, expiresAt: session.expiresAt, tenantId: session.tenantId });
}
function idempotency(request: IncomingMessage): string { return identifier(request.headers['idempotency-key']); }
function boundary(request: IncomingMessage, origin: string): string {
  for (const header of ['host', 'authorization', 'cookie', 'origin', 'idempotency-key', 'if-match', 'idea-status', 'idea-tenant', 'content-type', 'mcp-protocol-version', 'mcp-session-id']) {
    let count = 0;
    for (let i = 0; i < request.rawHeaders.length; i += 2) if (request.rawHeaders[i]!.toLowerCase() === header) count++;
    if (count > 1) throw new MetadataError('HOSTED_REQUEST_INVALID', 400);
  }
  if (request.headers.host !== new URL(origin).host || request.url !== '/api/access-requests' && !/^\/api\/signup(?:\/|$)/.test(request.url ?? '') && request.headers.origin !== undefined && request.headers.origin !== origin
    || request.headers.forwarded !== undefined || request.headers['x-forwarded-host'] !== undefined) throw new MetadataError(
      /^\/api\/(?:namespaces\/[^/]+\/)?embedding(?:\/|$)/.test(request.url ?? '') ? 'EMBED_ORIGIN_DENIED' : 'UNTRUSTED_ORIGIN', 403);
  if (forgedHeaders.some(h => request.headers[h] !== undefined)) throw new MetadataError('FORGED_PRINCIPAL', 403);
  if (['GET', 'HEAD'].includes(request.method ?? '') && (request.headers['transfer-encoding'] || request.headers['content-length'] && request.headers['content-length'] !== '0')) throw new MetadataError('HOSTED_REQUEST_INVALID', 400);
  if (!request.url?.startsWith('/') || request.url.startsWith('//') || request.url.includes('#')) throw new MetadataError('HOSTED_REQUEST_INVALID', 400);
  // A watch with a window or limit must reach the same authenticated 409 as a bare GET.
  if (request.method === 'GET' && /^\/api\/(?:namespaces\/[A-Za-z0-9_-]+\/)?admin\/query-watch\?/.test(request.url)) return request.url.slice(0, request.url.indexOf('?'));
  if (request.url.includes('?') && !request.url.startsWith('/api/signup/slug?')) throw new MetadataError('HOSTED_REQUEST_INVALID', 400);
  return request.url;
}

/** Hosted tenant plane never exposes legacy fixture stores or ownerless schedulers. */
export async function createHostedApiServer(options: HostedServerOptions): Promise<Server> {
  const config = hostedConfig(options.env);
  const clock = options.clock ?? Date.now;
  const signupCfg = signupConfig(options.env ?? process.env, config.origin, config.encryptionKey);
  const billingCfg = billingConfig(options.env ?? process.env);
  const billingEntitlements = billingCfg ?? waitlistBillingConfig(options.env ?? process.env);
  const accessRate = accessRequestRate(options.env ?? process.env);
  const accessNotifyTo = accessRequestNotifyTo(options.env ?? process.env);
  if (options.membershipDatabase?.durable !== true || options.tenantDatabase?.durable !== true) throw new MetadataError('DURABLE_MEMBERSHIP_STORE_REQUIRED', 503);
  if (typeof options.security?.authenticate !== 'function') throw new MetadataError('HOSTED_VERIFIER_REQUIRED', 503);
  await assertAuditReady(options.membershipDatabase);
  const authenticate = options.security.authenticate;
  const mcp = options.builtinAuth ? new McpOAuth(options.membershipDatabase, options.builtinAuth, config.origin, clock) : undefined;
  const reference = referenceConfig(options.env ?? process.env);
  if (options.invocation && reference) throw new MetadataError('SERVERLESS_REFERENCE_FORBIDDEN', 503);
  // Every single-node hosted deployment composes billing, including waitlist
  // mode. Keep quota overrides active when Stripe or signup is switched off.
  // Without explicit entitlements, operator defaults remain unrestricted;
  // every trial/paid billing override still resolves fail-closed.
  const configuredEntitlements = (options.env ?? process.env).OPENSIGHT_ENTITLEMENTS;
  const hostedUsage = !reference && !options.invocation;
  if (hostedUsage) await initializeUsage(options.membershipDatabase);
  const usage = reference ? new HostedUsage(options.membershipDatabase, reference.entitlements, clock) : hostedUsage
    ? new HostedUsage(options.membershipDatabase, configuredEntitlements !== undefined ? entitlementConfig(configuredEntitlements) : { defaults: { apiCalls: Number.MAX_SAFE_INTEGER, storageBytes: Number.MAX_SAFE_INTEGER, computeAttempts: Number.MAX_SAFE_INTEGER }, tenants: {} }, clock)
    : options.invocation?.usage;
  if (reference) await options.membershipDatabase.transaction(async c => {
    for (const table of ['h8_usage', 'h8_compute_receipts', 'h8_egress_reservations', 'h8_monthly_usage', 'h8_usage_events', 'h8_audit', 'h8_recovery']) await c.query(`SELECT 1 FROM ${table} WHERE 1 = 0`);
    const r = (await c.query('SELECT version FROM h8_schema WHERE id = 1'))[0];
    if (Number(r?.version) !== 1) throw new MetadataError('MIGRATIONS_REQUIRED', 503);
    await appendOperatorAudit(c, { action: 'reference.started' });
  });
  if (!options.invocation) await initializeErrorReports(options.membershipDatabase);
  const reports = new ErrorReports(options.membershipDatabase, config.signingKey,
    options.errorIssueClient ?? githubIssues(options.env ?? process.env), clock);
  if (!options.invocation) await initializeAnalytics(options.membershipDatabase);
  if (!options.invocation) await initializeAccessRequests(options.membershipDatabase);
  if (!options.invocation) await initializeBilling(options.membershipDatabase);
  if (!options.invocation) { await initializeIdeas(options.membershipDatabase); await initializeAiAnswerReceipts(options.membershipDatabase); }
  const analytics = options.analytics ?? new Analytics(new AnalyticsStore(options.membershipDatabase), {
    ...analyticsFromEnvironment(options.env), deliveryMode: options.invocation ? 'deferred' : 'inline',
  });
  if (options.builtinAuth) options.builtinAuth.analytics = analytics;
  const metadata = new TenantMetadata(options.tenantDatabase, options.membershipDatabase, usage);
  const policy = embeddingPolicy(options.env ?? process.env, config.origin);
  if (!options.invocation) await initializeEmbedding(options.membershipDatabase);
  const embedding = new HostedEmbedding(options.membershipDatabase, metadata, policy);
  const budgets = await loadBudgets(options.membershipDatabase, metadata);
  const invocation = options.invocation?.compose?.(metadata, budgets, options.builtinAuth, usage?.aiMeter(), analytics);
  const jobs = invocation?.jobs ?? new JobStore(options.membershipDatabase, metadata);
  const data = invocation?.data ?? new HostedDataRoutes(new HostedData(new HostedSources(metadata, config.encryptionKey.toString('base64'), sourceEndpoints(options.env), Date.now, undefined, hostedS3Settings(options.env), new WarehouseSources(options.env)), undefined, budgets, undefined, undefined, analytics), jobs);
  data.prep.downloadsEnabled = workspaceDownloads(options.env ?? process.env);
  if (!invocation) data.data.storedFiles = new StoredTableFiles((options.env ?? process.env).OPENSIGHT_STORED_TABLES_PATH, metadata.retainedGenerations);
  if (!invocation && data.data.storedFiles.durable) {
    // Startup reconciliation (#309): generations orphaned by a crash around a
    // hosted publish or delete have no publish/delete left to recover them,
    // so sweep once here against every referenced materialization pointer.
    // The inventory must be complete before anything is swept (#355): the
    // restricted tenant connection rejects unscoped transactions
    // (TENANT_CONTEXT_REQUIRED), so enumerate the tenant scopes through the
    // operator/membership database and read each scope with a scoped tenant
    // transaction, the same pattern hostedReadiness uses. An unreadable
    // metadata body fails startup closed instead of silently dropping that
    // dataset's pointer and sweeping its retained generation.
    try {
      const scopes = await options.membershipDatabase.transaction(async c => {
        // h1_namespaces carries forced RLS: a membership role without bypass
        // would otherwise read a silently empty scope list and the sweep
        // would treat every generation as orphaned. row_security = off makes
        // a filtered read raise instead (same pattern as serverless-backup).
        if (options.membershipDatabase.dialect === 'postgres') await c.query('SET LOCAL row_security = off');
        return c.query('SELECT tenant_id, namespace_id FROM h1_namespaces');
      });
      const keep = new Map<string, string[]>();
      for (const scope of scopes) {
        const tenantId = String(scope.tenant_id), namespaceId = String(scope.namespace_id);
        const scopeKey = (row: SqlRow) => storedFileKey({ tenantId, namespaceId }, String(row.owner_id), String(row.resource_id));
        const [rows, retired] = await options.tenantDatabase.transaction(async c => [
          await c.query("SELECT tenant_id, namespace_id, owner_id, resource_id, body FROM h1_resources WHERE tenant_id = ? AND namespace_id = ? AND kind = 'prepared-dataset'", [tenantId, namespaceId]),
          // Deleted datasets can still own files and charges at process exit.
          await c.query('SELECT DISTINCT owner_id, resource_id FROM h1_retained_generations WHERE tenant_id = ? AND namespace_id = ?', [tenantId, namespaceId]),
        ] as const, { tenantId, namespaceId });
        for (const row of retired) keep.set(scopeKey(row), []);
        for (const row of rows) {
          let parsed: unknown;
          try { parsed = JSON.parse(String(row.body)); } catch { throw new MetadataError('STORED_TABLE_INVENTORY_INCOMPLETE', 503); }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new MetadataError('STORED_TABLE_INVENTORY_INCOMPLETE', 503);
          const materialization = (parsed as { materialization?: unknown }).materialization;
          if (materialization === undefined) {
            if (Number((parsed as { storedReservationBytes?: unknown }).storedReservationBytes) > 0) keep.set(scopeKey(row), []);
            continue;
          }
          if (!materialization || typeof materialization !== 'object' || Array.isArray(materialization)
            || !isStoredGeneration((materialization as { generation?: unknown }).generation)) throw new MetadataError('STORED_TABLE_INVENTORY_INCOMPLETE', 503);
          // Reject a damaged pointer here (#421): a generation string the
          // writer could not have produced must fail startup closed rather
          // than enter the keep set — the sweep would unlink the dataset's
          // real file as unreferenced. The sweep itself verifies each kept
          // pointer's referenced file before deleting anything.
          keep.set(scopeKey(row), [(materialization as { generation: string }).generation]);
        }
      }
      await data.data.storedFiles.sweep(keep);
    } catch (error) {
      if (error instanceof MetadataError && error.code === 'STORED_TABLE_INVENTORY_INCOMPLETE') throw error;
      if (!/no such table: h1_(namespaces|resources)\b|relation "h1_(namespaces|resources)" does not exist/i.test(error instanceof Error ? error.message : '')) throw error;
    }
  }
  const ai = invocation?.ai ?? new HostedAI(data, config.encryptionKey.toString('base64'), options.env ?? process.env, usage?.aiMeter(), options.ai, new HostedAIReceipts(options.membershipDatabase));
  const embedContent = invocation?.embedContent ?? new EmbedContent(new HostedData(new EmbedSources(metadata, config.encryptionKey.toString('base64'), sourceEndpoints(options.env), Date.now, undefined, hostedS3Settings(options.env), new WarehouseSources(options.env)), undefined, budgets, undefined, undefined, analytics), data.prep);
  const mail = invocation?.mail ?? options.mailTransport ?? smtpFromEnvironment(options.env);
  // Billing and waiting-list conversion compose on the single-node hosted server;
  // invocation mode keeps /api/host closed, so billing stays out of it.
  const billingService = !options.invocation ? new HostedBilling(options.membershipDatabase, billingEntitlements,
    { mail, clock, origin: config.origin, notifyTo: accessNotifyTo, stripe: billingCfg ? httpStripeClient(billingCfg.apiKey, options.stripeFetcher) : undefined }) : undefined;
  if (billingService) { await billingService.load(); if (usage) usage.tierEntitlement = tenantId => billingService.tierEntitlement(tenantId); }
  if (billingService) await initializeTenantMail(options.membershipDatabase);
  const tenantMail = billingService ? new TenantMailTransport(options.membershipDatabase, billingService, mail) : mail;
  if (!options.invocation) await initializeJobs(options.membershipDatabase);
  const unmigrated = await options.membershipDatabase.transaction(c => c.query(`SELECT j.resource_id FROM h1_resources j WHERE j.kind = 'job'
    AND NOT EXISTS (SELECT 1 FROM h7_migrations m WHERE m.tenant_id = j.tenant_id AND m.namespace_id = j.namespace_id)`));
  if (unmigrated.length) throw new MetadataError('JOB_MIGRATION_REQUIRED', 503);
  const renderer = new JobRenderer(data.data, embedContent, config.origin), runner = new JobRunner(jobs, renderer, tenantMail,
    billingService ? async tenantId => { await billingService.expireTrials(); billingService.assertAccess(tenantId); } : undefined);
  const digests = new DigestStore(jobs, renderer);
  const v1 = new V1Routes(data, options.env ?? process.env, { invocation: !!options.invocation, analytics, durable: invocation?.v1, digests, benchmarks: ai.benchmarks.bind(ai), verifiedAnswers: ai.verifiedAnswers.bind(ai), auditDatabase: options.membershipDatabase, ask: (request, response, context, recheck) => ai.ask(request, response, context, recheck) });
  const ownership = new JobOwnership(jobs, renderer), scheduler = new Scheduler(() => runner.tick());
  const embedApp = new EmbedApp(embedContent, data, ai, v1, invocation?.embedResult);
  const sessions = new EmbedSessions(options.membershipDatabase, metadata, policy, embedSessionKey(options.env ?? process.env), async (context, grant) => { await billingService?.expireTrials(); billingService?.assertAccess(context.tenantId); await embedContent.authorize(context, grant); if (grant.experience.kind === 'full-app') await embedApp.authorize(context, grant); });
  await sessions.initialize(!options.invocation);
  const provisioning = new HostedProvisioning(options.membershipDatabase, config, tenantMail, clock, ownership, analytics, invocation?.invitations, usage);
  if (signupCfg.enabled && (!billingService || !billingService.trialConfigured || !mail.configured)) throw new MetadataError('SIGNUP_CONFIG_INVALID', 503);
  if (billingService) await initializeSignups(options.membershipDatabase);
  const signup = billingService ? new HostedSignup(options.membershipDatabase, provisioning, billingService, mail, signupCfg, options.signupChallengeVerifier, clock) : undefined;
  const signupOperator = signup && billingService ? new SignupOperator(options.membershipDatabase, signup, billingService, clock) : undefined;
  // Prove that the durable H1/H2 schema is reachable before binding a socket.
  await options.membershipDatabase.transaction(async c => { await c.query('SELECT tenant_id FROM h1_tenants WHERE 1 = 0'); await c.query('SELECT subject FROM h2_memberships WHERE 1 = 0'); });
  await assertHostedSourcesReady(options.membershipDatabase);
  if (!options.invocation) await expireUploads(options.membershipDatabase);
  let draining = false;
  let drain: Promise<void> | undefined;
  const active = new Set<Promise<void>>();
  let requests = 0, errors = 0;
  const operator = (request: IncomingMessage): void => {
    if (request.headers.origin !== undefined || !request.headers.authorization?.startsWith('Operator ')
      || !equal(request.headers.authorization.slice(9), config.operatorKey.toString('base64url'))) throw new MetadataError('OPERATOR_REQUIRED', 403);
  };
  let signupWork: Promise<void> | undefined;
  const signupTimer = signupCfg.enabled && signupOperator ? setInterval(() => { signupWork ??= signupOperator.drain().catch(() => undefined).finally(() => { signupWork = undefined; }); }, 60_000) : undefined;
  signupTimer?.unref();
  if (signupCfg.enabled) await signupOperator?.drain();
  const verified = async (req: IncomingMessage, mcpIdentity?: Identity) => {
    try {
      const identity = mcpIdentity ?? await authenticate(req);
      if (!identity) return undefined;
      const rows = await options.membershipDatabase.transaction(c => c.query("SELECT subject FROM h2_memberships WHERE namespace_id = ? AND user_id = ? AND status = 'active' AND reset_pending = 0", [identity.namespaceId, identity.userId]));
      if (!rows.length) throw new MetadataError('AUTHENTICATION_FAILED', 401);
      return identity;
    }
    catch (error) { if (error instanceof MetadataError) throw error; throw new MetadataError('AUTHENTICATION_FAILED', 401); }
  };
  const handle = (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    requests++;
    let egressSettle: (() => Promise<void>) | undefined;
    const admitUsage = async (context: TenantContext): Promise<void> => {
      if (!usage) return;
      const reservation = await usage.reserveEgress(context);
      downloadAdmission(response, bytes => usage.assertEgressSize(reservation, bytes));
      let bytes = 0, counted = false, recording: Promise<void> | undefined;
      const startRecording = (): void => {
        // A failed settlement retains its bounded claim until expiry.
        // Never release it or retry with plain recording.
        recording ??= (counted ? usage.settleEgress(reservation, bytes) : usage.releaseEgress(reservation))
          .catch(() => { console.error('EGRESS_RECORD_FAILED'); });
      };
      // Install cleanup before consume: its denial publishes no counted
      // response, so finally must release the reservation without usage.
      egressSettle = async () => { startRecording(); await recording; };
      await usage.consume(metadata, context, 'apiCalls');
      const originalWrite = typeof response.write === 'function' ? response.write.bind(response) : undefined;
      const originalEnd = response.end.bind(response);
      if (originalWrite) response.write = ((chunk: unknown, ...args: unknown[]) => {
        bytes += egressChunkBytes(chunk, args[0]);
        return (originalWrite as (chunk: unknown, ...rest: unknown[]) => boolean)(chunk, ...args);
      }) as typeof response.write;
      response.end = ((chunk: unknown, ...args: unknown[]) => {
        if (chunk !== undefined && typeof chunk !== 'function') bytes += egressChunkBytes(chunk, args[0]);
        if (originalWrite) response.write = originalWrite;
        startRecording();
        return (originalEnd as (chunk?: unknown, ...rest: unknown[]) => ServerResponse)(chunk, ...args);
      }) as typeof response.end;
      counted = true;
    };
    let audit: { context: TenantContext; action: NonNullable<ReturnType<typeof workspaceAuditAction>> } | undefined;
    const work = (async () => {
      let path = boundary(request, config.origin);
      if ((path === '/api/access-requests' || path.startsWith('/api/signup')) && request.headers.origin === 'https://getopensight.org') {
        response.setHeader('Access-Control-Allow-Origin', 'https://getopensight.org');
        response.setHeader('Vary', 'Origin');
      }
      if (options.invocation && (path.startsWith('/api/host') || ['/healthz', '/readyz', '/metrics'].includes(path))) throw new MetadataError('RESOURCE_NOT_FOUND', 404);
      if (['/healthz', '/readyz', '/metrics', '/api/host/drain', '/api/host/reference'].includes(path)) {
        operator(request);
        method(request, response, [path.endsWith('drain') ? 'POST' : 'GET']);
        if (path === '/api/host/reference') { send(response, 200, { disclosure: referenceDisclosure, location: reference?.location ?? null, supported: !!reference }); return; }
        if (draining && path !== '/healthz' && path !== '/api/host/drain') throw new MetadataError('SERVER_DRAINING', 503);
        if (path === '/metrics') {
          const usageMetrics = await usage?.metrics() ?? '';
          response.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4', 'Cache-Control': 'no-store' });
          response.end(`# TYPE opensight_requests_total counter\nopensight_requests_total ${requests}\n# TYPE opensight_request_errors_total counter\nopensight_request_errors_total ${errors}\n${usageMetrics}`); return;
        }
        if (path === '/healthz') { send(response, 200, { alive: true }); return; }
        if (path === '/api/host/drain') {
          await body(request, []);
          draining = true; if (signupTimer) clearInterval(signupTimer); scheduler.stop(); runner.stop();
          send(response, 202, { state: 'draining' });
          setImmediate(() => { void drainHostedServer(server).catch(() => { console.error('DRAIN_FAILED'); }); }); return;
        }
        if (draining) throw new MetadataError('SERVER_DRAINING', 503);
        await hostedReadiness(options.membershipDatabase, options.tenantDatabase);
        if (reference) await options.membershipDatabase.transaction(async c => {
          for (const table of ['h8_usage', 'h8_compute_receipts', 'h8_egress_reservations', 'h8_monthly_usage', 'h8_usage_events', 'h8_audit', 'h8_recovery']) await c.query(`SELECT 1 FROM ${table} WHERE 1 = 0`);
          const row = (await c.query('SELECT version FROM h8_schema WHERE id = 1'))[0];
          if (Number(row?.version) !== 1) throw new MetadataError('MIGRATIONS_REQUIRED', 503);
        }).catch(() => { throw new MetadataError('MIGRATIONS_REQUIRED', 503); });
        send(response, 200, { ready: true }); return;
      }
      if (draining) throw new MetadataError('SERVER_DRAINING', 503);
      if (await mcp?.route(request, response, path)) return;
      if (path === '/api/mcp' && options.builtinAuth) {
        // Issue #383: the context admission resolved for this MCP request is
        // captured so a later scope-filter denial is recorded against the
        // member and tenant exactly as verified, with no second lookup.
        let mcpContext: TenantContext | undefined;
        await serveMcp(request, response, server, options.builtinAuth, config.origin, async identity => {
          if (!usage) return;
          const context = await metadata.authenticate(request, req => verified(req, identity));
          mcpContext = context;
          await billingService?.expireTrials();
          billingService?.assertAccess(context.tenantId);
          await admitUsage(context);
        }, options.invocation && { signal: options.invocation.signal, durable: !!invocation?.v1 }, async (actor, operation) => {
          // Issue #383: record the scope-filter denial once, under the verified
          // delegating member and the normalized operation (tool name == v1
          // operationId). recordWorkspaceAction never throws.
          const context = mcpContext ?? await metadata.verifiedAuditContext(actor);
          await recordWorkspaceAction(options.membershipDatabase, context,
            { action: operation.name, operationId: operation.name }, operation.method, 403);
        });
        return;
      }
      if (/^\/api\/signup(?:\/|$)/.test(path) && path !== '/api/signup/checkout') {
        if (!signup || !signupCfg.enabled) throw new MetadataError('RESOURCE_NOT_FOUND', 404);
        if (request.headers.origin !== 'https://getopensight.org' && !(path === '/api/signup/verify' && request.headers.origin === config.origin)) throw new MetadataError('UNTRUSTED_ORIGIN', 403);
        const url = new URL(path, config.origin), route = url.pathname;
        const verb = route === '/api/signup/slug' ? 'GET' : 'POST';
        if (!['/api/signup', '/api/signup/slug', '/api/signup/resend', '/api/signup/verify'].includes(route)) throw new MetadataError('RESOURCE_NOT_FOUND', 404);
        method(request, response, [verb, 'OPTIONS']);
        if (request.method === 'OPTIONS') { response.writeHead(204, { 'Access-Control-Allow-Methods': verb, 'Access-Control-Allow-Headers': 'Content-Type' }); response.end(); return; }
        const ip = request.socket.remoteAddress ?? 'unknown';
        if (route === '/api/signup/slug') { send(response, 200, await signup.slug(url.searchParams.get('slug'), ip)); return; }
        if (route === '/api/signup/verify') { const input = await body(request, ['token']); const result = await signup.verify(input.token); send(response, 'queued' in result ? 202 : 201, result); return; }
        if (route === '/api/signup/resend') { const input = await body(request, ['email']); send(response, 202, await signup.resend(input.email, ip)); return; }
        const input = await body(request, ['displayName', 'slug', 'adminName', 'adminEmail', 'challengeToken', 'hearAbout', 'hearAboutPrompt']);
        send(response, 202, await signup.request(input, ip)); return;
      }
      if (path === '/api/signup/checkout' && (!signup || !signupCfg.enabled)) throw new MetadataError('RESOURCE_NOT_FOUND', 404);
      if (path === '/api/access-requests') {
        method(request, response, ['POST', 'OPTIONS']);
        if (request.method === 'OPTIONS') {
          response.writeHead(204, { 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Cache-Control': 'no-store' });
          response.end(); return;
        }
        await limitAccessRequests(options.membershipDatabase, request.socket.remoteAddress ?? 'unknown', accessRate, Date.now());
        const raw = await readBody(request, 16 * 1024).catch((error: unknown) => {
          if (error instanceof RequestError) throw new MetadataError(error.status === 413 ? 'ACCESS_REQUEST_TOO_LARGE' : 'ACCESS_REQUEST_INVALID', error.status);
          throw error;
        });
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)
          || Object.keys(raw).some(key => !['name', 'email', 'organization', 'note', 'hearAbout', 'hearAboutPrompt'].includes(key))) throw new MetadataError('ACCESS_REQUEST_INVALID', 400);
        const input = raw as Record<string, unknown>;
        await storeAccessRequest(options.membershipDatabase, { name: input.name, email: input.email, organization: input.organization, note: input.note,
          hearAbout: input.hearAbout, hearAboutPrompt: input.hearAboutPrompt, now: Date.now() });
        send(response, 201, { received: true });
        // The request is durable before this runs; notification is best-effort
        // and can never fail or roll back the submission (issue #177).
        await notifyAccessRequests(options.membershipDatabase, mail, accessNotifyTo, Date.now()).catch(() => 0);
        return;
      }
      if (path === '/api/host/billing/webhook') {
        // Stripe authenticates with its signature, not the operator key; the
        // raw body is verified before anything in it is trusted (issue #194).
        method(request, response, ['POST']);
        if (!billingService || !billingCfg) throw new MetadataError('RESOURCE_NOT_FOUND', 404);
        const raw = await readRawBody(request);
        verifyStripeSignature(raw, request.headers['stripe-signature'], billingCfg.webhookSecret, Math.floor(Date.now() / 1000));
        const result = await billingService.handleEvent(parseStripeEvent(raw));
        send(response, 200, { received: true, duplicate: result.duplicate, handled: result.handled }); return;
      }
      if (path === '/api/host' || path.startsWith('/api/host/')) {
        const authorization = request.headers.authorization;
        const browserIdeas = /^\/api\/host\/ideas(?:\/[A-Za-z0-9_-]+)?$/.test(path);
        const browserMembership = /^\/api\/host\/tenants\/[A-Za-z0-9_-]+\/users(?:\/[A-Za-z0-9_-]+)?$/.test(path);
        const browserProvisioning = path === '/api/host/signups' && ['GET', 'PATCH'].includes(request.method ?? '') || (path === '/api/host/tenants' && ['GET', 'POST'].includes(request.method ?? ''))
          || /^\/api\/host\/tenants\/[A-Za-z0-9_-]+$/.test(path) && ['GET', 'DELETE'].includes(request.method ?? '')
          || /^\/api\/host\/tenants\/[A-Za-z0-9_-]+\/(?:invitations|suspend|resume|billing\/(?:payment-link|paid-request\/(?:grant|decline)))$/.test(path) && request.method === 'POST'
          || /^\/api\/host\/tenants\/[A-Za-z0-9_-]+\/billing$/.test(path) && request.method === 'GET'
          || /^\/api\/host\/usage\/[0-9]{4}-(?:0[1-9]|1[0-2])\/tenants\/[A-Za-z0-9_-]+$/.test(path) && request.method === 'GET';
        if (request.headers.origin !== undefined && !browserMembership && !browserIdeas && !browserProvisioning || !authorization?.startsWith('Operator ') || !equal(authorization.slice(9), config.operatorKey.toString('base64url'))) throw new MetadataError('OPERATOR_REQUIRED', 403);
        if (path === '/api/host/identity-merges') {
          operator(request); method(request, response, ['POST']);
          if (!options.builtinAuth) throw new MetadataError('BUILTIN_AUTH_UNAVAILABLE', 503);
          const input = await body(request, ['survivingSubject', 'retiredSubject', 'reason']);
          send(response, 200, await options.builtinAuth.mergeCollision(input.survivingSubject, input.retiredSubject, input.reason)); return;
        }
        if (path === '/api/host/identity-collisions') {
          operator(request); method(request, response, ['GET']);
          send(response, 200, { collisions: await identityCollisions(options.membershipDatabase) }); return;
        }
        if (path === '/api/host/signups') {
          if (!signupOperator) throw new MetadataError('RESOURCE_NOT_FOUND', 404);
          method(request, response, ['GET', 'PATCH']);
          if (request.method === 'GET') { send(response, 200, await signupOperator.status()); return; }
          const input = await body(request, ['paused']); send(response, 200, await signupOperator.setPaused(input.paused)); return;
        }
        if (path === '/api/host/ideas') {
          method(request, response, ['GET']);
          send(response, 200, { ideas: await listIdeas(options.membershipDatabase, { status: request.headers['idea-status'], tenantId: request.headers['idea-tenant'] }) }); return;
        }
        const idea = /^\/api\/host\/ideas\/([A-Za-z0-9_-]+)$/.exec(path);
        if (idea) {
          method(request, response, ['PATCH']);
          const input = await body(request, ['status', 'declineCategory', 'declineNote', 'shippedReference']);
          send(response, 200, await transitionIdea(options.membershipDatabase, idea[1]!, { status: input.status, declineCategory: input.declineCategory, declineNote: input.declineNote, shippedReference: input.shippedReference })); return;
        }
        if (path === '/api/host/access-requests') {
          method(request, response, ['GET']);
          send(response, 200, { requests: await listAccessRequests(options.membershipDatabase) }); return;
        }
        if (path === '/api/host/reference/surfaces') {
          operator(request); method(request, response, ['PUT']);
          assertReferenceSurfaces(await readBody(request));
          send(response, 200, { disclosure: referenceDisclosure }); return;
        }
        const clone = /^\/api\/host\/tenants\/([A-Za-z0-9_-]+)\/clone$/.exec(path);
        if (path === '/api/host/tenants' || clone) {
          method(request, response, clone ? ['POST'] : ['GET', 'POST']);
          if (request.method === 'GET') { send(response, 200, { tenants: await provisioning.operator.tenants() }); return; }
          const input = await body(request, ['name', 'displayName', 'slug', 'administrator', 'hearAbout', 'hearAboutPrompt']), administrator = object(input.administrator, ['email', 'name']);
          const onboarding = { name: input.name as string, displayName: input.displayName as string, slug: input.slug as string | undefined,
            hearAbout: input.hearAbout, hearAboutPrompt: input.hearAboutPrompt, administrator: { email: administrator.email as string, name: administrator.name as string } };
          if (clone) {
            const result = await provisioning.clone(idempotency(request), clone[1]!, onboarding);
            send(response, 201, { ...result, state: result.step }); return;
          }
          const result = await provisioning.provision(idempotency(request), onboarding);
          send(response, 201, { ...result, state: (await provisioning.operator.tenant(result.tenantId)).state }); return;
        }
        const operation = /^\/api\/host\/operations\/([A-Za-z0-9_-]+)$/.exec(path);
        if (operation) { method(request, response, ['GET']); send(response, 200, await provisioning.operator.inspect(identifier(operation[1]))); return; }
        if (path === '/api/host/audit') {
          method(request, response, ['GET']);
          send(response, 200, { entries: await readOperatorAudit(options.membershipDatabase) }); return;
        }
        const billing = /^\/api\/host\/usage(?:\/([^/]+)(?:\/tenants\/([A-Za-z0-9_-]+))?)?$/.exec(path);
        if (billing) {
          if (!browserProvisioning) operator(request);
          method(request, response, ['GET', 'POST']);
          const period = usageMonth(billing[1]), tenantId = billing[2];
          if (!usage) throw new MetadataError('ENTITLEMENT_UNRESOLVED', 503);
          if (request.method === 'POST') await body(request, []);
          const records = request.method === 'POST' ? await usage.rollupMonthlyUsageForPeriod(period, tenantId) : await usage.monthlyUsageForPeriod(period, tenantId);
          send(response, 200, { period, records, ...(tenantId && request.method === 'GET' ? { overview: await usage.operatorOverview(tenantId, period) } : {}) }); return;
        }
        const billingTenant = /^\/api\/host\/tenants\/([A-Za-z0-9_-]+)\/billing(?:\/(payment-link|paid-request\/(?:grant|decline)))?$/.exec(path);
        if (billingTenant) {
          if (!billingService) throw new MetadataError('RESOURCE_NOT_FOUND', 404);
          const tenantId = identifier(billingTenant[1]), billingAction = billingTenant[2];
          if (!billingAction) { method(request, response, ['GET']); send(response, 200, { billing: { ...await billingService.viewState(tenantId, true), paidRequest: await billingService.latestPaidRequest(tenantId) } }); return; }
          method(request, response, ['POST']);
          if (billingAction === 'payment-link') {
            if (!billingCfg) throw new MetadataError('RESOURCE_NOT_FOUND', 404);
            const input = await body(request, ['tier']);
            send(response, 201, await billingService.createPaymentLink(tenantId, input.tier)); return;
          }
          if (billingAction === 'paid-request/grant' || billingAction === 'paid-request/decline') {
            const input = await body(request, ['requestId', 'expectedTier']);
            if (typeof input.requestId !== 'string') throw new MetadataError('METADATA_INVALID', 400);
            await billingService.resolvePaidRequest(tenantId, billingAction === 'paid-request/grant' ? 'granted' : 'declined', undefined, input.requestId, undefined, input.expectedTier);
            send(response, 200, { billing: await billingService.viewState(tenantId, true) }); return;
          }
        }
        const tenant = /^\/api\/host\/tenants\/([A-Za-z0-9_-]+)(?:\/(suspend|resume|invitations|users)(?:\/([A-Za-z0-9_-]+))?)?$/.exec(path);
        if (tenant) {
          const tenantId = identifier(tenant[1]), action = tenant[2];
          if (!action && request.method === 'GET') { send(response, 200, await provisioning.operator.tenant(tenantId)); return; }
          if (action === 'invitations' && !tenant[3]) {
            method(request, response, ['POST']); const input = await body(request, ['email', 'name', 'role']);
            send(response, 201, await provisioning.inviteMember(idempotency(request), tenantId, { email: input.email as string, name: input.name as string, role: input.role as Parameters<HostedProvisioning['inviteMember']>[2]['role'] })); return;
          }
          if (action === 'users') {
            if (!tenant[3]) { method(request, response, ['GET']); send(response, 200, await ownership.users(tenantId)); return; }
            method(request, response, ['GET', 'DELETE']);
            if (request.method === 'GET') send(response, 200, await ownership.preview(tenantId, identifier(tenant[3])));
            else {
              const input = await body(request, ['jobs']);
              await provisioning.removeMember(tenantId, identifier(tenant[3]), disposition(input.jobs)); send(response, 200, { removed: true });
            }
            return;
          }
          if (!action || action === 'suspend' || action === 'resume') {
            method(request, response, [action ? 'POST' : 'DELETE']);
            const input = await body(request, ['expectedVersion']);
            if (reference && action === 'resume' && (await options.membershipDatabase.transaction(c => c.query('SELECT tenant_id FROM h8_recovery WHERE tenant_id = ?', [tenantId]))).length) throw new MetadataError('RESTORE_REVIEW_REQUIRED', 409);
            send(response, 200, await provisioning.transition(idempotency(request), tenantId, action === 'suspend' ? 'suspend' : action === 'resume' ? 'resume' : 'delete', input.expectedVersion as number)); return;
          }
        }
        throw new MetadataError('RESOURCE_NOT_FOUND', 404);
      }
      const peer = request.socket.remoteAddress ?? 'unknown';
      if (['/api/auth/enroll', '/api/auth/accept', '/api/auth/login', '/api/auth/login/select', '/api/auth/login/reset'].includes(path)) {
        if (!options.builtinAuth) throw new MetadataError('BUILTIN_AUTH_UNAVAILABLE', 503);
        method(request, response, ['POST']);
        if (request.headers.authorization || !['/api/auth/login', '/api/auth/login/select'].includes(path) && request.headers.cookie) throw new MetadataError('HOSTED_REQUEST_INVALID', 400);
        if (path === '/api/auth/login') {
          const input = await body(request, ['email', 'password', 'code', 'tenantId', 'remember']);
          const result = await options.builtinAuth.login(input.email, input.password, code(input.code), input.tenantId, peer, rememberMe(input.remember));
          if ('refreshToken' in result) sendBrowserSession(response, result, config.origin, clock());
          else send(response, 200, result);
        } else if (path === '/api/auth/login/reset') {
          const input = await body(request, ['resetToken', 'password', 'code']);
          send(response, 200, await options.builtinAuth.completeReset(input.resetToken, input.password, code(input.code), peer));
        } else if (path === '/api/auth/login/select') {
          const input = await body(request, ['selectionToken', 'tenantId', 'remember']);
          sendBrowserSession(response, await options.builtinAuth.completeLogin(input.selectionToken, input.tenantId, peer, rememberMe(input.remember)), config.origin, clock());
        } else {
          const input = await body(request, path.endsWith('/enroll') ? ['invitationToken', 'password'] : ['invitationToken', 'password', 'code']);
          send(response, 200, path.endsWith('/enroll') ? await options.builtinAuth.enroll(input.invitationToken, input.password, peer)
            : await options.builtinAuth.accept(input.invitationToken, input.password, code(input.code), peer));
        }
        return;
      }
      if (path === '/api/auth/restore') {
        if (!options.builtinAuth) throw new MetadataError('BUILTIN_AUTH_UNAVAILABLE', 503);
        method(request, response, ['POST']);
        if (request.headers.authorization) throw new MetadataError('HOSTED_REQUEST_INVALID', 400);
        await body(request, []);
        let presented: string | undefined;
        try { presented = readRefreshCookie(request); } catch { presented = undefined; }
        try {
          sendBrowserSession(response, await options.builtinAuth.restore(presented), config.origin, clock());
        } catch (error) {
          // Issue #379: a 401 for a token a concurrent rotation already
          // consumed is stale — the winning response may have installed the
          // replacement cookie in the shared jar, and expiring the cookie
          // here would delete it. Only genuinely dead credentials clear it.
          // Tri-state: true = a live replacement exists (keep the cookie),
          // false = the credential is proven dead (clear it), undefined =
          // the check itself failed, so the answer is inconclusive and the
          // cookie is left alone rather than risk deleting a winner.
          let superseded: boolean | undefined = false;
          if (presented !== undefined) {
            try { superseded = await options.builtinAuth.restoreSuperseded(presented); } catch { superseded = undefined; }
          }
          if (error instanceof MetadataError && error.status === 401 && superseded === false) {
            response.setHeader('Set-Cookie', sessionCookieHeaders('', 0, config.origin, clock()));
          }
          throw error;
        }
        return;
      }
      if (path === '/api/auth/link' || path === '/api/auth/merges') {
        const auth = options.builtinAuth;
        if (!auth) throw new MetadataError('BUILTIN_AUTH_UNAVAILABLE', 503);
        method(request, response, [path === '/api/auth/link' ? 'POST' : 'GET']);
        const token = auth.bearer(request);
        if (path === '/api/auth/link') {
          const input = await body(request, ['email', 'password', 'code']);
          send(response, 200, await auth.linkIdentity(token, input.email, input.password, input.code, peer));
        } else send(response, 200, { merges: await auth.listOwnMerges(token) });
        return;
      }
      if (path === '/api/auth/logout') {
        if (!options.builtinAuth) throw new MetadataError('BUILTIN_AUTH_UNAVAILABLE', 503);
        method(request, response, ['POST']);
        await body(request, []);
        response.setHeader('Set-Cookie', sessionCookieHeaders('', 0, config.origin, clock()));
        const token = request.headers.authorization ? options.builtinAuth.bearer(request) : undefined;
        await options.builtinAuth.logoutBrowser(readRefreshCookie(request), token);
        send(response, 200, { loggedOut: true }); return;
      }
      // SR2/SR3 supply durable admission/artifacts and event claims. Never run
      // the single-node data/job/embedding plane just because Lambda can invoke it.
      const invitationPath = /^\/api\/(?:namespaces\/[^/]+\/)?invitations(?:\/[A-Za-z0-9_-]+)?$/;
      const memberAction = /^\/api\/(?:namespaces\/[A-Za-z0-9_-]+\/)?users\/([A-Za-z0-9_-]+)\/(reinstate|transfer-assets)$/.exec(path);
      // #581 Read-only capability probes need authentication but no storage adapter.
      const notebookProbe = request.method === 'GET' && /^\/api\/(?:namespaces\/[A-Za-z0-9_-]+\/)?notebooks(?:\/[A-Za-z0-9_-]{1,512}(?:\/runs)?)?$/.test(path);
      if (options.invocation && !['/api/session', '/api/auth/switch', '/api/auth/logout', '/api/auth/link', '/api/auth/merges', '/api/namespaces', '/api/users', '/api/groups'].includes(path)
        && !notebookProbe && !memberAction && !invitationPath.test(path) && !/^\/api\/(?:namespaces\/[A-Za-z0-9_-]+\/)?(?:ideas|(?:admin\/)?error-reports|query-timeout\/config|admin\/(?:query-watch|help)|users\/removed)$/.test(path)
        && !invocation?.allows(path)) throw new MetadataError('SERVERLESS_STORAGE_REQUIRED', 503);
      if (await unsubscribeRoute(request, response, path, digests)) return;
      if (await invocation?.embedOperation?.(request, response, path, sessions)) return;
      if (await embedApp.route(request, response, path, sessions, options.invocation?.signal)) return;
      if (await embedSessionRoute(request, response, path, sessions, embedContent, invocation?.embedResult, invocation?.resultMaxBytes, invocation?.idleReconnect)) return;
      // Every other request, including unknown and legacy routes, must verify first.
      let context: TenantContext;
      try { context = await metadata.authenticate(request, verified); }
      catch (error) {
        // Issue #383: a scope denial thrown after the OAuth member was verified
        // still earns one audit record, attributed to that member. The verified
        // actor rides the error (see verifiedScopeActor); invalid credentials
        // carry none and stay unrecorded. The context is built from the actor
        // captured at verification time, so a later suspension cannot erase
        // the record. Recording failures never change the denial.
        const actor = verifiedScopeActor(error);
        if (actor) {
          try {
            const auditPath = path.replace(/^\/api\/namespaces\/[^/]+\//, '/api/');
            // workspaceAuditAction excludes history reads: a *successful* read
            // stays unrecorded, but its scope denial is a refusal like any
            // other and records under the same normalized operation the MCP
            // transport uses.
            const action = workspaceAuditAction(request.method ?? 'GET', auditPath)
              ?? ((request.method ?? 'GET') === 'GET' && auditPath === '/api/v1/workspace/action-history'
                ? { action: 'list_workspace_action_history', operationId: 'list_workspace_action_history' } : undefined);
            if (action) audit = { context: await metadata.verifiedAuditContext(actor), action };
          } catch { /* the original denial below is the response either way */ }
        }
        throw error;
      }
      const action = workspaceAuditAction(request.method ?? 'GET', path.replace(/^\/api\/namespaces\/[^/]+\//, '/api/'));
      if (action) audit = { context, action };
      path = scopePath(path, context);
      // The pre-auth dark-flag check above only sees the literal path, so a
      // namespace-scoped checkout reaches here already normalized (#216):
      // recheck the flag on the normalized path before any checkout handling.
      if (path === '/api/signup/checkout' && (!signup || !signupCfg.enabled)) throw new MetadataError('RESOURCE_NOT_FOUND', 404);
      // Billing past-due gate (issue #194): a tenant paused for non-payment
      // gets no hosted access until an admin resolution reopens it. The
      // tenant's data is untouched; only access pauses.
      await billingService?.expireTrials();
      // Waitlist composition must not exempt legacy operator tenants without
      // billing from their existing API/egress limits. Preserve Stripe's
      // established resolution boundary and exempt actual trial/paid records.
      const resolutionPath = !!billingService && (!!billingCfg || billingService.hasRecord(context.tenantId))
        && ['/api/session', '/api/auth/logout', '/api/auth/switch', '/api/auth/link', '/api/auth/merges', '/api/billing', '/api/billing/paid-request', '/api/signup/checkout', '/api/workspace/export', '/api/workspace/close'].includes(path);
      if (billingService && resolutionPath) {
        const user = await metadata.get(context, { kind: 'user', id: context.userId });
        if (['/api/billing', '/api/billing/paid-request', '/api/signup/checkout', '/api/workspace/export', '/api/workspace/close'].includes(path)) {
          if (!hasCapability(user.body.role as Parameters<typeof hasCapability>[0], 'admin')) throw new MetadataError('SECURITY_ADMIN_REQUIRED', 403);
          if (path === '/api/billing') { method(request, response, ['GET']); send(response, 200, { billing: await billingService.viewState(context.tenantId, true), trial: billingService.trial(context.tenantId), checkoutEnabled: signupCfg.enabled && !!billingCfg }); return; }
          if (path === '/api/billing/paid-request') {
            if (request.headers.origin !== config.origin) throw new MetadataError('UNTRUSTED_ORIGIN', 403);
            method(request, response, ['POST', 'DELETE']);
            if (request.method === 'POST') {
              const input = await body(request, ['tier']);
              await billingService.requestPaidPlan(context.tenantId, input.tier, context.userId, context.namespaceId);
            } else {
              const member = (await options.membershipDatabase.transaction(c => c.query("SELECT subject FROM h2_memberships WHERE tenant_id = ? AND namespace_id = ? AND user_id = ? AND status = 'active' AND reset_pending = 0", [context.tenantId, context.namespaceId, context.userId])))[0];
              if (!member) throw new MetadataError('BILLING_REQUESTER_UNRESOLVED', 403);
              // The mutation rechecks current admin authority inside its own
              // locking boundary (#254); this read only names the audit actor.
              await billingService.resolvePaidRequest(context.tenantId, 'withdrawn', String(member.subject), undefined, { userId: context.userId, namespaceId: context.namespaceId });
            }
            send(response, 200, { billing: await billingService.viewState(context.tenantId, true) }); return;
          }
          if (path === '/api/signup/checkout') {
            if (!billingCfg) throw new MetadataError('RESOURCE_NOT_FOUND', 404);
            if (request.headers.origin !== config.origin) throw new MetadataError('UNTRUSTED_ORIGIN', 403);
            method(request, response, ['POST']); const input = await body(request, ['tier']); send(response, 201, await billingService.createCheckoutSession(context.tenantId, input.tier)); return;
          }
          if (path === '/api/workspace/export') {
            method(request, response, ['GET']);
            send(response, 200, await exportWorkspace(metadata, data.data, context)); return;
          }
          method(request, response, ['POST']); const input = await body(request, ['confirmTenantId']);
          if (input.confirmTenantId !== context.tenantId) throw new MetadataError('WORKSPACE_CONFIRMATION_REQUIRED', 400);
          const tenant = await provisioning.operator.tenant(context.tenantId);
          await provisioning.transition(`close-${context.tenantId}`, context.tenantId, 'delete', tenant.version);
          send(response, 200, { closed: true, message: 'Workspace closed. Erasure follows the operator D-84 maintenance flow.' }); return;
        }
      }
      if (!resolutionPath) billingService?.assertAccess(context.tenantId);
      // The outer MCP request owns the API call and the bytes delivered to the client.
      if (!resolutionPath && !isMcpToolRequest(request)) await admitUsage(context);
      if (await analyticsSettingsRoute(request, response, path, '', analytics, context, async () => {
        const user = await metadata.get(context, { kind: 'user', id: context.userId });
        if (!hasCapability(user.body.role as Parameters<typeof hasCapability>[0], 'admin')) throw new MetadataError('SECURITY_ADMIN_REQUIRED', 403);
      })) return;
      if (path === '/api/error-reports') {
        const verb = method(request, response, ['GET', 'POST']);
        if (verb === 'GET') { send(response, 200, reports.preview()); return; }
        await limitErrorReports(options.membershipDatabase, context, clock());
        // Ignore all unrecognized fields, including claimed principals. Only
        // the authenticated workspace selects the switch and cap.
        const input = object(await readBody(request, 16 * 1024));
        await metadata.revisions(context);
        send(response, 200, await reports.submit(context.tenantId, input)); return;
      }
      if (path === '/api/admin/error-reports') {
        const verb = method(request, response, ['GET', 'POST']);
        const input = verb === 'POST' ? await body(request, ['automatic']) : undefined;
        const user = await metadata.get(context, { kind: 'user', id: context.userId });
        if (!hasCapability(user.body.role as Parameters<typeof hasCapability>[0], 'admin')) throw new MetadataError('SECURITY_ADMIN_REQUIRED', 403);
        send(response, 200, input ? await reports.configure(context.tenantId, input.automatic) : await reports.settings(context.tenantId)); return;
      }
      if (path === '/api/ideas') {
        method(request, response, ['GET', 'POST']);
        if (request.method === 'GET') { send(response, 200, { ideas: await myIdeas(options.membershipDatabase, context) }); return; }
        await limitIdeas(options.membershipDatabase, context, Date.now());
        const input = await body(request, ['title', 'description', 'surface']);
        send(response, 201, await submitIdea(options.membershipDatabase, context, { title: input.title, description: input.description, surface: input.surface })); return;
      }
      if (path.startsWith('/api/ideas/')) throw new MetadataError('IDEA_NOT_FOUND', 404);
      if (path === '/api/session') {
        method(request, response, ['GET']);
        const user = await metadata.get(context, { kind: 'user', id: context.userId });
        // The workspace label rides the session: display_name with tenant_id
        // fallback, plus the internal slug (or null). The ID stays in the
        // session data; it is just no longer presented as the label.
        const tenant = (await options.membershipDatabase.transaction(c => c.query('SELECT display_name, slug FROM h1_tenants WHERE tenant_id = ?', [context.tenantId])))[0];
        const workspaceName = workspaceLabel(tenant?.display_name, context.tenantId);
        const workspaceSlug = typeof tenant?.slug === 'string' ? tenant.slug : null;
        send(response, 200, { id: user.id, namespaceId: context.namespaceId, tenantId: context.tenantId, workspaceName, workspaceSlug, ...user.body, errorReporting: await reports.settings(context.tenantId), trial: billingService?.trial(context.tenantId) ?? null, billingPaused: billingService?.accessPaused(context.tenantId) ?? false, ...(billingService ? { billing: await billingService.viewState(context.tenantId, hasCapability(user.body.role as Parameters<typeof hasCapability>[0], 'admin')) } : {}), ...(invocation ? { capabilities: invocation.capabilities } : {}) }); return;
      }
      if (path === '/api/auth/switch') {
        if (!options.builtinAuth) throw new MetadataError('BUILTIN_AUTH_UNAVAILABLE', 503);
        method(request, response, ['POST']);
        const input = await body(request, ['tenantId']), token = options.builtinAuth.bearer(request);
        sendBrowserSession(response, await options.builtinAuth.switchTenant(token, input.tenantId), config.origin, clock());
        return;
      }
      if (path === '/api/namespaces') {
        method(request, response, ['GET']); await metadata.revisions(context);
        send(response, 200, [{ id: context.namespaceId, tenantId: context.tenantId }]); return;
      }
      if ((!options.invocation || invocation?.jobs) && await jobRoute(request, response, path, context, jobs, renderer, mail)) return;
      if (path === '/api/admin/help' || path === '/api/users' || path === '/api/groups' || path === '/api/users/removed' || memberAction) {
        method(request, response, memberAction ? ['POST'] : ['GET']);
        const user = await metadata.get(context, { kind: 'user', id: context.userId });
        if (!hasCapability(user.body.role as Parameters<typeof hasCapability>[0], 'admin')) throw new MetadataError('SECURITY_ADMIN_REQUIRED', 403);
        if (path === '/api/admin/help') { send(response, 200, adminHelp(true)); return; }
        if (path === '/api/users/removed') {
          send(response, 200, await provisioning.listRemovedMembers(context)); return;
        }
        if (memberAction) {
          const reinstate = memberAction[2] === 'reinstate';
          const input = await body(request, reinstate ? ['tenantId'] : ['toUserId', 'tenantId']);
          if (Object.hasOwn(input, 'tenantId')) throw new MetadataError('FORGED_PRINCIPAL', 403);
          if (reinstate) {
            await provisioning.reinstateMember(context, memberAction[1]!);
            send(response, 200, { reinstated: true });
          } else send(response, 200, await provisioning.transferMemberAssets(context, memberAction[1]!, identifier(input.toUserId)));
          return;
        }
        const users = path === '/api/users';
        const resources = await metadata.list(context, users ? 'user' : 'group');
        const activity = users ? await provisioning.listTenantActivity(context) : undefined;
        send(response, 200, resources.map(r => ({ id: r.id, namespaceId: context.namespaceId, ...r.body,
          ...(activity && { lastActivityAt: activity.get(r.id) ?? null }) }))); return;
      }
      if (path === '/api/invitations/accept') {
        method(request, response, ['POST']);
        if (!options.builtinAuth) throw new MetadataError('BUILTIN_AUTH_UNAVAILABLE', 503);
        const input = await body(request, ['token']);
        send(response, 200, await options.builtinAuth.acceptInvitation(context, input.token, peer)); return;
      }
      const invitation = /^\/api\/invitations(?:\/([A-Za-z0-9_-]+))?$/.exec(path);
      if (invitation) {
        const user = await metadata.get(context, { kind: 'user', id: context.userId });
        if (!hasCapability(user.body.role as Parameters<typeof hasCapability>[0], 'admin')) throw new MetadataError('SECURITY_ADMIN_REQUIRED', 403);
        method(request, response, invitation[1] ? ['DELETE'] : ['GET', 'POST']);
        if (request.method === 'GET') send(response, 200, await provisioning.listTenantInvitations(context));
        else if (request.method === 'POST') {
          const input = await body(request, ['email', 'name', 'role', 'tenantId']);
          if (Object.hasOwn(input, 'tenantId')) throw new MetadataError('FORGED_PRINCIPAL', 403);
          send(response, 201, await provisioning.inviteTenantMember(context, { email: input.email as string, name: input.name as string, role: input.role as Parameters<HostedProvisioning['inviteMember']>[2]['role'] }));
        } else {
          if (request.headers['content-length'] && request.headers['content-length'] !== '0' || request.headers['transfer-encoding']) {
            const input = await body(request, ['tenantId']);
            if (Object.hasOwn(input, 'tenantId')) throw new MetadataError('FORGED_PRINCIPAL', 403);
          }
          await provisioning.revokeTenantInvitation(context, invitation[1]!); send(response, 200, { deleted: true });
        }
        return;
      }
      if (/^\/api\/(namespaces|users|invitations)(?:\/|$)/.test(path)) throw new MetadataError('OPERATOR_REQUIRED', 403);
      // Notebooks are local/organization-only in v1 (#281, #285): on a hosted
      // server every notebook path answers 404 RESOURCE_NOT_FOUND — the
      // contract the web page maps to its designed unavailable notice — rather
      // than the generic 503 capability fallback, which it shows as an error.
      if (path === '/api/notebooks' || path.startsWith('/api/notebooks/')) throw new MetadataError('RESOURCE_NOT_FOUND', 404);
      if (path === '/api/query-timeout/config') throw new MetadataError('QUERY_TIMEOUT_UNAVAILABLE', 409);
      if (path === '/api/admin/query-watch') throw new MetadataError('QUERY_WATCH_UNAVAILABLE', 409);
      if (path === '/api/renderer/config') throw new MetadataError('RENDERER_SELF_HOSTED_ONLY', 409);
      if (path === '/api/embedding/config') {
        method(request, response, ['GET', 'PUT']);
        const result = request.method === 'GET' ? await embedding.get(context)
          : await embedding.put(context, await body(request, embedConfigFields), expectedEmbedRevision(request.headers['if-match']));
        response.setHeader('ETag', `"${result.revision}"`);
        send(response, 200, result); return;
      }
      if (/^\/api\/embedding\/domains(?:\/|$)/.test(path)) throw new MetadataError(reference ? 'UNSUPPORTED' : 'EMBED_FEATURE_UNSUPPORTED', 422);
      if (['/api/embedding/sessions', '/api/embedding/GenerateEmbedUrlForRegisteredUser', '/api/embedding/GenerateEmbedUrlForAnonymousUser'].includes(path)) {
        method(request, response, ['POST']);
        if (request.headers.origin !== undefined) throw new MetadataError('EMBED_BACKEND_REQUIRED', 403);
        const anonymous = path.endsWith('GenerateEmbedUrlForAnonymousUser');
        send(response, 200, await sessions.issue(context, await readBody(request), anonymous)); return;
      }
      const embedSession = /^\/api\/embedding\/sessions\/([A-Za-z0-9_-]{32})(?:\/(renew))?$/.exec(path);
      if (embedSession) {
        method(request, response, [embedSession[2] ? 'POST' : 'DELETE']);
        if (request.headers.origin !== undefined) throw new MetadataError('EMBED_BACKEND_REQUIRED', 403);
        await body(request, []);
        if (embedSession[2]) send(response, 200, await sessions.renew(context, embedSession[1]!));
        else { await sessions.revoke(context, embedSession[1]!); send(response, 200, { revoked: true }); }
        return;
      }
      data.beginRequest(context, request, response, options.invocation?.signal);
      const recheck = async () => {
        const current = await metadata.authenticate(request, verified);
        if (current.tenantId !== context.tenantId || current.namespaceId !== context.namespaceId || current.userId !== context.userId) throw new MetadataError('AUTHENTICATION_FAILED', 401);
        await metadata.revisions(context);
      };
      if (await invocation?.route(request, response, path, context, recheck)) return;
      if (await ai.route(request, response, path, context, recheck)) return;
      if (await data.route(request, response, path, context, recheck)) return;
      if (await v1.route(request, response, path, context, recheck)) return;
      // Input tables are local-store only in v1 (#161): on a hosted server
      // every input-table path answers the same 404 RESOURCE_NOT_FOUND
      // contract, so the Tables page shows its input-tables unavailable
      // notice instead of hiding the hosted computed tables behind a page
      // error (#307).
      if (path === '/api/input-tables' || path.startsWith('/api/input-tables/')) throw new MetadataError('RESOURCE_NOT_FOUND', 404);
      throw new MetadataError('HOSTED_CAPABILITY_UNAVAILABLE', 503);
    })().catch((error: unknown) => {
      errors++; request.resume();
      const dataError = error instanceof ConnectorError || error instanceof S3SourceError || error instanceof QueryEngineError || error instanceof PrepError || error instanceof UploadError || error instanceof BlazeError;
      const status = dataError ? 422 : error instanceof MetadataError || error instanceof RequestError || error instanceof SecurityError ? error.status : 500;
      const errorCode = dataError ? error.code : error instanceof MetadataError || error instanceof SecurityError ? error.code : error instanceof RequestError ? 'HOSTED_REQUEST_INVALID' : 'HOSTED_INTERNAL_ERROR';
      const quotaMessage = error instanceof DuplicateSignIn ? error.detail : error instanceof AIError ? error.message : publicQuotaMessage(error);
      const field = error instanceof MetadataError && error.code === 'METADATA_INVALID' && error.detail && typeof error.detail === 'object' && 'field' in error.detail
        && typeof error.detail.field === 'string' && ['name', 'displayName', 'slug', 'administrator.name', 'administrator.email', 'hearAbout', 'hearAboutPrompt'].includes(error.detail.field) ? error.detail.field : undefined;
      send(response, status, { errorCode, ...(field ? { field } : {}), ...(quotaMessage === undefined ? {} : { Message: quotaMessage }) });
    }).finally(async () => {
      try {
        if (audit) await recordWorkspaceAction(options.membershipDatabase, audit.context, audit.action, request.method ?? 'GET', response.statusCode);
        await egressSettle?.();
      } finally { active.delete(work); }
    });
    active.add(work);
    return work;
  };
  const server = createServer((request, response) => { void handle(request, response); });
  handlers.set(server, handle);
  if (invocation) invocationFinishes.set(server, async () => { await analytics.close(); await invocation.finish(); });
  let expiryWork: Promise<void> | undefined;
  const expiryTimer = options.invocation ? undefined : setInterval(() => {
    expiryWork ??= expireUploads(options.membershipDatabase).catch(() => { /* Reads still fail closed on expiry. */ }).finally(() => { expiryWork = undefined; });
  }, 60000);
  if (!options.invocation) { await runner.recover(); server.once('listening', () => scheduler.start()); }
  expiryTimer?.unref(); server.once('close', () => { if (signupTimer) clearInterval(signupTimer); v1.close(); clearInterval(expiryTimer); scheduler.stop(); budgets.close(); void analytics.close(); });
  drains.set(server, () => drain ??= (async () => {
    draining = true; if (signupTimer) clearInterval(signupTimer); scheduler.stop(); runner.stop(); clearInterval(expiryTimer);
    await Promise.all([...active]); await scheduler.idle(); await expiryWork; await signupWork; await analytics.close(); await budgets.shutdown();
    v1.close();
    if (reference) await options.membershipDatabase.transaction(c => appendOperatorAudit(c, { action: 'reference.drained' }));
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  })());
  server.requestTimeout = 15000; server.headersTimeout = 10000;
  return server;
}

/** Selected built-in verifier, composed through the same seam as future verifier routers. */
export async function createBuiltinHostedServer(options: Omit<HostedServerOptions, 'security' | 'builtinAuth'>): Promise<Server> {
  const config = hostedConfig(options.env);
  if (!options.invocation) await initializeAuth(options.membershipDatabase);
  const builtinAuth = await HostedAuth.create(options.membershipDatabase, config, Date.now, !options.invocation);
  return createHostedApiServer({ ...options, builtinAuth, security: { authenticate: builtinAuth.authenticate } });
}
