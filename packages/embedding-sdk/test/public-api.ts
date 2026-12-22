import { createEmbeddingClient, ssoNotConfigured, type EmbedRequest, type EmbeddedContent } from '@opensight/embedding-sdk';
const client = createEmbeddingClient({ apiOrigin: 'https://api.example.com', onAuthenticationRequired: ssoNotConfigured });
const request: EmbedRequest = { dashboardId: 'dashboard', parentOrigin: 'https://app.example.com' };
const generate: (request: EmbedRequest, signal?: AbortSignal) => Promise<{ url: string; expiresAt: string }> = client.generateEmbedUrl;
const embed: Promise<EmbeddedContent> = client.embedDashboard(document.createElement('div'), request);
void client.embedDashboard(document.createElement('div'), request, { autoResize: true, onHeight(height) { height.toFixed(); } });
// @ts-expect-error The callback receives CSS pixels as a number.
void client.embedDashboard(document.createElement('div'), request, { onHeight: (height: string) => height });
// @ts-expect-error Single visual embeddings require a visual ID.
client.embedVisual(document.createElement('div'), request);
void generate; void embed;

import { createSessionEmbeddingClient, type EmbedBookmark } from '@opensight/embedding-sdk';
async function bookmarks(handle: Awaited<ReturnType<ReturnType<typeof createSessionEmbeddingClient>['mount']>>) {
  const saved: EmbedBookmark = await handle.saveBookmark('East');
  const list: EmbedBookmark[] = await handle.listBookmarks();
  const applied: void = await handle.applyBookmark(saved.id);
  const removed: void = await handle.deleteBookmark(saved.id);
  // @ts-expect-error The caller cannot supply any identity or reader state.
  await handle.saveBookmark('Other', { userId: 'other', filters: {} });
  // @ts-expect-error Only metadata crosses the channel.
  void saved.state;
  return { list, applied, removed };
}
void bookmarks;
