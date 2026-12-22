import type { BookmarkCommand, BookmarkResult, EmbedBookmark } from '@opensight/embedding-sdk/events';
import type { EmbedReaderState } from './EmbeddedDashboard.js';
import type { EmbedTransport } from './embed-transport.js';

const messages: Record<string, string> = {
  EMBED_BOOKMARK_NAME_INVALID: 'Use 1–40 plain text characters.',
  EMBED_BOOKMARK_NAME_CONFLICT: 'Choose a different bookmark name.',
  EMBED_BOOKMARK_LIMIT_EXCEEDED: 'Delete a bookmark before saving another. The limit is 25.',
  EMBED_BOOKMARK_STATE_TOO_LARGE: 'Select fewer values to save this bookmark.',
  EMBED_FEATURE_DISABLED: 'These controls are unavailable in this session.',
  EMBED_STATE_INVALID: 'These selections no longer match this view.',
  RESOURCE_NOT_FOUND: 'Bookmark unavailable. Reopen Bookmarks to refresh the list.',
};

/** Only these expected bookmark errors are recoverable. Authority failures
 * continue through the transport's normal revocation and expiry handling. */
export class BookmarkError extends Error {
  constructor(readonly code: string) { super(messages[code]); }
}
export function checkBookmarkError(action: string, code: unknown): void {
  if ((action === 'bookmarks' || action.startsWith('bookmarks/')) && typeof code === 'string' && Object.hasOwn(messages, code)) {
    throw new BookmarkError(code);
  }
}

export async function readerBookmark(transport: EmbedTransport, command: BookmarkCommand, current: EmbedReaderState,
  apply: (state: EmbedReaderState) => Promise<void>): Promise<BookmarkResult> {
  const { action } = command;
  if (action === 'list') {
    const { bookmarks } = await transport.request<{ bookmarks: EmbedBookmark[] }>('bookmarks');
    return { action, bookmarks };
  }
  if (action === 'save') {
    const bookmark = await transport.request<EmbedBookmark>('bookmarks', { name: command.name, state: current });
    return { action, bookmark };
  }
  if (action === 'delete') await transport.request(`bookmarks/${command.id}`, undefined, 'DELETE');
  else {
    const { state } = await transport.request<{ state: EmbedReaderState }>(`bookmarks/${command.id}`);
    await apply(state);
  }
  return { action };
}
