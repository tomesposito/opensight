import type { PublicReport, ReportDetails, ReportResult, ReportStamp } from './error-report.js';
import type { RendererSettings, RendererUpdate } from '@opensight/embedding-sdk/renderer';
import type { MigrationGuidance } from '@opensight/o-interpreter';
import type { McpInteraction, McpConnection } from './mcp-oauth.js';
import type { PrepJoinDiagnostics } from '@opensight/query-engine/browser';
import type { Notebook, NotebookSummary, NotebookContent, NotebookRun, NotebookSnapshot, NotebookDataset } from './notebooks.js';
import type { MetricSubscriptionInput, MetricSubscription, MetricDigestPreview } from './metric-digests.js';
import type { Idea } from './ideas.js';
import type { InputAuditEntry, InputCellValue, InputColumn, InputRow, InputTableFull, InputTableSummary } from './input-tables.js';
import type { BundleDataSet } from '@opensight/bundle-parser';
import type { PrepTemplate } from './prep-templates.js';
import type { MetricDatasetOption, MetricList, MetricSummary, MetricHistory } from './governed-metrics.js';
import type { MetricDataset, MetricDefinition } from '@opensight/query-engine/browser';
import type { DashboardSummary, PublishedDashboard, ControlValues } from './published-dashboard.js';
import type { EmbeddedAnalysisRecord } from './EmbeddedAnalysis.js';
export interface HostedAnalysisSummary { kind: 'analysis'; id: string; name: string }
import type { HostedAnalysisInput, Publication } from './hosted-publish.js';
import type { PrepPipeline } from '@opensight/bundle-parser/prep';
import type { PrepPreview, QueryResult } from '@opensight/query-engine';
import type { PrepSourceSummary } from './data-prep.js';
import type { ConnectorState } from '@opensight/query-engine/browser';
import { connectionClient } from './connection-client.js';
import type { UploadSummary } from '@opensight/query-engine';
import type { InterpretationResult, CalculationResult } from '@opensight/o-interpreter';
import type { CalculatedField } from './authoring.js';
import { isRole, type Role } from '@opensight/query-engine/browser';
import type { Session } from './access.js';
import type { BundleDefinition } from '@opensight/bundle-parser';
import { convertDefinition, object } from './definition-converter.js';
import type { QueryTiming, Row } from './model.js';
import { transportCapabilities, assembleResult, directUpload, operationStatus, reservationStatus, type TransportCapabilities, type UploadProgress } from './object-transfers.js';
import { createWorkspaceStartup } from './workspace-startup.js';
import { hostedExecution, prepSources, type HostedPrepDataset, type PrepDatasetsResponse, type PrepSaveResponse } from './prep-contracts.js';

/** OpenSight HTTP projection; the API supplies the engine's trusted metadata. */
export type { InteractiveQuery as QueryRequest } from '@opensight/query-engine/browser';
import type { InteractiveQuery as QueryRequest } from '@opensight/query-engine/browser';
export interface QueryResponse extends QueryTiming {
  contextColumns?: Record<string, string>;
  metrics?: readonly import('@opensight/query-engine/browser').PublishedMetric[];
  columns: { name: string; type: 'string' | 'number' }[];
  rows: Row[];
  execution?: ExecutionProvenance;
  provenance?: QueryResult['provenance'];
}
export interface ExecutionSettings {
  mode: 'DIRECT_QUERY' | 'BLAZE' | 'STORED';
  intervalMinutes: number | null;
  refreshMode?: 'FULL' | 'INCREMENTAL';
  watermarkColumn?: string;
  keyColumns?: string[];
}
export interface ExecutionStatus extends ExecutionSettings {
  version?: number;
  materializationReason?: string | null;
  state: 'direct' | 'empty' | 'running' | 'ready' | 'error' | 'evicted' | 'invalidated' | 'unknown' | 'current' | 'stale' | 'refresh-failed';
  failedAt?: string | null; downloadsEnabled?: boolean;
  lastRefreshedAt: string | null; rowCount: number | null; bytes: number | null; nextRefreshAt: string | null;
  watermark?: number | string | null;
  lastChange?: { inserted: number; updated: number; unchanged: number; watermarkBefore: number | string | null; watermarkAfter: number | string | null } | null;
  error: { code: string; message: string; causeCode?: string } | null;
}
export interface ExecutionProvenance {
  mode: ExecutionSettings['mode']; cached: boolean; refreshedAt: string | null;
  cachedInputs: { datasetId: string; refreshedAt: string }[];
}
export interface PreparedRows {
  columns: import('@opensight/bundle-parser/prep').PrepColumn[];
  rows: Record<string, string | number | boolean | null>[];
  rowCount: number; truncated: boolean; execution?: ExecutionProvenance;
}
export interface DatasetRefreshStatus {
  lastGood: string | null;
  state: 'never' | 'running' | 'ready' | 'error';
  error: { code: string; message: string } | null;
}

export type ResourceKind = 'analysis' | 'dashboard';
export interface DefinitionResponse {
  id: string;
  name?: string;
  definition: BundleDefinition;
}
export const DEFAULT_API_URL = '/api';

/** Only the tenant member list includes activity. Namespace users omit it. */
export interface ListedUser extends Session { lastActivityAt?: string | null }
export interface Invitation { id: string; namespaceId: string; name: string; role: Role; invitedBy?: string; email?: string; expiresAt: string }
export interface TenantJob { id: string; ownerId: string; version: number; spec: { kind: 'refresh' | 'report' | 'alert' | 'digest'; enabled: boolean }; stopped: boolean; nextRun: string | null }
export interface JobHistory { id: string; state: string; errorCode: string | null; createdAt: string; finishedAt: string | null }
export interface JobDelivery { delivery_id: string; recipient_id: string; state: string; attempts: number; error_code: string | null }
export interface AICredits { period: string; limit: number | null; used: number; remaining: number; resetsAt: string }
export interface AIStatus { configured: boolean; state: 'configured' | 'not-configured' | 'needs-approval' | 'credit-limit'; mode?: 'managed' | 'byo' | 'off'; credits?: AICredits | null; managedAvailable?: boolean }
export interface OAnswer extends InterpretationResult {
  provenance?: { kind: 'verified'; verifiedAnswerId: string; version?: number; owner: string; lastVerifiedAt: string };
}
export interface OPlanTile { question: string; status: 'ok' | 'failed' | 'credit-limited'; result?: InterpretationResult; code?: string; message?: string }
export interface OPlan { sheetTitle: string; tiles: OPlanTile[]; delivered: number }
export interface ORequest { question: string; dashboardId?: string; datasetId?: string; calculatedFields?: readonly CalculatedField[] }
export interface QueryTimeoutConfig {
  configuredMs: number | null;
  defaultMs: number;
  deploymentMaximumMs: number;
  effectiveMs: number;
  revision: number;
}
export interface AnalyticsConfig { enabled: boolean; override: boolean | null; defaultEnabled: boolean; configured: boolean }
export type AIConsentRecord = { by: string; at: string } & (
  { mode: 'managed'; decision: 'granted' | 'declined' } |
  { mode: 'byo'; decision: 'granted'; provider: 'openai' | 'anthropic' | 'openai-compatible' });
export interface AIConfig extends AIStatus {
  provider: 'openai' | 'anthropic' | 'openai-compatible' | 'bedrock' | null;
  model: string; baseUrl?: string; hasKey: boolean; configured: boolean;
  keyStorage: 'ephemeral' | 'encrypted-file' | 'encrypted-metadata'; canSaveKey: boolean; compatibleBaseUrls: string[];
  consent?: AIConsentRecord | null;
}

export interface LoginInput { email: string; password: string; code: string; tenantId?: string }
export interface SignInLink { mergeId: string; createdAt: number; actor: string; reason: string | null }
export interface SignedIn { session: Session; expiresAt: number }
export interface WorkspaceSelectionInfo { tenantId: string; name: string; slug: string | null }
export interface WorkspaceSelection {
  kind: 'selection'; email: string; workspaces: WorkspaceSelectionInfo[];
  selectionToken: string; selectionExpiresAt: number;
}
export interface SignInReset { kind: 'reset'; resetToken: string; secret: string; uri: string }
export type LoginResult = SignedIn | WorkspaceSelection | SignInReset;
export type Enrollment = { enrollmentRequired: false } | { enrollmentRequired: true; secret: string; uri: string };
export function isWorkspaceSelection(value: LoginResult | undefined): value is WorkspaceSelection {
  return !!value && 'kind' in value && value.kind === 'selection';
}
export const SHORT_SESSION_MS = 15 * 60_000;
export const MAX_SESSION_MS = 600 * 60_000;

export class ApiError extends Error {
  constructor(message: string, readonly status?: number, readonly errorCode?: string) { super(message); this.name = 'ApiError'; }
}

export class QueryError extends ApiError {
  constructor(message: string, readonly errorCode: string, readonly path: string) {
    super(message, 422); this.name = 'QueryError';
  }
}

