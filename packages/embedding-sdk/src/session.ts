import { isBookmarkMessage, isBookmarkCommand, isBookmarkResult, type BookmarkCommand, type BookmarkResult, type EmbedBookmark } from './events.js';
import { isCustomActions, isDataMessage, isHeightMessage, isHostAction, type EmbedCustomAction, type EmbedHostAction, type EmbedDataEvent } from './events.js';
import { isSurfaceDeclaration, type SurfaceDeclaration } from './surface.js';
import { EmbeddingError } from './index.js';

export type FullAppLandingRoute = '/dashboards' | `/dashboards/${string}` | '/data' | '/analyses/author' | `/analyses/author/${string}` | '/data/preparation' | '/ask-o';
export type ExperienceConfiguration = { Dashboard: { InitialDashboardId: string } }
  | { DashboardVisual: { InitialDashboardVisualId: { DashboardId: string; SheetId: string; VisualId: string } } }
  | { QSearchBar: { InitialTopicId: string } } | { QuickSightConsole: { InitialPath?: string } }
  | { FullApp: { InitialPath: FullAppLandingRoute } };
export interface GenerateEmbedUrlForRegisteredUser {
  AppearancePreset?: string;
  Surface?: SurfaceDeclaration; UserArn?: string; ExperienceConfiguration: ExperienceConfiguration; SessionLifetimeInMinutes?: number; AllowedDomains?: string[];
  SessionTags?: { Key: string; Value: string }[];
}
export interface GenerateEmbedUrlForAnonymousUser {
  AppearancePreset?: string;
  Surface?: SurfaceDeclaration; Namespace: string; AuthorizedResourceArns: string[]; ExperienceConfiguration: Exclude<ExperienceConfiguration, { FullApp: unknown }>;
  SessionLifetimeInMinutes?: number; SessionTags?: { Key: string; Value: string }[]; AllowedDomains?: string[];
}
export interface SessionEmbedUrl {
  Surface?: SurfaceDeclaration; AppearancePreset?: string;
  sessionId: string; EmbedUrl: string; bootstrapExpiresAt: string; SessionLifetimeInMinutes: number; configRevision: number;
}
export interface SessionCallbacks {
  onHeight?: (height: number) => void;
  onDataEvent?: (event: EmbedDataEvent) => void;
  onReady?: () => void; onSessionExpired?: () => void; onAuthorizationRevoked?: () => void;
  onConnectionRequired?: () => void;
  onSaved?: () => void; onError?: (error: EmbeddingError) => void;
}
export interface SessionMountOptions extends SessionCallbacks {
  /** Fit the iframe to the reported content height in CSS pixels. Defaults to false. */
  autoResize?: boolean;
  customActions?: EmbedCustomAction[];
  surface?: SurfaceDeclaration;
  /** Case-sensitive name of a saved tenant appearance preset. */
  appearancePreset?: string;
}
export interface SessionEmbeddingOptions {
  /** Trusted application configuration, never inferred from a returned URL. */
  allowedEmbedOrigins: readonly string[];
  /** Calls your product backend. Broad API credentials do not belong in this SDK. */
  getEmbedUrl: (signal: AbortSignal, surface?: SurfaceDeclaration, appearancePreset?: string) => Promise<SessionEmbedUrl>;
  title?: string;
}
function exactOrigin(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new EmbeddingError('INVALID_ORIGIN', 'Expected an exact HTTPS origin'); }
  if (url.origin !== raw || url.username || url.password || (!/^[a-z0-9.-]+$/i.test(url.hostname) && !/^\[[a-f0-9:]+\]$/i.test(url.hostname)) || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw new EmbeddingError('INVALID_ORIGIN', 'Expected an exact HTTPS origin');
  return raw;
}
/** v2 transport is intentionally separate from the Phase 3c client. */
export function createSessionEmbeddingClient(options: SessionEmbeddingOptions) {
  if (!options.allowedEmbedOrigins.length || options.allowedEmbedOrigins.length > 64) throw new EmbeddingError('INVALID_ORIGIN', 'Configure trusted embed origins');
  const origins = options.allowedEmbedOrigins.map(exactOrigin);
  return {
    async mount(container: HTMLElement, callbacks: SessionMountOptions = {}) {
      if (callbacks.surface !== undefined && !isSurfaceDeclaration(callbacks.surface)) throw new EmbeddingError('EMBED_SURFACE_INVALID', 'Invalid embed surface');
      const { appearancePreset } = callbacks;
      if (appearancePreset !== undefined && (typeof appearancePreset !== 'string' || !appearancePreset.trim() || appearancePreset.length > 40)) {
        throw new EmbeddingError('EMBED_APPEARANCE_PRESET_INVALID', 'Invalid appearance preset name');
      }
      if (callbacks.customActions !== undefined && !isCustomActions(callbacks.customActions)) throw new EmbeddingError('EMBED_CUSTOM_ACTION_INVALID', 'Invalid custom actions');
      const customActions = structuredClone(callbacks.customActions ?? []);
      const surface = structuredClone(callbacks.surface);
      const view = container.ownerDocument.defaultView;
      if (!view) throw new EmbeddingError('PARENT_ORIGIN_MISMATCH', 'A browser window is required');
      const parentOrigin = exactOrigin(view.location.origin);
      if (origins.includes(parentOrigin)) throw new EmbeddingError('PARENT_ORIGIN_MISMATCH', 'The embed requires a separate origin');
      const iframe = container.ownerDocument.createElement('iframe');
      iframe.title = options.title ?? 'OpenSight embedded content'; iframe.referrerPolicy = 'no-referrer';
      iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin');
      iframe.style.width = '100%'; iframe.style.height = '100%'; iframe.style.border = '0';
      let destroyed = false, generation = 0, active: { id: string; origin: string; channelId: string } | undefined;
      let controller: AbortController | undefined, timer: ReturnType<typeof setTimeout> | undefined, handshakeTimer: ReturnType<typeof setInterval> | undefined;
      const clear = () => { if (timer !== undefined) clearTimeout(timer); if (handshakeTimer !== undefined) clearInterval(handshakeTimer); timer = undefined; handshakeTimer = undefined; };
      let sequence = 0;
      let pending: { id: number; action: BookmarkCommand['action']; timer: ReturnType<typeof setTimeout>;
        resolve: (result: BookmarkResult) => void; reject: (error: EmbeddingError) => void } | undefined;
      const cancelBookmark = (code: string) => {
        if (!pending) return;
        clearTimeout(pending.timer);
        pending.reject(new EmbeddingError(code, 'The bookmark request could not be completed'));
        pending = undefined;
      };
      const failed = () => { clear(); cancelBookmark('FRAME_LOAD_FAILED'); callbacks.onError?.(new EmbeddingError('FRAME_LOAD_FAILED', 'Unable to load the hosted embed')); };
      const initialize = () => {
        if (!active || destroyed) return;
        iframe.contentWindow?.postMessage({ version: 2, type: 'opensight:initialize', ...(customActions.length ? { customActions } : {}), sessionId: active.id, channelId: active.channelId }, active.origin);
      };
      const loaded = () => {
        if (handshakeTimer !== undefined) clearInterval(handshakeTimer);
        initialize();
        // React effects may attach after iframe load. Retry the same nonce until
        // the frame acknowledges; its one-shot receiver cannot redeem twice.
        handshakeTimer = setInterval(initialize, 250);
      };
      let ready = false, terminal = false;
      const message = (event: MessageEvent<unknown>) => {
        if (destroyed || !active || !iframe.contentWindow || event.source !== iframe.contentWindow || event.origin !== active.origin || !event.data || typeof event.data !== 'object') return;
        if (isBookmarkMessage(event.data, active.id, active.channelId, 'opensight:bookmarkResult')) {
          const { requestId, payload } = event.data;
          if (!ready || terminal || !pending || requestId !== pending.id || !isBookmarkResult(payload)) return;
          if (payload.action === 'error') cancelBookmark(payload.code);
          else if (payload.action === pending.action) {
            clearTimeout(pending.timer); pending.resolve(payload); pending = undefined;
          }
          return;
        }
        if (isDataMessage(event.data, active.id, active.channelId, customActions)) {
          if (ready && !terminal) callbacks.onDataEvent?.(event.data.payload);
          return;
        }
        if (isHeightMessage(event.data, active.id, active.channelId)) {
          if (!ready || terminal) return;
          const { height } = event.data.payload;
          if (callbacks.autoResize === true) iframe.style.height = `${height}px`;
          callbacks.onHeight?.(height);
          return;
        }
        const data = event.data as Record<string, unknown>;
        if (Object.keys(data).some(k => !['version', 'type', 'event', 'sessionId', 'channelId', 'errorCode'].includes(k)) || data.version !== 2 || data.type !== 'opensight:session'
          || data.sessionId !== active.id || data.channelId !== active.channelId) return;
        if (data.event === 'ready' && !terminal) ready = true;
        if (data.event === 'connectionRequired') ready = false;
        if (['saved', 'error', 'sessionExpired', 'authorizationRevoked'].includes(String(data.event))) terminal = true;
        if (!ready || terminal) cancelBookmark(data.event === 'sessionExpired' ? 'EMBED_SESSION_EXPIRED'
          : data.event === 'authorizationRevoked' ? 'EMBED_SESSION_REVOKED' : 'EMBED_UNAVAILABLE');
        if (data.event === 'ready' && !terminal) { clear(); callbacks.onReady?.(); }
        else if (data.event === 'connectionRequired') { clear(); callbacks.onConnectionRequired?.(); }
        else if (data.event === 'sessionExpired') { clear(); callbacks.onSessionExpired?.(); }
        else if (data.event === 'authorizationRevoked') { clear(); callbacks.onAuthorizationRevoked?.(); }
        else if (data.event === 'saved') { clear(); callbacks.onSaved?.(); }
        else if (data.event === 'error') { clear(); callbacks.onError?.(new EmbeddingError('EMBED_UNAVAILABLE', 'The embedded content is unavailable')); }
      };
      const destroy = () => {
        if (destroyed) return;
        cancelBookmark('EMBED_DESTROYED');
        destroyed = true; active = undefined; generation++; controller?.abort(); clear();
        view.removeEventListener('message', message); iframe.removeEventListener('load', loaded); iframe.removeEventListener('error', failed); iframe.remove();
      };
      const refresh = async () => {
        if (destroyed) throw new EmbeddingError('EMBED_DESTROYED', 'The embed has been destroyed');
        cancelBookmark('EMBED_UNAVAILABLE');
        ready = false; terminal = false;
        const current = ++generation; controller?.abort(); controller = new AbortController(); active = undefined; clear();
        const result = await options.getEmbedUrl(controller.signal, structuredClone(surface), appearancePreset);
        if (destroyed || generation !== current) return;
        if (appearancePreset !== undefined && result.AppearancePreset !== appearancePreset) {
          throw new EmbeddingError('EMBED_APPEARANCE_PRESET_MISMATCH', 'The issued session did not acknowledge the requested appearance preset');
        }
        if (surface) {
          // An older host callback might ignore its second argument. Refuse to
          // display that session unless issuance acknowledged the requested states.
          const bound = result.Surface;
          if (!isSurfaceDeclaration(bound) || !Object.entries(surface).every(([group, entries]) =>
            Object.entries(entries).every(([key, state]) => {
              const received: Record<string, unknown> | undefined = bound[group as keyof SurfaceDeclaration];
              return received?.[key] === state;
            }))) throw new EmbeddingError('EMBED_SURFACE_MISMATCH', 'The issued session did not acknowledge the requested surface');
        }
        let url: URL;
        try { url = new URL(result.EmbedUrl); } catch { throw new EmbeddingError('INVALID_RESPONSE', 'Invalid session embed URL'); }
        if (!origins.includes(url.origin) || url.username || url.password || url.search || !/^[A-Za-z0-9_-]{32}$/.test(result.sessionId)
          || url.pathname !== `/embed/sessions/${result.sessionId}` || !/^#bootstrap=[A-Za-z0-9_-]{1,512}\.[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/.test(url.hash)
          || url.hash.split('.')[1] !== result.sessionId || !Number.isFinite(Date.parse(result.bootstrapExpiresAt)) || Date.parse(result.bootstrapExpiresAt) <= Date.now()) throw new EmbeddingError('INVALID_RESPONSE', 'Invalid session embed URL');
        const bytes = new Uint8Array(24); view.crypto.getRandomValues(bytes);
        active = { id: result.sessionId, origin: url.origin, channelId: [...bytes].map(b => b.toString(16).padStart(2, '0')).join('') };
        iframe.src = url.href;
        timer = setTimeout(() => { clear(); callbacks.onError?.(new EmbeddingError('FRAME_NOT_READY', 'The embedded session did not become ready')); }, 30000);
      };
      view.addEventListener('message', message); iframe.addEventListener('load', loaded); iframe.addEventListener('error', failed);
      try { await refresh(); container.appendChild(iframe); } catch (error) { destroy(); throw error; }
      const sendAction = (payload: EmbedHostAction) => {
        if (!isHostAction(payload)) throw new EmbeddingError('EMBED_ACTION_INVALID', 'Invalid host action');
        if (!active || !ready || terminal || destroyed) return;
        iframe.contentWindow?.postMessage({ version: 2, type: 'opensight:action', sessionId: active.id, channelId: active.channelId, payload }, active.origin);
      };
      const bookmark = async (payload: BookmarkCommand): Promise<BookmarkResult> => {
        if (destroyed) throw new EmbeddingError('EMBED_DESTROYED', 'The embed has been destroyed');
        if (!active || !ready || terminal || !iframe.contentWindow) throw new EmbeddingError('EMBED_UNAVAILABLE', 'The session is not ready');
        if (!isBookmarkCommand(payload)) throw new EmbeddingError('EMBED_BOOKMARK_INVALID', 'Invalid bookmark name or ID');
        if (pending) throw new EmbeddingError('EMBED_BUSY', 'A bookmark request is in progress');
        const { id, channelId, origin } = active, target = iframe.contentWindow, requestId = ++sequence;
        return new Promise<BookmarkResult>((resolve, reject) => {
          pending = { id: requestId, action: payload.action, resolve, reject, timer: setTimeout(() => cancelBookmark('EMBED_BOOKMARK_TIMEOUT'), 30000) };
          try { target.postMessage({ version: 2, type: 'opensight:bookmark', sessionId: id, channelId, requestId, payload }, origin); }
          catch { cancelBookmark('EMBED_UNAVAILABLE'); }
        });
      };
      return { iframe, refresh, destroy, sendAction,
        async listBookmarks(): Promise<EmbedBookmark[]> {
          const result = await bookmark({ action: 'list' });
          if (result.action !== 'list') throw new EmbeddingError('INVALID_RESPONSE', 'Expected bookmarks');
          return result.bookmarks;
        },
        async saveBookmark(name: string): Promise<EmbedBookmark> {
          const result = await bookmark({ action: 'save', name });
          if (result.action !== 'save') throw new EmbeddingError('INVALID_RESPONSE', 'Expected a saved bookmark');
          return result.bookmark;
        },
        async applyBookmark(id: string): Promise<void> { await bookmark({ action: 'apply', id }); },
        async deleteBookmark(id: string): Promise<void> { await bookmark({ action: 'delete', id }); },
      };
    },
  };
}
