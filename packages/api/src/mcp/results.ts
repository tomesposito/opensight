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
// the tighter of those bounds, reserving the bridge's own header allowance.
const gatewayHeaderAllowanceBytes = 16 * 1024;
export const mcpGatewayBodyBytes = Math.min(
  Math.floor(applicationEnvelopeBytes * 3 / 4) - gatewayHeaderAllowanceBytes,
  Math.floor((applicationEnvelopeBytes - gatewayHeaderAllowanceBytes) * 3 / 4)
);

/**
 * Return the JSON-RPC response body unchanged when its gateway encoding fits,
 * or replace an oversize tool result with the documented MCP_RESULT_TOO_LARGE
 * tool response, preserving the request ID and the named error — the caller
 * must never see the bridge's transport-level RESPONSE_TOO_LARGE for a result
 * the MCP layer can reject itself. Bodies that are not a single JSON-RPC
 * result for an identified request pass through untouched.
 */
export function applyMcpGatewayBudget(requestBody: Buffer, responseBody: Buffer): { body: Buffer; replaced: boolean } {
  if (responseBody.length <= mcpGatewayBodyBytes) return { body: responseBody, replaced: false };
  let id: unknown, response: unknown;
  try { id = (JSON.parse(requestBody.toString('utf8')) as { id?: unknown }).id; response = JSON.parse(responseBody.toString('utf8')) as unknown; }
  catch { return { body: responseBody, replaced: false }; }
  if ((typeof id !== 'string' && typeof id !== 'number')
    || !response || typeof response !== 'object' || !('result' in response)) return { body: responseBody, replaced: false };
  const result = { isError: true, structuredContent: mcpResultSizeError,
    content: [{ type: 'text', text: JSON.stringify(mcpResultSizeError) }], _meta: { status: 413, headers: {} } };
  return { body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result })), replaced: true };
}
