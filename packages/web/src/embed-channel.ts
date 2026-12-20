import { isBookmarkMessage, isBookmarkCommand, isBookmarkResult, type BookmarkCommand, type BookmarkResult } from '@opensight/embedding-sdk/events';
import { allowsBookmarkChanges, allowsHostAction } from '@opensight/embedding-sdk/surface';
import { embedOriginAllowed } from '@opensight/embedding-sdk/origins';
import { isActionMessage, isCustomActions, isEmbedDataEvent, type EmbedCustomAction, type EmbedDataEvent, type EmbedHostAction } from '@opensight/embedding-sdk/events';
import type { EmbedShell } from './embed-transport.js';

/** One parent, exact origin and nonce for the lifetime of this frame. */
export function createEmbedChannel(shell: EmbedShell, view: Window, live: () => boolean) {
  let binding: { parentOrigin: string; channelId: string } | undefined;
  let lastHeight: number | undefined;
  type BookmarkHandler = (command: BookmarkCommand) => Promise<BookmarkResult>;
  let handleBookmark: BookmarkHandler | undefined, lastRequest = 0;
  let customActions: EmbedCustomAction[] = [];
  const listeners = new Set<(action: EmbedHostAction) => void>();
  return {
    live,
    get customActions(): readonly EmbedCustomAction[] { return customActions; },
    onAction(listener: (action: EmbedHostAction) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    onBookmark(handler: BookmarkHandler) {
      handleBookmark = handler;
      return () => { if (handleBookmark === handler) handleBookmark = undefined; };
    },
    receive(event: MessageEvent<unknown>) {
      if (!binding || event.source !== view.parent || event.origin !== binding.parentOrigin) return;
      if (isBookmarkMessage(event.data, shell.sessionId, binding.channelId, 'opensight:bookmark')) {
        const { requestId, payload } = event.data, { parentOrigin, channelId } = binding;
        if (!isBookmarkCommand(payload) || requestId <= lastRequest || !live()) return;
        lastRequest = requestId;
        const reply = (result: BookmarkResult) => {
          if (live() && isBookmarkResult(result)) view.parent.postMessage({ version: 2, type: 'opensight:bookmarkResult',
            sessionId: shell.sessionId, channelId, requestId, payload: result }, parentOrigin);
        };
        if (!handleBookmark) reply({ action: 'error', code: 'EMBED_SCOPE_DENIED' });
        else if ((payload.action === 'save' || payload.action === 'apply') && !allowsBookmarkChanges(shell.surface))
          reply({ action: 'error', code: 'EMBED_FEATURE_DISABLED' });
        else void handleBookmark(payload).then(reply, () => reply({ action: 'error', code: 'EMBED_UNAVAILABLE' }));
        return;
      }
      if (!isActionMessage(event.data, shell.sessionId, binding.channelId)) return;
      const action = event.data.payload;
      if (!allowsHostAction(shell.surface, action) || !live()) return;
      for (const listener of listeners) listener(action);
    },
    initialize(event: MessageEvent<unknown>) {
      // #450: server-issued shells carry the compact origin filter, not the
      // list — the exact list lives in the CSP frame-ancestors header, and
      // redemption re-checks the parent origin server-side. The filter is a
      // pre-filter with no false negatives; a shell carrying an exact list
      // (older shells, unit fixtures) is checked exactly, and a shell with
      // neither fails closed.
      const originAllowed = shell.allowedDomains !== undefined ? shell.allowedDomains.includes(event.origin) : embedOriginAllowed(shell.allowedDomainFilter, event.origin);
      if (binding || view.parent === view || event.source !== view.parent || event.origin === view.location.origin || !originAllowed) return;
      if (!event.data || typeof event.data !== 'object') return;
      const prototype: unknown = Object.getPrototypeOf(event.data);
      if (prototype !== null && prototype !== Object.prototype) return;
      const data = event.data as Record<string, unknown>;
      const hasActions = Object.hasOwn(data, 'customActions');
      if (Object.keys(data).length !== (hasActions ? 5 : 4) || !['version', 'type', 'sessionId', 'channelId'].every(k => Object.hasOwn(data, k))
        || data.version !== 2 || data.type !== 'opensight:initialize' || data.sessionId !== shell.sessionId || typeof data.channelId !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(data.channelId)) return;
      if (hasActions) {
        if (!isCustomActions(data.customActions)) return;
        customActions = structuredClone(data.customActions);
      }
      binding = { parentOrigin: event.origin, channelId: data.channelId };
      return binding;
    },
    status(event: string) {
      if (binding) view.parent.postMessage({ version: 2, type: 'opensight:session', sessionId: shell.sessionId, channelId: binding.channelId, event }, binding.parentOrigin);
    },
    height(height: number) {
      if (!binding || !live() || !Number.isFinite(height) || height < 0 || height === lastHeight) return;
      lastHeight = height;
      view.parent.postMessage({ version: 2, type: 'opensight:height', sessionId: shell.sessionId, channelId: binding.channelId, payload: { height } }, binding.parentOrigin);
    },
    emit(payload: EmbedDataEvent) {
      if (binding && live() && isEmbedDataEvent(payload, customActions)) view.parent.postMessage({ version: 2, type: 'opensight:data', sessionId: shell.sessionId, channelId: binding.channelId, payload }, binding.parentOrigin);
    },
  };
}
