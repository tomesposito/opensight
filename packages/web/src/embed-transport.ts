import { BookmarkError, checkBookmarkError } from './embed-bookmarks.js';
import { createEmbedChannel } from './embed-channel.js';
import { assembleResult } from './object-transfers.js';
import { startOnDemandEmbed } from './embed-on-demand.js';
import type { EmbedSurface } from '@opensight/embedding-sdk/surface';
import type { EmbedBrand } from './EmbedFrame.js';
export interface BrandedEmbedShell extends EmbedShell { appearance: EmbedBrand; assets: Record<string, string> }
export interface EmbedShell { surface: EmbedSurface; sessionId: string; allowedDomains?: string[]; allowedDomainFilter?: string; resultMaxBytes?: number; idleReconnect?: boolean; fullApp?: { landingRoute: string } }
export type SessionState = 'loading' | 'ready' | 'error' | 'expired' | 'revoked' | 'saved' | 'idle' | 'connecting' | 'unavailable';
export type EmbedRequestAction = 'content' | 'question' | 'analysis' | 'save' | 'bookmarks' | `bookmarks/${string}`;
export interface EmbedTransport {
  app?(path: string, init?: RequestInit): Promise<Response>;
  request<T>(action: EmbedRequestAction, body?: unknown, method?: 'DELETE'): Promise<T>;
  events: Pick<ReturnType<typeof createEmbedChannel>, 'emit' | 'height' | 'onAction' | 'onBookmark' | 'live' | 'customActions'>;
  ready(): void; saved(): void; destroy(): void;
  connect?(): Promise<void>;
}
/** No storage, cookies, URL credentials, or credential-bearing parent messages. */
export function startEmbedTransport(shell: EmbedShell, bootstrapValue: string, changed: (state: SessionState) => void,
  connected: (transport: EmbedTransport) => Promise<void>, view: Window = window, fetcher: typeof fetch = fetch): EmbedTransport {
  if (shell.idleReconnect) return startOnDemandEmbed(shell, bootstrapValue, changed, connected, view, fetcher);
  let bootstrap = bootstrapValue, credential = '', expiresAt = 0, deadline = 0;
  let destroyed = false, terminal = false, displayed = false;
  let pendingStatus: Promise<void> | undefined;
  const controllers = new Set<AbortController>();
  let poll: number | undefined, watchdog: number | undefined, expiry: number | undefined;
  const channel = createEmbedChannel(shell, view, () => displayed && !terminal && !destroyed && view.document.visibilityState === 'visible' && !!credential && Date.now() < deadline && Date.now() < expiresAt);
  const stopTimers = () => { if (poll !== undefined) view.clearInterval(poll); if (watchdog !== undefined) view.clearTimeout(watchdog); if (expiry !== undefined) view.clearTimeout(expiry); };
  const stop = (state: SessionState) => {
    if (terminal || destroyed) return;
    terminal = true; bootstrap = ''; credential = ''; stopTimers(); controllers.forEach(c => c.abort()); controllers.clear();
    changed(state); channel.status(state === 'expired' ? 'sessionExpired' : state === 'revoked' ? 'authorizationRevoked' : state === 'saved' ? 'saved' : 'error');
  };
  const failure = (code: unknown) => stop(code === 'EMBED_SESSION_EXPIRED' || code === 'EMBED_BOOTSTRAP_EXPIRED' ? 'expired'
    : ['EMBED_SESSION_REVOKED', 'EMBED_KEY_REVOKED', 'AUTHORIZATION_REVISED', 'TENANT_UNAVAILABLE', 'EMBED_SUBJECT_UNRESOLVED'].includes(String(code)) ? 'revoked' : 'error');
  const call = async <T>(action: string, body?: unknown, method?: 'DELETE'): Promise<T> => {
    if (destroyed || terminal) throw new Error('EMBED_UNAVAILABLE');
    const controller = new AbortController(); controllers.add(controller);
    const timeout = view.setTimeout(() => controller.abort(), 8000);
    try {
      const route = action.startsWith('/api/operations/') ? `/api${action}` : `/api/embed/sessions/${shell.sessionId}/${action}`;
      const response = await fetcher(route, { method: method ?? (body === undefined ? 'GET' : 'POST'), credentials: 'omit', cache: 'no-store', redirect: 'error', signal: controller.signal,
        headers: { ...(credential ? { Authorization: `Embed ${credential}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const result = await response.json() as T & { errorCode?: string };
      if (!response.ok) { checkBookmarkError(action, result.errorCode); failure(result.errorCode); throw new Error('EMBED_UNAVAILABLE'); }
      if (destroyed || terminal) throw new Error('EMBED_UNAVAILABLE');
      if (response.status === 202) {
        if (!Number.isSafeInteger(shell.resultMaxBytes) || shell.resultMaxBytes! < 1 || shell.resultMaxBytes! > 2147483647) throw new Error('RESULT_TRANSPORT_REQUIRED');
        return await assembleResult(result, shell.resultMaxBytes!, path => call(path), () => {
          if (destroyed || terminal || Date.now() >= expiresAt || Date.now() >= deadline || view.document.visibilityState === 'hidden') throw new Error('EMBED_UNAVAILABLE');
        }) as T;
      }
      return result;
    } catch (error) {
      if (error instanceof BookmarkError) throw error;
      stop('error'); throw new Error('EMBED_UNAVAILABLE');
    }
    finally { view.clearTimeout(timeout); controllers.delete(controller); }
  };
  const status = (): Promise<void> => {
    if (pendingStatus) return pendingStatus;
    if (terminal || destroyed || !credential) return Promise.resolve();
    pendingStatus = (async () => {
    try {
      const result = await call<{ expiresAt: number }>('status');
      if (result.expiresAt !== expiresAt || Date.now() >= expiresAt) { stop('expired'); return; }
      deadline = Math.min(Date.now() + 45000, expiresAt);
      if (watchdog !== undefined) view.clearTimeout(watchdog);
      watchdog = view.setTimeout(() => stop(Date.now() >= expiresAt ? 'expired' : 'revoked'), Math.max(0, deadline - Date.now()));
    } finally { pendingStatus = undefined; }
    })();
    return pendingStatus;
  };
  const visibility = () => {
    if (terminal || destroyed || !credential) return;
    // A hidden/frozen document never keeps an authorized view visible on resume.
    displayed = false; changed('loading');
    if (view.document.visibilityState === 'visible') void status().then(() => {
      if (!terminal && !destroyed && Date.now() < deadline && view.document.visibilityState === 'visible') { displayed = true; changed('ready'); }
    }).catch(() => {});
  };
  const message = (event: MessageEvent<unknown>) => {
    if (terminal || destroyed) return;
    const bound = channel.initialize(event);
    if (!bound) { channel.receive(event); return; }
    const { parentOrigin, channelId } = bound;
    void (async () => {
      const result = await call<{ credential: string; expiresAt: number }>('redeem', { bootstrap, parentOrigin, channelId }); bootstrap = '';
      if (typeof result.credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(result.credential) || !Number.isSafeInteger(result.expiresAt) || result.expiresAt <= Date.now()) { stop('error'); return; }
      credential = result.credential; expiresAt = result.expiresAt;
      expiry = view.setTimeout(() => stop('expired'), Math.max(0, expiresAt - Date.now()));
      await status(); if (terminal || destroyed) return;
      poll = view.setInterval(() => { void status().catch(() => {}); }, 20000);
      await connected(transport);
    })().catch(() => stop('error'));
  };
  const transport: EmbedTransport = {
    events: channel,
    ...(shell.fullApp ? { async app(path: string, init: RequestInit = {}): Promise<Response> {
      if (!/^\/(?:api\/[A-Za-z0-9_/-]+|analysis\/[A-Za-z0-9_-]+|route|session)$/.test(path) || path.includes('//')) throw new Error('EMBED_SCOPE_DENIED');
      if (destroyed || terminal || !credential || Date.now() >= expiresAt || Date.now() >= deadline) { stop('revoked'); throw new Error('EMBED_UNAVAILABLE'); }
      const controller = new AbortController(); controllers.add(controller);
      const timeout = view.setTimeout(() => controller.abort(), 30000);
      try {
        const headers = new Headers(init.headers); headers.set('Authorization', `Embed ${credential}`);
        const response = await fetcher(`/api/embed/sessions/${shell.sessionId}/app${path}`, { ...init, headers, credentials: 'omit', cache: 'no-store', redirect: 'error', signal: init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal });
        if (destroyed || terminal) throw new Error('EMBED_UNAVAILABLE');
        if (!response.ok) {
          const body = await response.clone().json().catch(() => ({})) as { errorCode?: string };
          if (['EMBED_SESSION_EXPIRED', 'EMBED_SESSION_REVOKED', 'EMBED_KEY_REVOKED', 'INVALID_EMBED_TOKEN', 'AUTHORIZATION_REVISED', 'TENANT_UNAVAILABLE', 'EMBED_SUBJECT_UNRESOLVED'].includes(body.errorCode ?? '')) failure(body.errorCode);
        }
        if (response.status === 202) {
          if (!shell.resultMaxBytes) throw new Error('RESULT_TRANSPORT_REQUIRED');
          const body = await assembleResult(await response.json(), shell.resultMaxBytes, path => call(path), () => {
            if (destroyed || terminal || Date.now() >= expiresAt || Date.now() >= deadline) throw new Error('EMBED_UNAVAILABLE');
          });
          return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return response;
      } finally { view.clearTimeout(timeout); controllers.delete(controller); }
    } } : {}),
    async request<T>(action: EmbedRequestAction, body?: unknown, method?: 'DELETE'): Promise<T> {
      if (!credential || Date.now() >= expiresAt || Date.now() >= deadline) { stop('revoked'); throw new Error('EMBED_UNAVAILABLE'); }
      return call<T>(action, body, method);
    },
    ready() { if (!terminal && !destroyed) { displayed = true; changed('ready'); channel.status('ready'); } },
    saved() { stop('saved'); },
    destroy() { destroyed = true; bootstrap = ''; credential = ''; stopTimers(); controllers.forEach(c => c.abort()); controllers.clear(); view.removeEventListener('message', message); view.document.removeEventListener('visibilitychange', visibility); },
  };
  view.addEventListener('message', message); view.document.addEventListener('visibilitychange', visibility);
  watchdog = view.setTimeout(() => stop('error'), 30000);
  return transport;
}
