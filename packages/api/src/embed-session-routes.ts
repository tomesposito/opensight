import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { method, send } from './automation-routes.js';
import { readBody } from './query.js';
import { object, identifier } from './metadata-resources.js';
import { EmbedSessions, embedFailure, type EmbedSession } from './embed-sessions.js';
import { EmbedContent } from './embed-content.js';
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
export async function embedSessionRoute(request: IncomingMessage, response: ServerResponse, path: string, sessions: EmbedSessions, content: EmbedContent, publishResult?: EmbedResult, resultMaxBytes?: number, idleReconnect?: boolean): Promise<boolean> {
  const shell = /^\/embed\/sessions\/([A-Za-z0-9_-]{32})$/.exec(path);
  if (shell) {
    method(request, response, ['GET']);
    const payload = { ...await sessions.shell(shell[1]!), ...(resultMaxBytes === undefined ? {} : { resultMaxBytes }), ...(idleReconnect ? { idleReconnect: true } : {}) };
    let template: string;
    try { template = await readFile(new URL(payload.fullApp ? '../../web/dist/opensight-embed-app.html' : '../../web/dist/opensight-embed-session.html', import.meta.url), 'utf8'); }
    catch { return embedFailure('EMBED_RENDERER_NOT_BUILT', 503); }
    const data = JSON.stringify(payload).replaceAll('<', '\\u003c').replaceAll('&', '\\u0026').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
    const nonce = randomBytes(24).toString('base64');
    const html = template.replace('<!--OPENSIGHT_EMBED_DATA-->', () => `<script type="application/json" id="opensight-embed-data">${data}</script>`).replaceAll('<script', `<script nonce="${nonce}"`);
    // #436: the shell no longer inlines the selected branding images (they
    // are served separately under the session), so the uncompressed shell
    // fits the gateway bound on its own. Gzip stays for clients that
    // accept it; the decoded bytes and headers are unchanged.
    const compressed = acceptsGzip(request.headers['accept-encoding']);
    const document = compressed ? await promisify(gzip)(html) : html;
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
      Vary: 'Accept-Encoding', ...(compressed ? { 'Content-Encoding': 'gzip' } : {}),
      'Content-Security-Policy': `default-src 'none'; connect-src 'self'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors ${payload.allowedDomains.join(' ')}` });
    response.end(document); return true;
  }
  const asset = /^\/embed\/sessions\/([A-Za-z0-9_-]{32})\/assets\/([A-Za-z0-9_-]{1,512})$/.exec(path);
  if (asset) {
    method(request, response, ['GET']);
    const bytes = await sessions.asset(asset[1]!, asset[2]!);
    response.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': `default-src 'none'; sandbox`, 'Content-Length': bytes.length });
    response.end(bytes); return true;
  }
  const match = /^\/api\/embed\/sessions\/([A-Za-z0-9_-]{32})\/(redeem|status|content|question|analysis|save)$/.exec(path);
  if (!match) return false;
  const id = match[1]!, action = match[2]!;
  method(request, response, action === 'content' ? ['GET', 'POST'] : action === 'status' ? ['GET'] : ['POST']);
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
  content.data.begin(context, controller.signal, recheck);
  let result: unknown;
  if (action === 'status') result = { sessionId: id, expiresAt: session.expiresAt };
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
  await recheck(); await content.data.publication(context, revisions);
  const output = publishResult ? await publishResult(context, session, result, recheck) : { status: 200, body: result };
  if (action === 'content' || action === 'analysis') content.data.analytics.track(context, { name: 'embed_viewed' });
  if (action === 'question') content.data.analytics.track(context, { name: 'ask_o_asked', props: { count: 1 } });
  send(response, output.status, output.body); return true;
}
