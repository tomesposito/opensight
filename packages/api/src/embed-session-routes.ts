import { isBookmarkName } from '@opensight/embedding-sdk/events';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { method, send } from './automation-routes.js';
import { readBody } from './query.js';
import { object, identifier } from './metadata-resources.js';
import { EmbedSessions, embedFailure, type EmbedSession } from './embed-sessions.js';
import { embedShellTemplateKind } from './embed-shell.js';
import { ReaderBookmarks } from './embed-bookmarks.js';
import { EmbedContent } from './embed-content.js';
import { fullAppAsset, fullAppTemplate } from './embed-app-renderer.js';
import type { TenantContext } from './metadata.js';

export type EmbedResult = (context: TenantContext, session: EmbedSession, body: unknown, recheck: () => Promise<void>) => Promise<{ status: number; body: unknown }>;
/** Accept-Encoding with q-values: gzip counts when its own token (or the
 * wildcard, when gzip is not named) carries q > 0; an explicit gzip;q=0 wins. */
function acceptsGzip(header: string | undefined): boolean {
  if (!header) return false;
  let gzipQ: number | undefined, starQ: number | undefined;
  for (const part of header.split(',')) {
    const [name, ...params] = part.trim().split(';');
    const q = params.map(p => p.trim()).find(p => p.startsWith('q='));
    const value = q === undefined ? 1 : Number(q.slice(2));
    if (name!.trim().toLowerCase() === 'gzip') gzipQ = Number.isFinite(value) ? value : 0;
    else if (name!.trim() === '*') starQ = Number.isFinite(value) ? value : 0;
  }
  return (gzipQ ?? starQ ?? 0) > 0;
}
const gzipBody = promisify(gzip);
async function sendRenderer(request: IncomingMessage, response: ServerResponse, body: string | Buffer, type: string, csp: string) {
  const compressed = acceptsGzip(request.headers['accept-encoding']);
  const bytes = compressed ? await gzipBody(body) : body;
  response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
    Vary: 'Accept-Encoding', ...(compressed ? { 'Content-Encoding': 'gzip' } : {}), 'Content-Security-Policy': csp });
  response.end(bytes);
}
export async function embedSessionRoute(request: IncomingMessage, response: ServerResponse, path: string, sessions: EmbedSessions, content: EmbedContent, publishResult?: EmbedResult, resultMaxBytes?: number, idleReconnect?: boolean): Promise<boolean> {
  const shell = /^\/embed\/sessions\/([A-Za-z0-9_-]{32})$/.exec(path);
  if (shell) {
    method(request, response, ['GET']);
    // #450: the exact origin list belongs only in the CSP frame-ancestors
    // header below; the serialized payload carries the compact filter.
    const { allowedDomains, ...shellPayload } = await sessions.shell(shell[1]!);
    const payload = { ...shellPayload, ...(resultMaxBytes === undefined ? {} : { resultMaxBytes }), ...(idleReconnect ? { idleReconnect: true } : {}) };
    const kind = embedShellTemplateKind(payload.shellVersion, payload.fullApp);
    let template: string;
    try { template = kind === 'full-app'
      ? await fullAppTemplate(`${path}/assets/${sessions.rendererAssetScope(shell[1]!)}/`)
      : await readFile(new URL('../../web/dist/opensight-embed-session.html', import.meta.url), 'utf8'); }
    catch { return embedFailure('EMBED_RENDERER_NOT_BUILT', 503); }
    const data = JSON.stringify(payload).replaceAll('<', '\\u003c').replaceAll('&', '\\u0026').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
    const nonce = randomBytes(24).toString('base64');
    if (kind === 'fixed') template = template.replaceAll('<script', `<script nonce="${nonce}"`);
    const html = template.replace('<!--OPENSIGHT_EMBED_DATA-->', () => `<script nonce="${nonce}" type="application/json" id="opensight-embed-data">${data}</script>`);
    const sources = kind === 'full-app' ? `script-src 'self' 'nonce-${nonce}'; style-src 'self'` : `script-src 'nonce-${nonce}'; style-src 'unsafe-inline'`;
    await sendRenderer(request, response, html, 'text/html; charset=utf-8',
      `default-src 'none'; connect-src 'self'; ${sources}; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors ${allowedDomains.join(' ')}`);
    return true;
  }
  const renderer = /^\/embed\/sessions\/([A-Za-z0-9_-]{32})\/assets\/([A-Za-z0-9_-]{43})\/([A-Za-z0-9_-]+\.(js|css))$/.exec(path);
  if (renderer) {
    method(request, response, ['GET']);
    await sessions.authorizeRendererAsset(renderer[1]!, renderer[2]!);
    const bytes = await fullAppAsset(renderer[3]!);
    await sendRenderer(request, response, bytes, renderer[4] === 'js' ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8', "default-src 'none'; sandbox");
    return true;
  }
  const asset = /^\/embed\/sessions\/([A-Za-z0-9_-]{32})\/assets\/([A-Za-z0-9_-]{1,512})$/.exec(path);
  if (asset) {
    method(request, response, ['GET']);
    const bytes = await sessions.asset(asset[1]!, asset[2]!);
    response.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': `default-src 'none'; sandbox`, 'Content-Length': bytes.length });
    response.end(bytes); return true;
  }
  const match = /^\/api\/embed\/sessions\/([A-Za-z0-9_-]{32})\/(redeem|status|content|question|analysis|save|bookmarks)(?:\/([A-Za-z0-9_-]{1,512}))?$/.exec(path);
  if (!match || match[3] && match[2] !== 'bookmarks') return false;
  const id = match[1]!, action = match[2]!, bookmarkId = match[3];
  method(request, response, action === 'bookmarks' ? bookmarkId ? ['GET', 'DELETE'] : ['GET', 'POST']
    : action === 'content' ? ['GET', 'POST'] : action === 'status' ? ['GET'] : ['POST']);
  if (action === 'redeem') {
    if (request.headers.authorization !== undefined) embedFailure('INVALID_EMBED_TOKEN', 401);
    send(response, 200, await sessions.redeem(id, await readBody(request))); return true;
  }
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith('Embed ')) embedFailure('INVALID_EMBED_TOKEN', 401);
  const credential = authorization.slice(6), { session, context } = await sessions.verify(id, credential);
  await content.metadata.usage?.consume(content.metadata, context, 'apiCalls');
  const revisions = await content.metadata.revisions(context), controller = new AbortController();
  request.once('aborted', () => controller.abort()); response.once('close', () => { if (!response.writableFinished) controller.abort(); });
  const recheck = async () => { await sessions.verify(id, credential); await content.metadata.assertRevisions(context, revisions); };
  const readers = new Set([content.data, content.prep.data]);
  for (const data of readers) data.begin(context, controller.signal, recheck);
  const publication = async () => {
    await recheck();
    for (const data of readers) await data.publication(context, revisions);
  };
  let result: unknown;
  if (action === 'bookmarks') {
    if (session.experience.kind !== 'dashboard' && session.experience.kind !== 'visual') embedFailure('EMBED_SCOPE_DENIED', 403);
    if (request.method === 'POST') {
      const input = object(await readBody(request), ['name', 'state']);
      if (!isBookmarkName(input.name)) embedFailure('EMBED_BOOKMARK_NAME_INVALID', 422);
      const name = input.name.trim(), state = await content.bookmarkState(context, session, input.state);
      await publication();
      send(response, 200, await sessions.writeBookmarks(id, credential, store => store.save(name, state, sessions.clock())));
      return true;
    }
    if (bookmarkId && request.method === 'DELETE') {
      await recheck();
      send(response, 200, await sessions.writeBookmarks(id, credential, store => store.delete(bookmarkId)));
      return true;
    }
    if (bookmarkId) {
      const saved = await sessions.database.transaction(c => new ReaderBookmarks(c, session).get(bookmarkId));
      result = { ...saved, state: await content.bookmarkState(context, session, saved.state) };
    } else result = { bookmarks: await sessions.database.transaction(c => new ReaderBookmarks(c, session).list()) };
  } else if (action === 'status') result = { sessionId: id, expiresAt: session.expiresAt };
  else if (action === 'content') result = await content.content(context, session, request.method === 'POST' ? await readBody(request) : undefined);
  else if (action === 'question') result = await content.question(context, session, await readBody(request));
  else if (action === 'analysis') {
    if (session.experience.kind !== 'console') embedFailure('EMBED_SCOPE_DENIED', 403);
    const raw = object(await readBody(request), ['analysisId']), analysisId = identifier(raw.analysisId);
    if (session.experience.analysisId && session.experience.analysisId !== analysisId) embedFailure('EMBED_SCOPE_DENIED', 403);
    result = await content.content(context, { ...session, experience: { kind: 'console', analysisId } });
  } else {
    const raw = await readBody(request); await recheck();
    result = await content.save(context, session, raw);
    // The successful durable write invalidates this revision-bound session. It is
    // acknowledged once; the frame clears protected content and requests renewal.
    send(response, 200, result); return true;
  }
  await publication();
  const output = publishResult ? await publishResult(context, session, result, recheck) : { status: 200, body: result };
  if (action === 'content' || action === 'analysis') content.data.analytics.track(context, { name: 'embed_viewed' });
  if (action === 'question') content.data.analytics.track(context, { name: 'ask_o_asked', props: { count: 1 } });
  send(response, output.status, output.body); return true;
}
