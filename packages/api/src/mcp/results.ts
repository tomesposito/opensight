import { applicationEnvelopeBytes } from '../runtime-ingress.js';

export const mcpResultBytes = 1024 * 1024;
export const mcpResultSizeError = {
  errorCode: 'MCP_RESULT_TOO_LARGE',
  message: 'MCP supports inline results up to 1 MiB (1048576 bytes). Narrow the query or reduce its result size; chunk retrieval is not supported.'
} as const;

/** Hosted result operations contain chunk metadata, never usable tool data. */
export function isResultDescriptor(value: unknown): boolean {
  if (!value || typeof value !== 'object' || !('operation' in value)) return false;
  const operation = value.operation;
  return !!operation && typeof operation === 'object' && 'kind' in operation && operation.kind === 'result';
}

// The MCP layer embeds a v1 payload twice in the JSON-RPC tool result (and
// base64-encodes binary payloads first), so a body that passes the 1 MiB inner
// check can still overflow the gateway: the runtime bridge captures at most
// floor(applicationEnvelopeBytes * 3 / 4) raw wire bytes, and the captured
// body is then base64-encoded into an envelope capped at
// applicationEnvelopeBytes. Budget the final serialized JSON-RPC body against
// both bounds using the response's actual headers.
const bridgeCaptureBytes = Math.floor(applicationEnvelopeBytes * 3 / 4);
// Node's ServerResponse adds Date and Connection headers the MCP layer never
// sets; reserve room for them in both the wire and the envelope accounting.
const nodeHeaderAllowanceBytes = 128;
export function mcpGatewayFits(bodyBytes: number, headers: Readonly<Record<string, string>>): boolean {
  let wire = Buffer.byteLength('HTTP/1.1 200 OK\r\n') + nodeHeaderAllowanceBytes + 2;
  for (const [name, value] of Object.entries(headers)) wire += Buffer.byteLength(`${name}: ${value}\r\n`);
  if (bodyBytes + wire > bridgeCaptureBytes) return false;
  const envelopeOverhead = Buffer.byteLength(JSON.stringify({ statusCode: 200, headers, body: '', isBase64Encoded: true })) + nodeHeaderAllowanceBytes;
  return envelopeOverhead + 4 * Math.ceil(bodyBytes / 3) <= applicationEnvelopeBytes;
}

const parseJson = (body: Buffer): unknown => {
  try { return JSON.parse(body.toString('utf8').replace(/^\uFEFF/, '')); } catch { return undefined; }
};

/**
 * Return the JSON-RPC response body unchanged when its gateway encoding fits,
 * or replace an oversize tool result with the documented MCP_RESULT_TOO_LARGE
 * tool response, preserving the request ID and the named error — the caller
 * must never see the bridge's transport-level RESPONSE_TOO_LARGE for a result
 * the MCP layer can reject itself. Bodies that are not the JSON-RPC result
 * for this exact request ID pass through untouched.
 */
export function applyMcpGatewayBudget(requestBody: Buffer, responseBody: Buffer, headers: Readonly<Record<string, string>> = {}): { body: Buffer; replaced: boolean } {
  if (mcpGatewayFits(responseBody.length, headers)) return { body: responseBody, replaced: false };
  const request = parseJson(requestBody) as { id?: unknown } | undefined;
  const response = parseJson(responseBody) as { id?: unknown; result?: { _meta?: unknown } } | undefined;
  const id = request?.id;
  if ((typeof id !== 'string' && typeof id !== 'number') || !response || typeof response !== 'object'
    || response.id !== id || !response.result || typeof response.result !== 'object') return { body: responseBody, replaced: false };
  const meta = response.result._meta;
  const originalHeaders = meta && typeof meta === 'object' && 'headers' in meta
    && meta.headers && typeof meta.headers === 'object' ? meta.headers : {};
  const result = { isError: true, structuredContent: mcpResultSizeError,
    content: [{ type: 'text', text: JSON.stringify(mcpResultSizeError) }], _meta: { status: 413, headers: originalHeaders } };
  return { body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result })), replaced: true };
}
