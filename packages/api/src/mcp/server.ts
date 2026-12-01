import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { handleMcpHttp } from '@opensight/mcp-server/http';
import type { Identity } from '../security.js';
import type { HostedAuth } from '../hosted-auth.js';
import { dispatchRuntimeRequest } from '../runtime-http-bridge.js';
import { MetadataError } from '../metadata-db.js';
import { send } from '../automation-routes.js';
import { serverlessV1Methods } from '../v1-route-contract.js';
import { applyMcpGatewayBudget, isResultDescriptor, mcpResultBytes, mcpResultSizeError } from './results.js';

function supportsInvocationTool(method: string, pathTemplate: string): boolean {
  const path = pathTemplate.replaceAll('{version}', '1').replaceAll('{principalType}', 'user').replace(/\{[^}]+\}/g, 'x');
  return serverlessV1Methods(path)?.includes(method) === true;
}

/** Only the generated v1 request crosses this in-process bridge; no network fetch or identity headers. */
export async function serveMcp(request: IncomingMessage, response: ServerResponse, server: Server, auth: HostedAuth, origin: string,
  admit: (identity: Identity) => Promise<void>, invocation?: { signal: AbortSignal; durable: boolean },
  recordScopeDenial?: (actor: Identity & { tenantId: string }, operation: { name: string; method: string; path: string }) => Promise<void>): Promise<void> {
  const signal = invocation?.signal;
  let token: string, access: Awaited<ReturnType<HostedAuth['mcpAccess']>>;
  try { token = auth.bearer(request); access = await auth.mcpAccess(token); }
  catch {
    response.setHeader('WWW-Authenticate', `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp"`);
    send(response, 401, { errorCode: 'AUTHENTICATION_FAILED' }); return;
  }
  await admit(access.identity);
  const controller = new AbortController(), abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  request.once('aborted', abort);
  const closed = () => { if (!response.writableFinished) abort(); }; response.once('close', closed);
  try {
    if (signal?.aborted) controller.abort();
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      bytes += (chunk as Buffer).length;
      if (bytes > 1024 * 1024) throw new MetadataError('CONTROL_PAYLOAD_TOO_LARGE', 413);
      chunks.push(chunk as Buffer);
    }
    const headers = new Headers();
    for (const name of ['content-type', 'accept', 'mcp-protocol-version', 'mcp-session-id']) {
      const value = request.headers[name]; if (typeof value === 'string') headers.set(name, value);
    }
    const requestBody = Buffer.concat(chunks);
    const result = await handleMcpHttp(new Request(`${origin}/api/mcp`, { method: request.method, headers,
      ...(!['GET', 'HEAD'].includes(request.method ?? 'GET') ? { body: requestBody } : {}), signal: controller.signal }), {
      baseUrl: `${origin}/api/v1`, scopes: access.scopes, credentials: { accessToken: async () => token, invalidate() {}, containsSecret: value => value.includes(token) },
      // Issue #383: a tool rejected by the scope filter never dispatches to v1,
      // so the host records that one denial here against the verified member.
      ...(recordScopeDenial ? { onScopeDenied: async (operation: { name: string; method: string; path: string }) => { await recordScopeDenial({ ...access.identity, tenantId: access.tenantId }, operation); } } : {}),
      ...(invocation && { supported: invocation.durable ? supportsInvocationTool : () => false }),
      fetch: async (input, init) => {
        const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
        if (url.origin !== origin || !url.pathname.startsWith('/api/v1/') || url.search || url.hash) throw new MetadataError('MCP_ROUTE_INVALID', 403);
        const body = Buffer.from(typeof init?.body === 'string' ? init.body : '');
        let result: Awaited<ReturnType<typeof dispatchRuntimeRequest>>;
        try {
          result = await dispatchRuntimeRequest(server, { method: init?.method ?? 'GET', path: url.pathname,
            headers: { ...Object.fromEntries(new Headers(init?.headers)), host: new URL(origin).host, 'content-length': String(body.length) },
            body, peer: request.socket.remoteAddress ?? 'unknown', requestTime: Date.now() }, controller.signal, 'mcp-tool');
        } catch (error) {
          if (error instanceof MetadataError && error.code === 'RESPONSE_TOO_LARGE') return Response.json(mcpResultSizeError, { status: 413 });
          throw error;
        }
        const bytes = Buffer.from(result.body, result.isBase64Encoded ? 'base64' : 'utf8');
        if (result.statusCode >= 200 && result.statusCode < 300) {
          const descriptor = result.headers['content-type']?.includes('application/json') && isResultDescriptor(JSON.parse(bytes.toString('utf8')) as unknown);
          if (bytes.length > mcpResultBytes || descriptor) return Response.json(mcpResultSizeError, { status: 413 });
        }
        return new Response(bytes, { status: result.statusCode, headers: result.headers });
      }
    });
    // Budget the final serialized JSON-RPC representation against the gateway
    // encoding limits (#375): an oversize tool result becomes the documented
    // MCP_RESULT_TOO_LARGE response here, not a transport-level 413 later.
    const responseHeaders: Record<string, string> = {};
    result.headers.forEach((value, name) => { responseHeaders[name] = value; });
    responseHeaders['cache-control'] = 'no-store';
    const budgeted = applyMcpGatewayBudget(requestBody, Buffer.from(await result.arrayBuffer()), responseHeaders);
    result.headers.forEach((value, name) => { if (!budgeted.replaced || name !== 'content-length') response.setHeader(name, value); });
    response.setHeader('Cache-Control', 'no-store'); response.statusCode = budgeted.replaced ? 200 : result.status; response.end(budgeted.body);
  } finally { signal?.removeEventListener('abort', abort); request.off('aborted', abort); response.off('close', closed); }
}