// QUEUE_WAIT_EXCEEDED is the server's transient queue-pressure rejection: the
// query was never admitted, so re-asking after a short wait is safe and is how
// the server's own delivery workers treat the same code. The wait honors the
// caller's AbortSignal so a superseded visual never retries in the background.
function queueRetryDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal!.reason); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface AvailabilityEvent { kind: 'authentication-required' | 'connection-required'; errorCode?: string }
export interface SnowflakeConnection {
  account: string; warehouse: string; database: string; role: string; schema: string; table: string;
  tokenType: 'PROGRAMMATIC_ACCESS_TOKEN' | 'OAUTH'; token: string;
}
export type { ConnectedTable } from './connection-client.js';
export function createApiClient(baseUrl = DEFAULT_API_URL, fetcher: typeof fetch = globalThis.fetch, options: { onDemand?: boolean } = {}) {
  const base = (baseUrl.trim() || DEFAULT_API_URL).replace(/\/+$/, '');
  const onDemand = options.onDemand === true, subscribers = new Set<(event: AvailabilityEvent) => void>();
  const errorListeners = new Set<(code: string) => void>();
  const subscribeErrors = (listener: (code: string) => void) => {
    errorListeners.add(listener);
    return () => { errorListeners.delete(listener); };
  };
  function capture(code: string, expected: number, signal?: AbortSignal | null) {
    if (expected !== generation || signal?.aborted) return;
    for (const listener of errorListeners) listener(code);
  }
  let startup: ReturnType<typeof createWorkspaceStartup> | undefined;
  const connect = (signal?: AbortSignal) => (startup ??= createWorkspaceStartup(fetcher)).connect(signal);
  const subscribeAvailability = (listener: (event: AvailabilityEvent) => void) => { subscribers.add(listener); return () => { subscribers.delete(listener); }; };
  const notifyAvailability = (event: AvailabilityEvent) => { if (onDemand) for (const listener of subscribers) listener(event); };
  // This closure is the only bearer store. Never persist it in browser storage.
  let credential: { token: string; expiresAt: number } | undefined;
  let generation = 0;
  let capabilities: TransportCapabilities | undefined;
  function clearSession() { credential = undefined; capabilities = undefined; generation++; }
  function currentSession(expected: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (expected !== generation) throw new ApiError('Session changed during request.', 401, 'AUTH_REQUEST_SUPERSEDED');
    if (credential && credential.expiresAt <= Date.now()) { clearSession(); notifyAvailability({ kind: 'authentication-required', errorCode: 'SESSION_EXPIRED' }); throw new ApiError('Your session has expired.', 401, 'SESSION_EXPIRED'); }
  }
  function controlBody(body: unknown): string {
    const json = JSON.stringify(body);
    if (capabilities && new TextEncoder().encode(json).length > capabilities.controlJsonBytes) throw new ApiError('This request exceeds the workspace JSON limit.', 413, 'CONTROL_PAYLOAD_TOO_LARGE');
    return json;
  }
  async function authenticatedFetch(url: string, options: RequestInit): Promise<Response> {
    const current = generation;
    if (credential && credential.expiresAt <= Date.now()) {
      clearSession();
      notifyAvailability({ kind: 'authentication-required', errorCode: 'SESSION_EXPIRED' });
      throw new ApiError('Your session has expired.', 401, 'SESSION_EXPIRED');
    }
    const reporting = url === base + '/api/error-reports' || url === base + '/api/admin/error-reports';
    let response: Response;
    try {
      response = await fetcher(url, credential ? { ...options, credentials: 'omit', headers: { ...options.headers, Authorization: `Bearer ${credential.token}` } } : options);
    } catch (error) {
      if (!reporting && !(error instanceof Error && error.name === 'AbortError')) capture('NETWORK_ERROR', current, options.signal);
      throw error;
    }
    if (current !== generation) throw new ApiError('Session changed during request.', 401, 'AUTH_REQUEST_SUPERSEDED');
    if (!reporting && onDemand && (response.status === 401 || [502, 503, 504].includes(response.status))) {
      const body: unknown = await response.clone().json().catch(() => undefined);
      if (current !== generation) throw new ApiError('Session changed during request.', 401, 'AUTH_REQUEST_SUPERSEDED');
      const code = body && typeof body === 'object' && 'errorCode' in body && typeof body.errorCode === 'string' ? body.errorCode : undefined;
      if (response.status === 401 && credential) {
        clearSession(); notifyAvailability({ kind: 'authentication-required', errorCode: code });
        throw new ApiError('Your session is no longer valid. Sign in again.', 401, code);
      }
      if ([502, 504].includes(response.status) || ['WORKSPACE_STARTING', 'WORKSPACE_UNAVAILABLE', 'WORKSPACE_MAINTENANCE'].includes(code ?? '')) notifyAvailability({ kind: 'connection-required', errorCode: code });
    }
    return response;
  }
  async function fetchRenderRead(url: string, options: RequestInit): Promise<Response> {
    if (options.signal) {
      // A replaced render can cancel its reads before they use a server slot.
      const expected = generation;
      await Promise.resolve();
      currentSession(expected, options.signal);
    }
    return authenticatedFetch(url, options);
  }
  async function authResponse(response: Response, enrollment = false): Promise<Record<string, unknown>> {
    const value: unknown = await response.json().catch(() => undefined);
    const body = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    if (response.status === 401 && body?.errorCode === 'AUTHENTICATION_FAILED'
      && typeof body.Message === 'string' && body.Message.startsWith('Duplicate sign-ins ')) {
      throw new ApiError('Authentication request failed.', 401, 'DUPLICATE_SIGN_INS');
    }
    if (!response.ok) throw new ApiError(enrollment && typeof body?.Message === 'string' ? body.Message : 'Authentication request failed.', response.status, typeof body?.errorCode === 'string' ? body.errorCode : undefined);
    if (!body) throw new ApiError('Invalid authentication response.', response.status, 'AUTH_RESPONSE_INVALID');
    return body;
  }
  async function enrollmentRequest(route: 'enroll' | 'accept', input: { invitationToken: string; password: string; code?: string }, signal?: AbortSignal) {
    // These public auth endpoints reject cookies and Authorization. Secrets
    // travel only in the JSON body, never in URLs, headers or persisted state.
    return authResponse(await fetcher(`${base}/api/auth/${route}`, {
      method: 'POST', credentials: 'omit', signal,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    }), true);
  }
  async function enroll(invitationToken: string, password: string, signal?: AbortSignal): Promise<Enrollment> {
    const body = await enrollmentRequest('enroll', { invitationToken, password }, signal);
    if (body.enrollmentRequired === false) return { enrollmentRequired: false };
    if (body.enrollmentRequired !== true || typeof body.secret !== 'string' || !/^[A-Z2-7]{32}$/.test(body.secret) || typeof body.uri !== 'string') {
      throw new ApiError('Invalid enrollment response.', undefined, 'AUTH_RESPONSE_INVALID');
    }
    return { enrollmentRequired: true, secret: body.secret, uri: body.uri };
  }
  async function acceptEnrollment(invitationToken: string, password: string, code: string, signal?: AbortSignal): Promise<void> {
    const body = await enrollmentRequest('accept', { invitationToken, password, code }, signal);
    if (body.accepted !== true) throw new ApiError('Invalid enrollment response.', undefined, 'AUTH_RESPONSE_INVALID');
  }
  function workspaceSelection(body: Record<string, unknown>): WorkspaceSelection {
    const invalid = () => new ApiError('Invalid authentication response.', undefined, 'AUTH_RESPONSE_INVALID');
    if (body.selectionRequired !== true || typeof body.email !== 'string' || !Array.isArray(body.workspaces) || body.workspaces.length < 2
      || typeof body.selectionToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.selectionToken)
      || typeof body.selectionExpiresAt !== 'number' || !Number.isSafeInteger(body.selectionExpiresAt) || body.selectionExpiresAt <= Date.now()) throw invalid();
    const workspaces = body.workspaces.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalid();
      const workspace = item as Record<string, unknown>;
      if (typeof workspace.tenantId !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(workspace.tenantId) || typeof workspace.name !== 'string' || !workspace.name
        || (workspace.slug !== null && typeof workspace.slug !== 'string')) throw invalid();
      return { tenantId: workspace.tenantId, name: workspace.name, slug: workspace.slug };
    });
    if (new Set(workspaces.map(w => w.tenantId)).size !== workspaces.length) throw invalid();
    return { kind: 'selection', email: body.email, workspaces, selectionToken: body.selectionToken, selectionExpiresAt: body.selectionExpiresAt };
  }
  async function establishSession(body: Record<string, unknown>, remember: boolean, signal: AbortSignal | undefined, current: number, started: number, onAuthenticated?: () => void): Promise<SignedIn> {
    if (current !== generation || signal?.aborted) throw new ApiError('Sign-in cancelled.', undefined, 'AUTH_REQUEST_SUPERSEDED');
    if (typeof body.token !== 'string' || !/^[A-Za-z0-9_.-]{1,1017}$/.test(body.token) ||
        typeof body.expiresAt !== 'number' || !Number.isSafeInteger(body.expiresAt) || body.expiresAt <= Date.now() || (typeof body.tenantId !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(body.tenantId))) {
      throw new ApiError('Invalid authentication response.', undefined, 'AUTH_RESPONSE_INVALID');
    }
    const expectedTenant = body.tenantId;
    const expiresAt = Math.min(body.expiresAt, started + (remember ? MAX_SESSION_MS : SHORT_SESSION_MS));
    credential = { token: body.token, expiresAt };
    onAuthenticated?.();
    const session = await getSession(signal);
    if (current !== generation || signal?.aborted) throw new ApiError('Sign-in cancelled.', undefined, 'AUTH_REQUEST_SUPERSEDED');
    if (session.tenantId !== expectedTenant) throw new ApiError('Invalid authentication response.', undefined, 'AUTH_RESPONSE_INVALID');
    if (expiresAt <= Date.now()) throw new ApiError('Your session has expired.', 401, 'SESSION_EXPIRED');
    return { session, expiresAt };
  }
  async function login(input: LoginInput, remember: boolean, signal?: AbortSignal, onAuthenticated?: () => void): Promise<LoginResult> {
    clearSession();
    const current = generation, started = Date.now();
    try {
      // Credentials establish identity; same-origin accepts the HttpOnly refresh
      // cookie. A workspace is supplied only on an explicit direct retry.
      const body = await authResponse(await fetcher(`${base}/api/auth/login`, {
        method: 'POST', credentials: 'same-origin', signal,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: input.email, password: input.password, code: input.code, tenantId: input.tenantId, remember }),
      }));
      if (body.resetRequired === true) {
        currentSession(current, signal);
        if (typeof body.resetToken !== 'string' || !body.resetToken || body.resetToken.length > 4096
          || typeof body.secret !== 'string' || !/^[A-Z2-7]{32}$/.test(body.secret) || typeof body.uri !== 'string'
          || 'token' in body || 'selectionToken' in body) throw new ApiError('Invalid reset response.', undefined, 'AUTH_RESPONSE_INVALID');
        return { kind: 'reset', resetToken: body.resetToken, secret: body.secret, uri: body.uri };
      }
      if (body.selectionRequired === true) {
        if (current !== generation || signal?.aborted) throw new ApiError('Sign-in cancelled.', undefined, 'AUTH_REQUEST_SUPERSEDED');
        return workspaceSelection(body);
      }
      return await establishSession(body, remember, signal, current, started, onAuthenticated);
    } catch (error) {
      if (current === generation) clearSession();
      throw error;
    }
  }
  async function completeReset(resetToken: string, password: string, code: string, signal?: AbortSignal): Promise<void> {
    const body = await authResponse(await fetcher(`${base}/api/auth/login/reset`, {
      method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', signal,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ resetToken, password, code }),
    }));
    if (body.reset !== true) throw new ApiError('Invalid reset response.', undefined, 'AUTH_RESPONSE_INVALID');
  }
  async function selectWorkspace(selectionToken: string, tenantId: string, remember: boolean, signal?: AbortSignal, onAuthenticated?: () => void): Promise<SignedIn> {
    clearSession();
    const current = generation, started = Date.now();
    try {
      // Complete the credential challenge and accept the HttpOnly cookie.
      const body = await authResponse(await fetcher(`${base}/api/auth/login/select`, {
        method: 'POST', credentials: 'same-origin', signal,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ selectionToken, tenantId, remember }),
      }));
      if (body.tenantId !== tenantId) throw new ApiError('Invalid authentication response.', undefined, 'AUTH_RESPONSE_INVALID');
      return await establishSession(body, remember, signal, current, started, onAuthenticated);
    } catch (error) {
      if (current === generation) clearSession();
      throw error;
    }
  }
  async function restoreSession(signal?: AbortSignal, onAuthenticated?: () => void): Promise<SignedIn> {
    clearSession();
    const current = generation, started = Date.now();
    try {
      const body = await authResponse(await fetcher(`${base}/api/auth/restore`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: '{}',
      }));
      // The server preserves the original remember-me deadline; no browser
      // storage flag is needed to recover it after a page reload.
      return await establishSession(body, true, signal, current, started, onAuthenticated);
    } catch (error) {
      if (current === generation) clearSession();
      throw error;
    }
  }
  async function linkIdentity({ email, password, code }: LoginInput, signal?: AbortSignal): Promise<{ merged: true; mergeId: string }> {
    const expected = generation;
    currentSession(expected, signal);
    if (!credential) throw new ApiError('Sign in to continue.', 401, 'AUTHENTICATION_FAILED');
    // A 401 can be the other sign-in's failed proof. The usual on-demand
    // resource handler would clear this still-valid session on that response.
    const body = await authResponse(await fetcher(`${base}/api/auth/link`, {
      method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', signal,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${credential.token}` },
      body: controlBody({ email, password, code }),
    }));
    currentSession(expected, signal);
    if (body.merged !== true || typeof body.mergeId !== 'string' || !body.mergeId) throw new ApiError('Invalid link response.', undefined, 'AUTH_RESPONSE_INVALID');
    return { merged: true, mergeId: body.mergeId };
  }
  async function listOwnMerges(signal?: AbortSignal): Promise<SignInLink[]> {
    const expected = generation;
    if (!credential) throw new ApiError('Sign in to continue.', 401, 'AUTHENTICATION_FAILED');
    const body = await authResponse(await authenticatedFetch(`${base}/api/auth/merges`, {
      method: 'GET', signal, cache: 'no-store', redirect: 'error', headers: { Accept: 'application/json' },
    }));
    currentSession(expected, signal);
    const invalid = () => new ApiError('Invalid link history.', undefined, 'AUTH_RESPONSE_INVALID');
    if (!Array.isArray(body.merges)) throw invalid();
    return body.merges.map((value: unknown) => {
      if (!value || typeof value !== 'object') throw invalid();
      const { mergeId, createdAt, actor, reason } = value as Record<string, unknown>;
      if (typeof mergeId !== 'string' || !mergeId || typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt)
        || typeof actor !== 'string' || (reason !== null && typeof reason !== 'string')) throw invalid();
      return { mergeId, createdAt, actor, reason };
    });
  }
  async function logout(signal?: AbortSignal): Promise<void> {
    const current = generation;
    try {
      const body = await authResponse(await fetcher(`${base}/api/auth/logout`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(credential ? { Authorization: `Bearer ${credential.token}` } : {}) }, body: '{}',
      }));
      if (body.loggedOut !== true) throw new ApiError('Invalid sign-out response.', undefined, 'AUTH_RESPONSE_INVALID');
    } finally { if (current === generation) clearSession(); }
  }
  async function rawResource(route: string, method = 'GET', body?: unknown, signal?: AbortSignal, key?: string, headers: Record<string, string> = {}, received?: (response: Response) => void): Promise<unknown> {
    const expected = generation;
    const response = await authenticatedFetch(`${base}${route}`, { method, ...(signal ? { signal } : {}), credentials: 'same-origin', headers: { ...headers, Accept: 'application/json', ...(key ? { 'Idempotency-Key': key } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: controlBody(body) }) });
    // Error responses are not always JSON: the edge and a starting workspace
    // can answer with an empty body. Never let the parser's raw TypeError
    // reach the UI; name the failure like the auth paths already do.
    const value: unknown = await response.json().catch(() => undefined);
    if (value === undefined || !response.ok) {
      const code = value === undefined ? 'API_RESPONSE_INVALID'
        : value && typeof value === 'object' && 'errorCode' in value && typeof value.errorCode === 'string' ? value.errorCode : 'API_REQUEST_FAILED';
      // Unsupported capability probes render a normal empty state. Never
      // report a report failure, cancellation or a superseded session.
      const unsupported = method === 'GET' && (
        (route.startsWith('/api/notebooks') || route === '/api/input-tables') && response.status === 404 && code === 'RESOURCE_NOT_FOUND'
        || route === '/api/query-timeout/config' && response.status === 409);
      if (!unsupported && response.status !== 401 && route !== '/api/error-reports' && route !== '/api/admin/error-reports') capture(code, expected, signal);
    }
    if (value === undefined) throw new ApiError('The server returned an unreadable response.', response.status, 'API_RESPONSE_INVALID');
    if (!response.ok) {
      const error = object(value, 'API error');
      const message = typeof error.Message === 'string' ? error.Message : typeof error.message === 'string' ? error.message : 'Request failed';
      throw new ApiError(`${typeof error.errorCode === 'string' ? `${error.errorCode}: ` : ''}${message}`, response.status, typeof error.errorCode === 'string' ? error.errorCode : undefined);
    }
    currentSession(expected, signal); received?.(response); return value;
  }
  async function resolveResult(value: unknown, expected: number, signal?: AbortSignal): Promise<unknown> {
    if (!value || typeof value !== 'object' || !('operation' in value)) return value;
    if (!capabilities?.resultChunks) throw new ApiError('Result transfers are not available in this session.', 503, 'RESULT_TRANSPORT_REQUIRED');
    return assembleResult(value, capabilities.resultChunks.maxResultBytes, route => rawResource(route, 'GET', undefined, signal), () => currentSession(expected, signal));
  }
  async function resource<T>(route: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
    const expected = generation;
    return await resolveResult(await rawResource(route, method, body, signal), expected, signal) as T;
  }
  const getTransportCapabilities = () => capabilities ? structuredClone(capabilities) : undefined;
  const getOperation = async (id: string, signal?: AbortSignal) => operationStatus(await rawResource(`/api/operations/${encodeURIComponent(id)}`, 'GET', undefined, signal));
  const getUploadReservation = async (id: string, signal?: AbortSignal) => reservationStatus(await rawResource(`/api/uploads/reservations/${encodeURIComponent(id)}`, 'GET', undefined, signal));
  const cancelOperation = async (id: string, expectedRevision: number, signal?: AbortSignal) => operationStatus(await rawResource(`/api/operations/${encodeURIComponent(id)}`, 'DELETE', { expectedRevision }, signal));
  const cancelUploadReservation = async (id: string, expectedRevision: number, signal?: AbortSignal) => reservationStatus(await rawResource(`/api/uploads/reservations/${encodeURIComponent(id)}`, 'DELETE', { expectedRevision }, signal));
  const uploadDirectFile = (file: Blob, config: Readonly<Record<string, string>>, expiresAt: string, progress: (value: UploadProgress) => void, signal?: AbortSignal) => {
    if (!capabilities?.directUploads) throw new ApiError('Direct uploads are not available in this session.', 503, 'UPLOAD_TRANSPORT_REQUIRED');
    const expected = generation;
    return directUpload(file, config, expiresAt, rawResource, fetcher, () => currentSession(expected, signal), progress, signal);
  };
  const getDatasetExecution = async (id: string): Promise<ExecutionStatus> => {
    const status = await resource<ExecutionStatus | ExecutionSettings>(`/api/datasets/${encodeURIComponent(id)}/execution`);
    if ('state' in status) return status;
    // Read configuration and its optimistic version together; /execution alone
    // supplies no version in hosted mode.
    const saved = await resource<HostedPrepDataset>(`/api/datasets/${encodeURIComponent(id)}/prep`);
    return hostedExecution(saved.execution, saved.version);
  };
  async function getLocalData(signal?: AbortSignal): Promise<boolean> {
    const response = await authenticatedFetch(`${base}/api/local-data`, { signal, credentials: 'same-origin', headers: { Accept: 'application/json' } });
    if (!response.ok) return false;
    const value = object(await response.json(), 'Local data capability');
    return value.mode === 'local' && value.maxUploadBytes === 8388608 && value.uploadTtlSeconds === 86400;
  }
  const setDatasetExecution = async (id: string, settings: ExecutionSettings & { expectedVersion?: number }): Promise<ExecutionStatus> => {
    const result = await resource<ExecutionStatus | ExecutionSettings>(`/api/datasets/${encodeURIComponent(id)}/execution`, 'PUT', settings);
    return 'state' in result ? result : hostedExecution(result, settings.expectedVersion === undefined ? undefined : settings.expectedVersion + 1);
  };
  const refreshBlaze = async (id: string): Promise<ExecutionStatus> => {
    const result = await resource<ExecutionStatus | { mode: 'BLAZE'; state: 'ready' }>(`/api/datasets/${encodeURIComponent(id)}/refresh`, 'POST', {});
    // Hosted refresh acknowledges completion, but supplies neither configuration
    // nor cache telemetry. Do not present its partial body as a local status.
    return 'intervalMinutes' in result ? result : getDatasetExecution(id);
  };
  const publishStoredTable = (id: string) => resource<ExecutionStatus>(`/api/datasets/${encodeURIComponent(id)}/publish`, 'POST', {});
  const downloadStoredTable = async (id: string, format: 'csv' | 'xlsx'): Promise<Blob> => {
    const expected = generation;
    const response = await authenticatedFetch(`${base}/api/datasets/${encodeURIComponent(id)}/download`, {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: controlBody({ format }),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { errorCode?: string; Message?: string };
      throw new ApiError(body.Message ?? body.errorCode ?? 'Table download failed', response.status, body.errorCode);
    }
    const blob = await response.blob(); currentSession(expected); return blob;
  };
  const listPrepTemplates = async (signal?: AbortSignal): Promise<PrepTemplate[]> => {
    const items: PrepTemplate[] = []; let cursor: string | null = null;
    do { const page = await rawResource('/api/v1/prep-templates', 'GET', undefined, signal, undefined, cursor ? { Cursor: cursor } : {}) as { items: PrepTemplate[]; nextCursor: string | null }; items.push(...page.items); cursor = page.nextCursor; } while (cursor);
    return items;
  };
  const proposePrepTemplate = (id: string, datasetId: string, name: string) => rawResource('/api/v1/prep-templates', 'POST', { id, datasetId, name }) as Promise<PrepTemplate>;
  const publishPrepTemplate = (id: string, version: number) => rawResource(`/api/v1/prep-templates/${encodeURIComponent(id)}/publish`, 'POST', {}, undefined, undefined, { 'If-Match': `"${version}"` }) as Promise<PrepTemplate>;
  const createFromPrepTemplate = (template: PrepTemplate, id: string, name: string, bindings: Record<string, import('@opensight/bundle-parser/prep').PrepInput>) => rawResource(`/api/v1/prep-templates/${encodeURIComponent(template.id)}/datasets`, 'POST', { id, name, bindings }, undefined, undefined, { 'If-Match': `"${template.version}"` }) as Promise<{ resource: BundleDataSet; version: number }>;
  const promoteCalculation = (id: string, dataset: MetricDataset, calculationId: string, definition: MetricDefinition) => rawResource('/api/v1/metrics/promote-calc', 'POST', { id, dataset, calculationId, definition }) as Promise<MetricSummary>;
  const metricDatasets = async (signal?: AbortSignal): Promise<MetricDatasetOption[]> => {
    const items: MetricDatasetOption[] = []; let cursor: string | null = null;
    do { const page = await rawResource('/api/v1/metric-datasets', 'GET', undefined, signal, undefined, cursor ? { Cursor: cursor } : {}) as { items: MetricDatasetOption[]; nextCursor: string | null }; items.push(...page.items); cursor = page.nextCursor; } while (cursor);
    return items;
  };
  const listMetrics = async (datasetId: string, signal?: AbortSignal, dataset?: MetricDataset): Promise<MetricList> => {
    const items: MetricSummary[] = []; let cursor: string | null = null, canCreate = false, canPublish = false;
    do {
      const value = await rawResource(`/api/v1/datasets/${encodeURIComponent(datasetId)}/metrics`, 'GET', undefined, signal, undefined, { ...(cursor ? { Cursor: cursor } : {}), ...(dataset ? { 'Metric-Dataset': JSON.stringify(dataset) } : {}) }) as MetricList & { nextCursor: string | null };
      items.push(...value.items); canCreate = value.canCreate; canPublish = value.canPublish; cursor = value.nextCursor;
    } while (cursor);
    return { items, canCreate, canPublish };
  };
  const saveMetric = (id: string, dataset: MetricDataset, definition: MetricDefinition, version?: number) => rawResource(version === undefined ? '/api/v1/metrics' : `/api/v1/metrics/${encodeURIComponent(id)}`, version === undefined ? 'POST' : 'PUT', version === undefined ? { id, dataset, definition } : { definition }, undefined, `metric-save-${id}-${version ?? 0}`, version === undefined ? {} : { 'If-Match': `"${version}"` }) as Promise<MetricSummary>;
  const publishMetric = (id: string, version: number) => rawResource(`/api/v1/metrics/${encodeURIComponent(id)}/publish`, 'POST', {}, undefined, `metric-publish-${id}-${version}`, { 'If-Match': `"${version}"` }) as Promise<MetricSummary>;
  const metricHistory = async (id: string): Promise<MetricHistory[]> => {
    const items: MetricHistory[] = []; let cursor: string | null = null;
    do { const value = await rawResource(`/api/v1/metrics/${encodeURIComponent(id)}/versions`, 'GET', undefined, undefined, undefined, cursor ? { Cursor: cursor } : {}) as { items: MetricHistory[]; nextCursor: string | null }; items.push(...value.items); cursor = value.nextCursor; } while (cursor);
    return items;
  };
  const getPreparedRows = (id: string) => resource<PreparedRows>(`/api/datasets/${encodeURIComponent(id)}/rows`);
  const listNotebooks = (signal?: AbortSignal) => resource<{ notebooks: NotebookSummary[]; canCreate: boolean }>('/api/notebooks', 'GET', undefined, signal);
  const getNotebook = (id: string, signal?: AbortSignal) => resource<Notebook>(`/api/notebooks/${encodeURIComponent(id)}`, 'GET', undefined, signal);
  const createNotebook = (input: NotebookContent) => resource<Notebook>('/api/notebooks', 'POST', input);
  const updateNotebook = (id: string, input: NotebookContent & { version: number }) => resource<Notebook>(`/api/notebooks/${encodeURIComponent(id)}`, 'PATCH', input);
  const deleteNotebook = (id: string) => resource<{ deleted: boolean }>(`/api/notebooks/${encodeURIComponent(id)}`, 'DELETE');
  const runNotebook = (id: string, parameters: Record<string, string | number>, cellId?: string) => resource<NotebookRun>(`/api/notebooks/${encodeURIComponent(id)}/run`, 'POST', { parameters, ...(cellId ? { cellId } : {}) });
  const notebookDatasets = (signal?: AbortSignal) => resource<{ datasets: NotebookDataset[] }>('/api/notebooks/datasets', 'GET', undefined, signal);
  const notebookRuns = (id: string, signal?: AbortSignal) => resource<{ runs: NotebookRun[] }>(`/api/notebooks/${encodeURIComponent(id)}/runs`, 'GET', undefined, signal);
  const snapshotNotebookCell = (id: string, cellId: string) => resource<NotebookSnapshot>(`/api/notebooks/${encodeURIComponent(id)}/cells/${encodeURIComponent(cellId)}/snapshot`, 'POST', {});
  const listInputTables = () => resource<{ tables: InputTableSummary[] }>('/api/input-tables');
  const getInputTable = (id: string) => resource<InputTableFull>(`/api/input-tables/${encodeURIComponent(id)}`);
  const createInputTable = (body: { name: string; boundDatasetId?: string | null; columns: InputColumn[]; editors?: string[] }) => resource<InputTableFull>('/api/input-tables', 'POST', body);
  const updateInputTable = (id: string, body: { name?: string; boundDatasetId?: string | null }) => resource<InputTableFull>(`/api/input-tables/${encodeURIComponent(id)}`, 'PATCH', body);
  const deleteInputTable = (id: string) => resource<{ deleted: true }>(`/api/input-tables/${encodeURIComponent(id)}`, 'DELETE');
  const setInputTableEditors = (id: string, editors: string[]) => resource<InputTableFull>(`/api/input-tables/${encodeURIComponent(id)}/editors`, 'PUT', { editors });
  const addInputTableRow = (id: string, values: Record<string, InputCellValue>) => resource<{ row: InputRow; version: number }>(`/api/input-tables/${encodeURIComponent(id)}/rows`, 'POST', { values });
  const updateInputTableRow = (id: string, rowId: string, values: Record<string, InputCellValue>, expectedVersion: number) => resource<{ row: InputRow; version: number }>(`/api/input-tables/${encodeURIComponent(id)}/rows/${encodeURIComponent(rowId)}`, 'PATCH', { values, expectedVersion });
  const deleteInputTableRow = (id: string, rowId: string) => resource<{ deleted: true; version: number }>(`/api/input-tables/${encodeURIComponent(id)}/rows/${encodeURIComponent(rowId)}`, 'DELETE');
  const getInputTableAudit = (id: string) => resource<{ entries: InputAuditEntry[] }>(`/api/input-tables/${encodeURIComponent(id)}/audit`);
  const listPrepDatasets = (signal?: AbortSignal) => resource<PrepDatasetsResponse>('/api/prep-datasets', 'GET', undefined, signal);
  const listPrepSourceSummaries = (signal?: AbortSignal) => resource<PrepSourceSummary[]>('/api/prep-sources', 'GET', undefined, signal);
  const dismissSource = (id: string, expectedVersion: number) =>
    resource<{ dismissed: true }>(`/api/sources/${encodeURIComponent(id)}/dismiss`, 'POST', { expectedVersion });
  // Credential-bearing writes must never follow a redirect, retry, or surface a provider response.
  const connections = connectionClient(async (path, method, body, status, signal) => {
    const expected = generation;
    const response = await authenticatedFetch(base + path, {
      method, credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: controlBody(body),
    });
    const result = await response.json().catch(() => undefined);
    currentSession(expected, signal);
    if (!response.ok) throw new ApiError('Connection request failed.', response.status,
      typeof result?.errorCode === 'string' ? result.errorCode : undefined);
    if (response.status !== status) throw new ApiError('Unexpected response.', 502, 'API_RESPONSE_INVALID');
    return result;
  });
  const connectSnowflake = (id: string, connection: SnowflakeConnection, consent: boolean, signal?: AbortSignal) =>
    connections.saveConnection(id, 'snowflake', { ...connection }, consent, signal);
  const listPrepSources = async (saved?: PrepDatasetsResponse) => {
    const [catalog, sources] = await Promise.all([saved ?? listPrepDatasets(), listPrepSourceSummaries()]);
    return prepSources(catalog, sources);
  };
  const savePrep = (id: string, name: string, pipeline: PrepPipeline, expectedVersion?: number) => resource<PrepSaveResponse>(`/api/datasets/${encodeURIComponent(id)}/prep`, 'PUT', { name, pipeline, ...(expectedVersion === undefined ? {} : { expectedVersion }) });
  const deletePrep = (id: string, expectedVersion?: number) => resource<{ deleted: true } | { removed: true }>(`/api/datasets/${encodeURIComponent(id)}/prep`, 'DELETE', expectedVersion === undefined ? undefined : { expectedVersion });
  const joinDiagnostics = (id: string, pipeline: PrepPipeline, through: string) => resource<PrepJoinDiagnostics>(`/api/datasets/${encodeURIComponent(id)}/prep/join-diagnostics`, 'POST', { pipeline, through });
  const previewPrep = (id: string, pipeline: PrepPipeline, through: string | null, limit = 100) => resource<PrepPreview>(`/api/datasets/${encodeURIComponent(id)}/prep/preview`, 'POST', { pipeline, through, limit });
  const uploadFile = (body: { config: Readonly<Record<string, string>>; base64: string; name?: string; expiresAt?: string;
    policy?: { rowLevel: false; rowRules: [] } }) => resource<UploadSummary & { name?: string }>('/api/uploads', 'POST', body);
  const validateConnector = (id: string, config: Readonly<Record<string, string>>) => resource<ConnectorState>(`/api/connectors/${encodeURIComponent(id)}/connect`, 'POST', { config });
  const getAdminHelp = (signal: AbortSignal) => resource<{
    title: string; intro: string; steps: string[]; image: string; alt: string; recovery: string; updated: string | null;
  }[]>('/api/admin/help', 'GET', undefined, signal);
  const listUsers = () => resource<ListedUser[]>('/api/users');
  const listJobs = () => resource<TenantJob[]>('/api/jobs');
  const jobRecipients = () => resource<{ id: string; name: string; email: string }[]>('/api/job-recipients');
  const jobHistory = (id: string) => resource<JobHistory[]>(`/api/jobs/${encodeURIComponent(id)}/runs`);
  const jobDeliveries = (id: string) => resource<JobDelivery[]>(`/api/jobs/${encodeURIComponent(id)}/deliveries`);
  const retryJobDelivery = (id: string, deliveryId: string) => resource<JobDelivery>(`/api/jobs/${encodeURIComponent(id)}/deliveries/${encodeURIComponent(deliveryId)}/retry`, 'POST', {});
  const runJob = (id: string) => resource<JobHistory>(`/api/jobs/${encodeURIComponent(id)}/runs`, 'POST', {});
  const saveUser = (id: string, body: { name: string; role: Role }) => resource<Session>(`/api/users/${encodeURIComponent(id)}`, 'PUT', body);
  const deleteUser = (id: string) => resource<{ deleted: true }>(`/api/users/${encodeURIComponent(id)}`, 'DELETE');
  const listInvitations = () => resource<Invitation[]>('/api/invitations');
  const inviteUser = (body: ({ id: string } | { email: string }) & { name: string; role: Role }) => resource<{ invitation: Invitation; token: string }>('/api/invitations', 'POST', body);
  const revokeInvitation = (id: string) => resource<{ deleted: true }>(`/api/invitations/${encodeURIComponent(id)}`, 'DELETE');
  const acceptInvitation = (token: string) => resource<Session | { accepted: true }>('/api/invitations/accept', 'POST', { token });
  const getAIStatus = () => resource<AIStatus>('/api/o/status');
  const oExtension = async <T>(path: string, request: ORequest & { currentQuestion?: string }): Promise<T> => {
    try { return await resource<T>(path, 'POST', request); }
    catch (e) { if (e instanceof ApiError && e.status === 404) throw new ApiError('AI Assistant dashboard generation and revision are not configured on this server.', 404, 'AI_NOT_CONFIGURED'); throw e; }
  };
  const planO = (request: ORequest) => oExtension<OPlan>('/api/o/plan', request);
  const reviseO = (request: ORequest & { currentQuestion: string }) => oExtension<InterpretationResult & { question: string }>('/api/o/revise', request);
  const migrationGuidance = (importId: string) => resource<{ migration: MigrationGuidance }>('/api/v1/ai/ask', 'POST', { question: 'Review this QuickSight import', migration: { phase: 'after-import', importId } });
  const generateO = (request: ORequest) => resource<OAnswer>('/api/o/generate', 'POST', request);
  const generateCalculation = (request: ORequest) => resource<CalculationResult>('/api/o/calculation', 'POST', request);
  const getRendererSettings = (signal?: AbortSignal) => resource<RendererSettings>('/api/renderer/config', 'GET', undefined, signal);
  const saveRendererSettings = (update: RendererUpdate, revision: number) =>
    rawResource('/api/renderer/config', 'PUT', update, undefined, undefined, { 'If-Match': '"' + revision + '"' }) as Promise<RendererSettings>;
  const getQueryTimeoutSettings = (signal?: AbortSignal) => resource<QueryTimeoutConfig>('/api/query-timeout/config', 'GET', undefined, signal);
  const saveQueryTimeoutSettings = (update: { queryTimeoutMs: number | null }, revision: number) =>
    rawResource('/api/query-timeout/config', 'PUT', update, undefined, undefined, { 'If-Match': '"' + revision + '"' }) as Promise<QueryTimeoutConfig>;
  const getAnalyticsConfig = () => resource<AnalyticsConfig>('/api/admin/analytics');
  const saveAnalyticsConfig = (enabled: boolean) => resource<AnalyticsConfig>('/api/admin/analytics', 'POST', { enabled });
  const getAIConfig = () => resource<AIConfig>('/api/admin/ai');
  const saveAIConfig = (config: Partial<Pick<AIConfig, 'provider' | 'model' | 'baseUrl' | 'mode'>> | { consent: 'granted' | 'declined' }) => resource<AIConfig>('/api/admin/ai', 'POST', config);
  const saveAIKey = (key: string) => resource<AIConfig>('/api/admin/ai/key', 'POST', { key });
  const testAIConnection = () => resource<{ ok: true }>('/api/admin/ai/test', 'POST', {});
  const checkout = (tier: 'light' | 'regular' | 'heavy') => resource<{ url: string }>('/api/signup/checkout', 'POST', { tier });
  const requestPaidPlan = (tier: import('./TrialBilling.js').PaidTier) => resource<{ billing: import('./TrialBilling.js').BillingState }>('/api/billing/paid-request', 'POST', { tier });
  const withdrawPaidRequest = () => resource<{ billing: import('./TrialBilling.js').BillingState }>('/api/billing/paid-request', 'DELETE');
  const exportWorkspace = () => resource<unknown>('/api/workspace/export');
  const closeWorkspace = (confirmTenantId: string) => resource<{ closed: boolean }>('/api/workspace/close', 'POST', { confirmTenantId });
  async function getSession(signal?: AbortSignal): Promise<Session> {
    const expected = generation;
    const response = await authenticatedFetch(`${base}/api/session`, { signal, credentials: 'same-origin', headers: { Accept: 'application/json' } });
    if (!response.ok) {
      // Keep the machine-readable reason without exposing backend messages or
      // proxy HTML in startup guidance. Some outages do not return JSON at all.
      const body: unknown = await response.json().catch(() => undefined);
      const code = body !== null && typeof body === 'object' && 'errorCode' in body && typeof body.errorCode === 'string' ? body.errorCode : undefined;
      throw new ApiError('Session request failed.', response.status, code);
    }
    const body = object(await response.json(), 'Session');
    if (!isRole(body.role) || typeof body.id !== 'string' || typeof body.namespaceId !== 'string' || typeof body.name !== 'string') throw new ApiError('Invalid session.');
    currentSession(expected, signal); capabilities = transportCapabilities(body.capabilities);
    // The workspace label rides the session; older servers omit both fields,
    // in which case the tenant ID stays the label (never a typed input).
    const tenantId = typeof body.tenantId === 'string' ? body.tenantId : undefined;
    if (body.workspaceName !== undefined && typeof body.workspaceName !== 'string'
      || body.workspaceSlug !== undefined && body.workspaceSlug !== null && typeof body.workspaceSlug !== 'string') throw new ApiError('Invalid session.');
    const reporting = body.errorReporting;
    const errorReporting = tenantId && reporting && typeof reporting === 'object' && 'automatic' in reporting && typeof reporting.automatic === 'boolean'
      ? { automatic: reporting.automatic } : undefined;
    const workspaceName = typeof body.workspaceName === 'string' && body.workspaceName ? body.workspaceName : tenantId;
    return {
      id: body.id, namespaceId: body.namespaceId, name: body.name, role: body.role,
      ...(body.renderer === 'echarts' || body.renderer === 'native' || body.renderer === 'external' ? { renderer: body.renderer } : {}),
      ...(tenantId ? { tenantId } : {}), ...(workspaceName ? { workspaceName } : {}),
      ...(errorReporting ? { errorReporting } : {}),
      billingPaused: body.billingPaused === true,
      trial: body.trial && typeof body.trial === 'object' && typeof (body.trial as Record<string, unknown>).endsAt === 'string' && Number.isInteger((body.trial as Record<string, unknown>).daysRemaining)
        ? body.trial as { endsAt: string; daysRemaining: number } : null,
      ...(body.billing && typeof body.billing === 'object' ? { billing: body.billing as import('./TrialBilling.js').BillingState } : {}),
      workspaceSlug: typeof body.workspaceSlug === 'string' ? body.workspaceSlug : null,
    };
  }
  async function getDatasetRefreshStatus(id: string, signal?: AbortSignal): Promise<DatasetRefreshStatus> {
    if (!/^[A-Za-z0-9_-]{1,512}$/.test(id)) throw new ApiError('Invalid dataset ID.');
    const response = await fetchRenderRead(`${base}/api/datasets/${encodeURIComponent(id)}/refresh-status`, { signal, headers: { Accept: 'application/json' } });
    let raw: unknown;
    try { raw = await response.json(); }
    catch { throw new ApiError(`Refresh status returned invalid JSON (HTTP ${response.status}).`, response.status); }
    if (!response.ok) throw new ApiError(`Refresh status unavailable (HTTP ${response.status}).`, response.status);
    const body = object(raw, 'Refresh status');
    const validDate = body.lastGood === null || typeof body.lastGood === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(body.lastGood) && Number.isFinite(Date.parse(body.lastGood)) && new Date(body.lastGood).toISOString() === body.lastGood;
    if (body.datasetId !== id || !validDate || !['never', 'running', 'ready', 'error'].includes(String(body.state))) throw new ApiError('Invalid refresh status.');
    const error = body.error === null ? null : object(body.error, 'Refresh error');
    if (error && (typeof error.code !== 'string' || typeof error.message !== 'string')) throw new ApiError('Invalid refresh error.');
    if ((body.state !== 'running' && (body.state === 'error') !== (error !== null)) ||
      (body.state === 'ready' && body.lastGood === null) || (body.state === 'never' && body.lastGood !== null)) throw new ApiError('Inconsistent refresh status.');
    return { lastGood: body.lastGood as string | null, state: body.state as DatasetRefreshStatus['state'], error: error ? { code: error.code as string, message: error.message as string } : null };
  }
  async function queryDataset(id: string, query: QueryRequest, signal?: AbortSignal): Promise<QueryResponse> {
    if (!/^[A-Za-z0-9_-]{1,512}$/.test(id)) throw new ApiError('Invalid dataset ID.');
    return runQuery(`/api/datasets/${encodeURIComponent(id)}/query`, query, signal);
  }
  async function queryO(query: QueryRequest, dashboardId?: string, signal?: AbortSignal): Promise<QueryResponse> {
    return dashboardId ? runQuery(`/api/v1/dashboards/${encodeURIComponent(dashboardId)}/question`, query, signal, { query }) : runQuery('/api/o/query', query, signal, { query });
  }
  async function runQuery(route: string, query: QueryRequest | undefined, signal?: AbortSignal, payload: unknown = query): Promise<QueryResponse> {
    const sessionGeneration = generation;
    const attemptQuery = async () => {
      const response = await fetchRenderRead(`${base}${route}`, {
        method: 'POST', signal, headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: controlBody(payload),
      });
      let raw: unknown;
      try { raw = await response.json(); }
      catch { throw new ApiError(`Query returned invalid JSON (HTTP ${response.status}).`, response.status); }
      return { response, raw };
    };
    let { response, raw } = await attemptQuery();
    // A dashboard's visuals query concurrently while the tenant budget admits
    // them one at a time; a tile whose queue wait expires must recover when
    // the queue drains instead of dying as a permanent error. Only the
    // queue-wait code retries — budget and admission refusals stay final.
    for (let retry = 0; retry < 2 && !response.ok && response.status === 429 && !signal?.aborted; retry++) {
      if (!raw || typeof raw !== 'object' || (raw as Record<string, unknown>).errorCode !== 'QUEUE_WAIT_EXCEEDED') break;
      await queueRetryDelay(retry === 0 ? 500 : 1500, signal);
      // Recheck the originating session before dispatching the retry:
      // authenticatedFetch attaches whichever credential is current, so a
      // workspace or identity change during the backoff must stop the retry
      // here instead of submitting the previous session's query under the
      // new member (#386).
      currentSession(sessionGeneration, signal);
      ({ response, raw } = await attemptQuery());
    }
    if (response.ok) raw = await resolveResult(raw, sessionGeneration, signal);
    currentSession(sessionGeneration, signal);
    const body = object(raw, 'Query response');
    if (!response.ok) capture(typeof body.errorCode === 'string' ? body.errorCode : 'QUERY_FAILED', sessionGeneration, signal);
    if (response.status === 422 && typeof body.errorCode === 'string' && typeof body.message === 'string' && typeof body.path === 'string') {
      throw new QueryError(body.message, body.errorCode, body.path);
    }
    if (!response.ok) throw new ApiError(`${typeof body.errorCode === 'string' ? body.errorCode + ': ' : ''}Query failed (HTTP ${response.status})${typeof body.Message === 'string' ? `: ${body.Message}` : '.'}`, response.status, typeof body.errorCode === 'string' ? body.errorCode : undefined);
    if (!Array.isArray(body.columns) || !Array.isArray(body.rows)) throw new ApiError('Invalid query result: expected columns and rows.');
    const columns: QueryResponse['columns'] = body.columns.map((raw, i) => {
      const column = object(raw, `columns[${i}]`);
      if (typeof column.name !== 'string' || !column.name || (column.type !== 'string' && column.type !== 'number')) throw new ApiError('Invalid query result column.');
      return { name: column.name, type: column.type };
    });
    const expected = query ? [...query.dimensions.map(field => field.granularity ? field.granularity.toLowerCase() : field.fieldId), ...query.measures.map(field => field.fieldId)] : columns.map(column => column.name);
    if (new Set(expected).size !== expected.length || JSON.stringify(columns.map(column => column.name)) !== JSON.stringify(expected)) {
      throw new ApiError('Invalid query result: columns do not match assigned fields.');
    }
    const rows = body.rows.map((raw, i) => {
      const row = object(raw, `rows[${i}]`);
      return Object.fromEntries(columns.map(column => {
        const value = row[column.name];
        if (!Object.hasOwn(row, column.name) || (value !== null && !(column.type === 'number' ? typeof value === 'number' && Number.isFinite(value) : typeof value === 'string'))) {
          throw new ApiError(`Invalid query result cell: ${column.name}.`);
        }
        return [column.name, value as string | number | null];
      }));
    });
    let provenance: QueryResponse['provenance'];
    if (body.provenance !== undefined) {
      const p = object(body.provenance, 'Query provenance');
      if (!['live', 'cache', 'aggregate'].includes(String(p.source)) ||
          p.aggregateName !== undefined && (typeof p.aggregateName !== 'string' || !p.aggregateName) ||
          p.source === 'aggregate' && !p.aggregateName ||
          p.cachedAt !== undefined && (typeof p.cachedAt !== 'string' || !Number.isFinite(Date.parse(p.cachedAt)))) {
        throw new ApiError('Invalid query result provenance.');
      }
      provenance = { source: p.source as NonNullable<QueryResponse['provenance']>['source'],
        ...(typeof p.aggregateName === 'string' ? { aggregateName: p.aggregateName } : {}),
        ...(typeof p.cachedAt === 'string' ? { cachedAt: p.cachedAt } : {}) };
    }
    let contextColumns: Record<string, string> | undefined;
    if (body.contextColumns !== undefined) {
      const entries = Object.entries(object(body.contextColumns, 'Context columns'));
      const mapped: [string, string][] = [];
      for (const [name, alias] of entries) {
        if (typeof alias !== 'string' || !expected.includes(alias)) throw new ApiError('Invalid query context binding.');
        mapped.push([name, alias]);
      }
      contextColumns = Object.fromEntries(mapped);
    }
    const timing: QueryTiming = {};
    for (const field of ['elapsedMs', 'queueMs'] as const) {
      const value = body[field];
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new ApiError(`Invalid query result ${field}.`);
      timing[field] = value;
    }
    return { columns, rows, ...timing, ...(contextColumns ? { contextColumns } : {}), ...(Array.isArray(body.metrics) ? { metrics: body.metrics as QueryResponse['metrics'] } : {}), ...(provenance ? { provenance } : {}), ...(body.execution ? { execution: body.execution as ExecutionProvenance } : {}) };
  }
  async function getDefinition(kind: ResourceKind, id: string, signal?: AbortSignal): Promise<DefinitionResponse> {
    if (!/^[A-Za-z0-9_-]{1,512}$/.test(id)) throw new ApiError('Resource ID must contain 1–512 letters, digits, underscores or hyphens.');
    const route = kind === 'analysis' ? 'analyses' : 'dashboards';
    // Network failures and AbortError retain their original cause/name.
    const response = await authenticatedFetch(`${base}/${route}/${encodeURIComponent(id)}/definition`, { signal, headers: { Accept: 'application/json' } });
    let raw: unknown;
    try { raw = await response.json(); }
    catch { throw new ApiError(response.ok ? 'API returned invalid JSON.' : `API request failed (HTTP ${response.status}).`, response.status); }
    if (!response.ok) {
      const message = raw && typeof raw === 'object' && 'Message' in raw && typeof raw.Message === 'string' ? raw.Message : response.statusText;
      throw new ApiError(`API request failed (HTTP ${response.status})${message ? `: ${message}` : '.'}`, response.status);
    }
    try {
      const body = object(raw, 'Response');
      const idKey = kind === 'analysis' ? 'AnalysisId' : 'DashboardId';
      if (body[idKey] !== id) throw new Error(`Response.${idKey}: does not match requested resource`);
      if (body.Name !== undefined && typeof body.Name !== 'string') throw new Error('Response.Name: expected a string');
      if (body.Errors !== undefined && (!Array.isArray(body.Errors) || body.Errors.length)) throw new Error('Response.Errors: definition contains errors');
      return { id, ...(typeof body.Name === 'string' ? { name: body.Name } : {}), definition: convertDefinition(body.Definition) };
    } catch (error) {
      throw new ApiError(`Invalid definition response: ${error instanceof Error ? error.message : String(error)}`, response.status);
    }
  }
  async function listDashboards(signal?: AbortSignal): Promise<DashboardSummary[]> {
    const items: DashboardSummary[] = [], seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const body = object(await rawResource('/api/v1/dashboards', 'GET', undefined, signal, undefined, cursor ? { Cursor: cursor } : {}), 'Dashboard collection');
      if (!Array.isArray(body.items) || !(body.nextCursor === null || typeof body.nextCursor === 'string')) throw new ApiError('DASHBOARD_RESPONSE_INVALID: Invalid collection.');
      for (const raw of body.items) {
        const item = object(raw, 'Dashboard');
        if (typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(item.id) || typeof item.name !== 'string' || !Number.isSafeInteger(item.version)) throw new ApiError('DASHBOARD_RESPONSE_INVALID: Invalid collection item.');
        items.push(item as unknown as DashboardSummary);
      }
      cursor = body.nextCursor as string | null;
      if (cursor && seen.has(cursor)) throw new ApiError('DASHBOARD_RESPONSE_INVALID: Repeated collection cursor.');
      if (cursor) seen.add(cursor);
    } while (cursor);
    return items;
  }
  async function listHostedAnalyses(signal?: AbortSignal): Promise<HostedAnalysisSummary[]> {
    const items: HostedAnalysisSummary[] = [], seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const body = object(await rawResource('/api/v1/analyses', 'GET', undefined, signal, undefined, cursor ? { Cursor: cursor } : {}), 'Analysis collection');
      if (!Array.isArray(body.items) || !(body.nextCursor === null || typeof body.nextCursor === 'string')) throw new ApiError('ANALYSIS_RESPONSE_INVALID: Invalid collection.');
      for (const raw of body.items) {
        const item = object(raw, 'Analysis');
        if (item.kind !== 'analysis' || typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(item.id) || typeof item.name !== 'string') throw new ApiError('ANALYSIS_RESPONSE_INVALID: Invalid collection item.');
        items.push(item as unknown as HostedAnalysisSummary);
      }
      cursor = body.nextCursor as string | null;
      if (cursor && seen.has(cursor)) throw new ApiError('ANALYSIS_RESPONSE_INVALID: Repeated collection cursor.');
      if (cursor) seen.add(cursor);
    } while (cursor);
    return items;
  }
  async function getHostedAnalysis(id: string, signal?: AbortSignal): Promise<EmbeddedAnalysisRecord> {
    if (!/^[A-Za-z0-9_-]{1,512}$/.test(id)) throw new ApiError('ANALYSIS_RESPONSE_INVALID: Invalid analysis ID.');
    const body = object(await rawResource(`/api/v1/analyses/${encodeURIComponent(id)}/reopen`, 'GET', undefined, signal), 'Analysis reopen');
    if (body.id !== id || typeof body.name !== 'string' || !Number.isSafeInteger(body.version) || Number(body.version) < 1
      || !body.definition || typeof body.definition !== 'object' || Array.isArray(body.definition)
      || !body.datasetBindings || typeof body.datasetBindings !== 'object' || Array.isArray(body.datasetBindings)
      || !body.schemas || typeof body.schemas !== 'object' || Array.isArray(body.schemas)) throw new ApiError('ANALYSIS_RESPONSE_INVALID: Invalid reopen record.');
    for (const binding of Object.values(body.datasetBindings as Record<string, unknown>)) {
      if (!binding || typeof binding !== 'object' || Array.isArray(binding)) throw new ApiError('ANALYSIS_RESPONSE_INVALID: Invalid dataset binding.');
      const value = binding as Record<string, unknown>;
      if (Object.keys(value).sort().join(',') !== 'id,kind' || (value.kind !== 'dataset' && value.kind !== 'prepared-dataset') || typeof value.id !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(value.id)) throw new ApiError('ANALYSIS_RESPONSE_INVALID: Invalid dataset binding.');
    }
    for (const schema of Object.values(body.schemas as Record<string, unknown>)) {
      if (!schema || typeof schema !== 'object' || Array.isArray(schema) || !Array.isArray((schema as Record<string, unknown>).columns)) throw new ApiError('ANALYSIS_RESPONSE_INVALID: Invalid analysis schema.');
      for (const column of (schema as { columns: unknown[] }).columns) {
        if (!column || typeof column !== 'object' || typeof (column as Record<string, unknown>).name !== 'string' || typeof (column as Record<string, unknown>).type !== 'string') throw new ApiError('ANALYSIS_RESPONSE_INVALID: Invalid analysis schema column.');
      }
    }
    return body as unknown as EmbeddedAnalysisRecord;
  }
  async function getPublishedDashboard(id: string, signal?: AbortSignal): Promise<PublishedDashboard> {
    let etag: string | null = null;
    const body = object(await rawResource(`/api/v1/dashboards/${encodeURIComponent(id)}`, 'GET', undefined, signal, undefined, {}, response => { etag = response.headers.get('etag'); }), 'Dashboard');
    if (body.DashboardId !== id || typeof body.Name !== 'string' || !Number.isSafeInteger(body.Version) || Number(body.Version) < 1 || !Array.isArray(body.Errors)) throw new ApiError('DASHBOARD_RESPONSE_INVALID: Invalid dashboard definition.');
    return { id, name: body.Name, ...(Array.isArray(body.Metrics) ? { metrics: body.Metrics as PublishedDashboard['metrics'] } : {}), revision: etag ? Number(String(etag).slice(1, -1)) : undefined, version: Number(body.Version), definition: convertDefinition(body.Definition), errors: body.Errors as PublishedDashboard['errors'] };
  }
  const queryDashboardVisual = (id: string, version: number, visualId: string, controlValues: ControlValues, signal?: AbortSignal) =>
    runQuery(`/api/v1/dashboards/${encodeURIComponent(id)}/versions/${version}/visuals/${encodeURIComponent(visualId)}/query`, undefined, signal, { controlValues });
  async function saveHostedAnalysis(id: string, input: HostedAnalysisInput, revision?: number): Promise<number> {
    const expected = generation;
    const response = await authenticatedFetch(`${base}/api/v1/analyses${revision === undefined ? '' : `/${encodeURIComponent(id)}`}`, {
      method: revision === undefined ? 'POST' : 'PUT', credentials: 'same-origin',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'Idempotency-Key': `editor-save-${id}-${revision ?? 0}`, ...(revision === undefined ? {} : { 'If-Match': `"${revision}"` }) },
      body: controlBody({ ...(revision === undefined ? { analysisId: id } : {}), ...input }),
    });
    const body = object(await response.json(), 'Analysis response'); currentSession(expected);
    if (!response.ok) throw new ApiError(`${body.errorCode ?? 'ANALYSIS_SAVE_FAILED'}: ${body.Message ?? body.message ?? 'Could not save analysis.'}`, response.status, typeof body.errorCode === 'string' ? body.errorCode : undefined);
    const etag = response.headers.get('etag');
    if (body.AnalysisId !== id || !etag || !/^"[1-9]\d*"$/.test(etag) || !Number.isSafeInteger(Number(etag.slice(1, -1)))) throw new ApiError('ANALYSIS_RESPONSE_INVALID: Missing analysis identity or revision.');
    return Number(etag.slice(1, -1));
  }
  async function publishAnalysis(id: string, dashboardId: string | undefined, key: string, revision: number): Promise<Publication> {
    if (!Number.isSafeInteger(revision) || revision < 1) throw new ApiError('ANALYSIS_REVISION_REQUIRED: Save the analysis before publishing.');
    const body = object(await rawResource(`/api/v1/analyses/${encodeURIComponent(id)}/publish`, 'POST', dashboardId ? { dashboardId } : {}, undefined, key, { 'If-Match': `"${revision}"` }), 'Publish response');
    if (typeof body.DashboardId !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(body.DashboardId) || !Number.isSafeInteger(body.Version) || Number(body.Version) < 1 || !Array.isArray(body.Errors)) throw new ApiError('DASHBOARD_RESPONSE_INVALID: Missing publication receipt.');
    return body as unknown as Publication;
  }
  const mcpInteraction = (params: Record<string, string>, signal?: AbortSignal) => resource<McpInteraction>('/api/mcp/oauth/interaction', 'POST', params, signal);
  const mcpAuthorize = (id: string, action: 'approve' | 'deny', scope: string) => resource<{ redirect: string }>('/api/mcp/oauth/authorize', 'POST', { id, action, scope });
  // The connections list is paged on the API (#378): the cursor travels in the
  // Cursor header and the page's nextCursor comes back in the body, so a grant
  // past the first page stays reachable for revocation (#432).
  const mcpConnections = async (cursor?: string, signal?: AbortSignal): Promise<{ connections: McpConnection[]; nextCursor: string | null }> => {
    const page = await rawResource('/api/mcp/connections', 'GET', undefined, signal, undefined, cursor ? { Cursor: cursor } : {}) as { connections: McpConnection[]; nextCursor?: unknown };
    return { connections: page.connections, nextCursor: typeof page.nextCursor === 'string' ? page.nextCursor : null };
  };
  const revokeMcpConnection = (id: string) => resource<{ revoked: boolean }>('/api/mcp/connections', 'POST', { id });
  return {
    subscribeErrors,
    previewErrorReport: async (signal?: AbortSignal): Promise<ReportStamp> => {
      const stamp = object(await rawResource('/api/error-reports', 'GET', undefined, signal), 'Report preview');
      if (typeof stamp.appVersion !== 'string' || typeof stamp.reportId !== 'string' || !/^[a-f0-9]{56}$/.test(stamp.reportId)
        || typeof stamp.timestamp !== 'string' || !Number.isFinite(Date.parse(stamp.timestamp))) throw new ApiError('Invalid report preview.');
      return { appVersion: stamp.appVersion, timestamp: stamp.timestamp, reportId: stamp.reportId };
    },
    sendErrorReport: async (report: ReportDetails | PublicReport, automatic: boolean): Promise<ReportResult> => {
      const result = object(await rawResource('/api/error-reports', 'POST', { ...report, automatic }), 'Error report');
      const { status, issueNumber } = result;
      if (status === 'stored' || status === 'disabled') return { status };
      if ((status === 'filed' || status === 'commented') && typeof issueNumber === 'number' && Number.isSafeInteger(issueNumber) && issueNumber > 0)
        return { status, issueNumber };
      throw new ApiError('Invalid error report response.');
    },
    saveErrorReporting: async (automatic: boolean) => {
      const result = object(await rawResource('/api/admin/error-reports', 'POST', { automatic }), 'Error reporting');
      if (result.automatic !== automatic) throw new ApiError('Could not save error reporting settings.');
      return automatic;
    },
    listMyIdeas: (signal?: AbortSignal) => rawResource('/api/ideas', 'GET', undefined, signal) as Promise<{ ideas: Idea[] }>,
    submitIdea: (input: { title: string; description: string; surface: string }) => rawResource('/api/ideas', 'POST', input) as Promise<Idea>,
    shareDashboard: async (id: string, userId: string) => {
      const current = await getPublishedDashboard(id);
      if (!Number.isSafeInteger(current.revision) || Number(current.revision) < 1) throw new ApiError('DASHBOARD_RESPONSE_INVALID: Missing access revision.');
      return rawResource(`/api/v1/dashboards/${encodeURIComponent(id)}/shares/user/${encodeURIComponent(userId)}`, 'PUT', { role: 'viewer' }, undefined, undefined, { 'If-Match': `"${current.revision}"` });
    },
    getMetric: (id: string, signal?: AbortSignal) => rawResource(`/api/v1/metrics/${encodeURIComponent(id)}`, 'GET', undefined, signal) as Promise<MetricSummary>,
    listMetricSubscriptions: async (id: string, signal?: AbortSignal) => (await rawResource(`/api/v1/metrics/${encodeURIComponent(id)}/subscriptions`, 'GET', undefined, signal) as { items: MetricSubscription[] }).items,
    subscribeMetric: (id: string, input: MetricSubscriptionInput) => rawResource(`/api/v1/metrics/${encodeURIComponent(id)}/subscriptions`, 'POST', input) as Promise<MetricSubscription>,
    unsubscribeMetric: (id: string) => rawResource(`/api/v1/metric-subscriptions/${encodeURIComponent(id)}`, 'DELETE'),
    previewMetricDigest: (id: string) => rawResource(`/api/v1/metric-subscriptions/${encodeURIComponent(id)}/preview`, 'GET') as Promise<MetricDigestPreview>,
    listDashboards, getPublishedDashboard, queryDashboardVisual,
    listHostedAnalyses, getHostedAnalysis,
    saveHostedAnalysis, publishAnalysis,
    onDemand, connect, subscribeAvailability,
    checkout, requestPaidPlan, withdrawPaidRequest, exportWorkspace, closeWorkspace, enroll, acceptEnrollment, login, completeReset, selectWorkspace, restoreSession, linkIdentity, listOwnMerges, logout, clearSession, getTransportCapabilities, uploadDirectFile, getOperation, getUploadReservation, cancelOperation, cancelUploadReservation,
    listJobs, jobRecipients, jobHistory, jobDeliveries, runJob, retryJobDelivery,
    mcpInteraction, mcpAuthorize, mcpConnections, revokeMcpConnection,
    listPrepTemplates, proposePrepTemplate, publishPrepTemplate, createFromPrepTemplate, promoteCalculation, metricDatasets, listMetrics, saveMetric, publishMetric, metricHistory, getLocalData, publishStoredTable, downloadStoredTable, getDatasetExecution, setDatasetExecution, refreshBlaze, getPreparedRows, listPrepSources, listPrepDatasets, savePrep, deletePrep, previewPrep, joinDiagnostics, uploadFile, validateConnector, connectSnowflake, ...connections, getAdminHelp, listUsers, saveUser, deleteUser, listInvitations, inviteUser, revokeInvitation, acceptInvitation, getAIStatus, migrationGuidance, generateO, planO, reviseO, generateCalculation, getRendererSettings, saveRendererSettings, getQueryTimeoutSettings, saveQueryTimeoutSettings, getAnalyticsConfig, saveAnalyticsConfig, getAIConfig, saveAIConfig, saveAIKey, testAIConnection, getSession, queryO, getDatasetRefreshStatus,
    listNotebooks, getNotebook, createNotebook, updateNotebook, deleteNotebook, runNotebook, notebookDatasets, notebookRuns, snapshotNotebookCell,
    listInputTables, getInputTable, createInputTable, updateInputTable, deleteInputTable, setInputTableEditors, addInputTableRow, updateInputTableRow, deleteInputTableRow, getInputTableAudit,
    listPrepSourceSummaries, dismissSource, queryDataset,
    getAnalysisDefinition: (id: string, signal?: AbortSignal) => getDefinition('analysis', id, signal),
    getDashboardDefinition: (id: string, signal?: AbortSignal) => getDefinition('dashboard', id, signal),
  };
}
