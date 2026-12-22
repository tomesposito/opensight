import { BookmarkError, checkBookmarkError } from './embed-bookmarks.js';
import { createEmbedChannel } from './embed-channel.js';
import type { EmbedRequestAction, EmbedShell, EmbedTransport, SessionState } from './embed-transport.js';
import { createWorkspaceStartup } from './workspace-startup.js';
import { assembleResult, TransferError } from './object-transfers.js';

/** A display lease is local and finite; no timer makes a network request. */
export function startOnDemandEmbed(shell: EmbedShell, initialBootstrap: string, changed: (state: SessionState) => void,
  connected: (transport: EmbedTransport) => Promise<void>, view: Window, fetcher: typeof fetch): EmbedTransport {
  let bootstrap = initialBootstrap, credential = '', parentOrigin = '', channelId = '';
  let initialized = false, destroyed = false, terminal = false, redeeming = false, redeemed = false;
  let expiresAt = 0, lease = 0, leaseStart = 0, generation = 0, state: SessionState = 'loading';
  let leaseTimer: number | undefined, expiryTimer: number | undefined, frame: number | undefined;
  let flight: Promise<void> | undefined, connectController: AbortController | undefined;
  const controllers = new Set<AbortController>(), startup = createWorkspaceStartup(fetcher, view);
  const channel = createEmbedChannel(shell, view, () => state === 'ready' && valid());
  const stopLease = () => { view.clearTimeout(leaseTimer); if (frame !== undefined) view.cancelAnimationFrame(frame); frame = undefined; lease = 0; };
  const cancel = () => { generation++; stopLease(); connectController?.abort(); startup.cancel(); controllers.forEach(c => c.abort()); controllers.clear(); };
  const finish = (next: 'expired' | 'revoked' | 'saved' | 'error') => {
    if (terminal || destroyed) return;
    terminal = true; cancel(); view.clearTimeout(expiryTimer); view.clearTimeout(handshakeTimer); bootstrap = ''; credential = '';
    state = next; changed(next); channel.status(next === 'expired' ? 'sessionExpired' : next === 'revoked' ? 'authorizationRevoked' : next === 'saved' ? 'saved' : 'error');
  };
  const hide = (next: 'idle' | 'unavailable' = 'idle') => {
    if (terminal || destroyed) return;
    if (redeeming) { finish('error'); return; } // A consumed bootstrap cannot be retried safely.
    if (credential && Date.now() >= expiresAt) { finish('expired'); return; }
    cancel(); state = next; changed(next); channel.status('connectionRequired');
  };
  const valid = () => {
    if (destroyed || terminal || !credential) return false;
    if (Date.now() >= expiresAt) { finish('expired'); return false; }
    if (view.document.visibilityState === 'hidden' || Date.now() < leaseStart || Date.now() >= lease) { hide(); return false; }
    return true;
  };
  const guard = () => { frame = undefined; if (state === 'ready' && valid()) frame = view.requestAnimationFrame(guard); };
  const renew = (started: number) => {
    leaseStart = started; lease = Math.min(started + 45000, expiresAt);
    view.clearTimeout(leaseTimer);
    if (!valid()) throw new Error('EMBED_UNAVAILABLE');
    leaseTimer = view.setTimeout(() => { if (valid()) renew(leaseStart); }, Math.max(0, lease - Date.now()));
  };
  const failure = (code: unknown, status: number) => {
    if (code === 'EMBED_SESSION_EXPIRED' || code === 'EMBED_BOOTSTRAP_EXPIRED') finish('expired');
    else if (['EMBED_SESSION_REVOKED', 'EMBED_KEY_REVOKED', 'AUTHORIZATION_REVISED', 'TENANT_UNAVAILABLE', 'EMBED_SUBJECT_UNRESOLVED'].includes(String(code))) finish('revoked');
    else if (redeeming || status === 401 || status === 403) finish('error');
    else hide('unavailable');
  };
  const call = async <T>(action: string, body?: unknown, options?: { signal?: AbortSignal; preserve?: boolean }, method?: 'DELETE'): Promise<T> => {
    if (destroyed || terminal) throw new Error('EMBED_UNAVAILABLE');
    const current = generation, started = Date.now(), controller = new AbortController(); controllers.add(controller);
    const forwardAbort = () => controller.abort();
    if (options?.signal) { if (options.signal.aborted) controller.abort(); else options.signal.addEventListener('abort', forwardAbort, { once: true }); }
    const timeout = view.setTimeout(() => controller.abort(), 8000);
    let named: unknown; // Preserve mode: a terminal failure() aborts this controller, which would win the race below with EMBED_UNAVAILABLE.
    const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('EMBED_UNAVAILABLE')), { once: true }));
    try {
      const result = await Promise.race([aborted, (async () => {
        const route = action.startsWith('/api/operations/') ? `/api${action}` : `/api/embed/sessions/${shell.sessionId}/${action}`;
        const response = await fetcher(route, { method: method ?? (body === undefined ? 'GET' : 'POST'), credentials: 'omit', cache: 'no-store', redirect: 'error', signal: controller.signal,
          headers: { ...(credential ? { Authorization: `Embed ${credential}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        const value: unknown = await response.json().catch(() => undefined);
        if (current !== generation || destroyed || terminal || controller.signal.aborted) throw new Error('EMBED_UNAVAILABLE');
        if (!response.ok) {
          const code = value && typeof value === 'object' && 'errorCode' in value ? value.errorCode : undefined;
          checkBookmarkError(action, code);
          if (options?.preserve) {
            // Preserve mode (result chunks for a full-app download): only terminal authority codes end the session;
            // operation-specific codes reach the caller named, and the frame is never hidden for a chunk failure.
            // Carry the code structurally, like a locally detected transfer error, not only in the message.
            named = typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,95}$/.test(code) ? new TransferError(code, code) : new Error('EMBED_UNAVAILABLE');
            if (['EMBED_SESSION_EXPIRED', 'EMBED_BOOTSTRAP_EXPIRED', 'EMBED_SESSION_REVOKED', 'EMBED_KEY_REVOKED', 'INVALID_EMBED_TOKEN', 'AUTHORIZATION_REVISED', 'TENANT_UNAVAILABLE', 'EMBED_SUBJECT_UNRESOLVED'].includes(String(code))) failure(code, response.status);
            throw named;
          }
          failure(code, response.status); throw new Error('EMBED_UNAVAILABLE');
        }
        if (action !== 'redeem') renew(started);
        if (response.status === 202) {
          if (!Number.isSafeInteger(shell.resultMaxBytes) || shell.resultMaxBytes! < 1 || shell.resultMaxBytes! > 2147483647) throw new Error('EMBED_UNAVAILABLE');
          return await assembleResult(value, shell.resultMaxBytes!, path => call(path), () => { if (current !== generation || !valid()) throw new Error('EMBED_UNAVAILABLE'); });
        }
        return value;
      })()]);
      if (current !== generation || destroyed || terminal || controller.signal.aborted || (action !== 'redeem' && !valid())) throw new Error('EMBED_UNAVAILABLE');
      return result as T;
    } catch (error) {
      if (error instanceof BookmarkError) throw error;
      if (options?.preserve) {
        if (named) throw named;
        // A caller cancelling its own download is request-local: surface its abort reason, never a session state change.
        if (options.signal?.aborted) throw options.signal.reason ?? new Error('EMBED_UNAVAILABLE');
        if (error instanceof TransferError) throw error;
        if (error instanceof Error && /^[A-Z][A-Z0-9_]{1,95}$/.test(error.message)) throw error;
        throw new Error('EMBED_UNAVAILABLE');
      }
      if (current === generation && !destroyed && !terminal) { if (redeeming) finish('error'); else hide('unavailable'); }
      throw new Error('EMBED_UNAVAILABLE');
    } finally { view.clearTimeout(timeout); controllers.delete(controller); options?.signal?.removeEventListener('abort', forwardAbort); }
  };
  const connect = (): Promise<void> => {
    if (flight) return flight;
    if (!initialized || terminal || destroyed || view.document.visibilityState === 'hidden') return Promise.reject(new Error('EMBED_UNAVAILABLE'));
    const current = ++generation, controller = new AbortController(); connectController = controller;
    state = 'connecting'; changed(state);
    flight = (async () => {
      await startup.connect(controller.signal);
      if (current !== generation || destroyed || terminal || controller.signal.aborted) return;
      if (!credential) {
        if (redeemed) { finish('error'); return; }
        redeemed = true; redeeming = true;
        const value = bootstrap; bootstrap = '';
        const result = await call<{ credential: string; expiresAt: number }>('redeem', { bootstrap: value, parentOrigin, channelId });
        redeeming = false;
        if (!result || typeof result.credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(result.credential) || !Number.isSafeInteger(result.expiresAt) || result.expiresAt <= Date.now()) { finish('error'); return; }
        credential = result.credential; expiresAt = result.expiresAt;
        expiryTimer = view.setTimeout(() => finish('expired'), Math.max(0, expiresAt - Date.now()));
      }
      const status = await call<{ expiresAt: number }>('status');
      if (!status || status.expiresAt !== expiresAt) { finish('expired'); return; }
      if (current === generation && valid()) await connected(transport);
    })().catch(() => { if (current === generation && !terminal && !destroyed) hide('unavailable'); }).finally(() => {
      if (connectController === controller) connectController = undefined;
      flight = undefined;
    });
    return flight;
  };
  const message = (event: MessageEvent<unknown>) => {
    if (terminal || destroyed) return;
    const bound = channel.initialize(event);
    if (!bound) { channel.receive(event); return; }
    initialized = true; ({ parentOrigin, channelId } = bound); view.clearTimeout(handshakeTimer); hide();
  };
  const background = () => hide();
  const visibility = () => { if (view.document.visibilityState === 'hidden') hide(); else if (credential) valid(); };
  const resumed = () => { if (credential) valid(); };
  const input = (event: Event) => { if (state === 'ready' && !valid()) { event.preventDefault(); event.stopImmediatePropagation(); } };
  /** Full-app requests share the display lease: no lease, no network; a completed authority response renews conservatively from request start. */
  const app = async (path: string, init: RequestInit = {}): Promise<Response> => {
    if (!/^\/(?:api\/[A-Za-z0-9_\/-]+|analysis\/[A-Za-z0-9_-]+|route|session)$/.test(path) || path.includes('//')) throw new Error('EMBED_SCOPE_DENIED');
    if (!valid()) throw new Error('EMBED_UNAVAILABLE');
    const current = generation, started = Date.now(), controller = new AbortController(); controllers.add(controller);
    const timeout = view.setTimeout(() => controller.abort(), 30000);
    let response: Response;
    try {
      const headers = new Headers(init.headers); headers.set('Authorization', `Embed ${credential}`);
      response = await fetcher(`/api/embed/sessions/${shell.sessionId}/app${path}`, { ...init, headers, credentials: 'omit', cache: 'no-store', redirect: 'error', signal: init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal });
    } catch (error) {
      view.clearTimeout(timeout); controllers.delete(controller);
      // A caller cancelling its own request (e.g. superseded dashboard controls) is request-local: it never hides the frame.
      if (init.signal?.aborted) throw error;
      if (current === generation && !destroyed && !terminal) hide('unavailable');
      throw new Error('EMBED_UNAVAILABLE');
    }
    // Cancellation stays active past the headers: the controller and timeout are released only once a
    // non-202 response is handed to the caller or a 202 download has been fully assembled (#435).
    const release = () => { view.clearTimeout(timeout); controllers.delete(controller); };
    if (current !== generation || destroyed || terminal || controller.signal.aborted) { release(); throw new Error('EMBED_UNAVAILABLE'); }
    if (!response.ok) {
      release();
      const body = await response.clone().json().catch(() => ({})) as { errorCode?: string };
      // Only named terminal authority errors end the session; other failures (e.g. a save conflict) return untouched so callers keep their named errors.
      if (['EMBED_SESSION_EXPIRED', 'EMBED_BOOTSTRAP_EXPIRED', 'EMBED_SESSION_REVOKED', 'EMBED_KEY_REVOKED', 'INVALID_EMBED_TOKEN', 'AUTHORIZATION_REVISED', 'TENANT_UNAVAILABLE', 'EMBED_SUBJECT_UNRESOLVED'].includes(body.errorCode ?? '')) failure(body.errorCode, response.status);
      return response;
    }
    renew(started);
    if (response.status === 202) {
      if (!Number.isSafeInteger(shell.resultMaxBytes) || shell.resultMaxBytes! < 1 || shell.resultMaxBytes! > 2147483647) { release(); throw new Error('EMBED_UNAVAILABLE'); }
      try {
        // Assembly errors keep their named codes (e.g. RESULT_EXPIRED), as in the legacy transport: they are request-local, not a disconnect.
        // The caller's signal reaches every chunk, so a superseded download stops instead of running to completion.
        const body = await assembleResult(await response.json(), shell.resultMaxBytes!, resultPath => call(resultPath, undefined, { signal: init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal, preserve: true }), () => { if (current !== generation || controller.signal.aborted || !valid()) throw new Error('EMBED_UNAVAILABLE'); });
        if (init.signal?.aborted) throw init.signal.reason ?? new Error('EMBED_UNAVAILABLE');
        if (current !== generation || destroyed || terminal || controller.signal.aborted) throw new Error('EMBED_UNAVAILABLE');
        return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
      } catch (error) {
        if (init.signal?.aborted) throw error;
        // Named transfer errors (including terminal authority codes the chunk handler already acted on) stay named.
        if (error instanceof TransferError) throw error;
        // Session-side cancellation (superseded, hidden, destroyed, or the download timeout) stays EMBED_UNAVAILABLE.
        if (current !== generation || destroyed || terminal || controller.signal.aborted) throw new Error('EMBED_UNAVAILABLE');
        throw error;
      } finally { release(); }
    }
    release();
    return response;
  };
  const transport: EmbedTransport = {
    events: channel,
    connect,
    ...(shell.fullApp ? { app } : {}),
    async request<T>(action: EmbedRequestAction, body?: unknown, method?: 'DELETE') { if (!valid()) throw new Error('EMBED_UNAVAILABLE'); return call<T>(action, body, undefined, method); },
    ready() { if (valid()) { state = 'ready'; changed(state); channel.status('ready'); if (frame === undefined) frame = view.requestAnimationFrame(guard); } },
    saved() { if (valid()) finish('saved'); },
    destroy() {
      destroyed = true; cancel(); bootstrap = ''; credential = ''; view.clearTimeout(expiryTimer); view.clearTimeout(handshakeTimer);
      view.removeEventListener('message', message); view.removeEventListener('pagehide', background); view.removeEventListener('pageshow', resumed); view.removeEventListener('focus', resumed);
      view.document.removeEventListener('visibilitychange', visibility); view.document.removeEventListener('freeze', background);
      for (const event of ['pointerdown', 'keydown', 'input', 'click']) view.document.removeEventListener(event, input, true);
    },
  };
  view.addEventListener('message', message); view.addEventListener('pagehide', background); view.addEventListener('pageshow', resumed); view.addEventListener('focus', resumed);
  view.document.addEventListener('visibilitychange', visibility); view.document.addEventListener('freeze', background);
  for (const event of ['pointerdown', 'keydown', 'input', 'click']) view.document.addEventListener(event, input, true);
  const handshakeTimer = view.setTimeout(() => finish('error'), 30000);
  return transport;
}
