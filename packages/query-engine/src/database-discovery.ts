import { ConnectorError, validateConnectorConfig } from './connectors.js';
import { ExecutionCancelledError } from './prep-stream.js';

/** Shared control-plane limits for RDS and both Redshift APIs. */
export interface DiscoveryOptions {
  environment?: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
  /** May lower the hard 30-second deadline for the entire discovery call. */
  timeoutMs?: number;
}
export type DiscoveryFailure = 'ACCESS_DENIED' | 'REQUEST_FAILED' | 'INVALID_RESPONSE' | 'LIMIT_EXCEEDED' | 'TIMEOUT';
class DiscoveryError extends Error {
  constructor(readonly code: DiscoveryFailure) { super(code); }
}
export function malformed(): never { throw new DiscoveryError('INVALID_RESPONSE'); }
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) malformed();
  return value as Record<string, unknown>;
}
export function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\x00-\x1f\x7f]/.test(value)) malformed();
  return value;
}
/** Newly created resources may not have an endpoint yet. Never invent a port. */
export function databaseEndpoint(address: unknown, port: unknown, database: unknown) {
  if (address === undefined || address === '' || port === undefined) return undefined;
  const endpoint = text(address);
  if (endpoint.length > 253 || endpoint.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) malformed();
  if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 1 || port > 65_535) malformed();
  return { endpoint, port, ...(database === undefined || database === null || database === '' ? {} : { databaseName: text(database) }) };
}

type Client = { destroy(): void };
type Page = { entries: unknown; next?: unknown };
interface Discovery<T> {
  settings: { region: string; maxAttempts: 1; ignoreConfiguredEndpointUrls: true };
  abortSignal: AbortSignal;
  own<C extends Client>(client: C): C;
  list(fetch: (marker?: string) => Promise<Page>, classify: (entry: Record<string, unknown>) => T | undefined): Promise<void>;
}
const denied = new Set(['AccessDenied', 'AccessDeniedException', 'InvalidClientTokenId', 'SignatureDoesNotMatch',
  'ExpiredToken', 'ExpiredTokenException', 'InvalidToken', 'AuthFailure', 'UnrecognizedClientException']);

/** Share one deadline and result bound across all selected services. No partial successes. */
export async function discover<T extends { readonly identifier: string }>(
  connectorId: string, raw: unknown, options: DiscoveryOptions, failure: (code: DiscoveryFailure) => Error,
  work: (scope: Discovery<T>) => Promise<void>,
): Promise<readonly T[]> {
  const config = validateConnectorConfig(connectorId, raw);
  const region = (options.environment ?? process.env)[config.regionEnv!];
  if (typeof region !== 'string' || region.length > 63 || !/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(region))
    throw new ConnectorError('CONNECTOR_NOT_CONFIGURED', '$.config.regionEnv', 'Missing or invalid AWS region');
  const timeout = options.timeoutMs ?? 30_000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30_000)
    throw new ConnectorError('INVALID_CONNECTOR_CONFIG', '$.timeoutMs', 'Expected 1–30000 milliseconds');
  if (options.signal?.aborted) throw new ExecutionCancelledError();

  const deadline = performance.now() + timeout;
  const clients = new Set<Client>(), found: T[] = [];
  const controller = new AbortController(), abortSignal = controller.signal;
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, timeout);
  options.signal?.addEventListener('abort', cancel, { once: true });
  const check = () => {
    if (abortSignal.aborted || performance.now() >= deadline) throw new DiscoveryError('TIMEOUT');
  };
  // An unresponsive transport or credential provider must not hold the caller open.
  const stopped = new Promise<never>((_, reject) => {
    abortSignal.addEventListener('abort', () => reject(new DiscoveryError('TIMEOUT')), { once: true });
  });
  const scope: Discovery<T> = {
    settings: { region, maxAttempts: 1, ignoreConfiguredEndpointUrls: true }, abortSignal,
    own(client) { clients.add(client); return client; },
    async list(fetch, classify) {
      const markers = new Set<string>(), identifiers = new Set<string>();
      let marker: string | undefined;
      for (let page = 0; page < 20; page++) {
        check();
        const { entries, next } = await fetch(marker);
        check();
        if (entries !== undefined && (!Array.isArray(entries) || entries.length > 100)) malformed();
        for (const item of entries ?? []) {
          const result = classify(record(item));
          if (!result) continue;
          if (identifiers.has(result.identifier)) malformed();
          identifiers.add(result.identifier);
          if (found.length >= 1000) throw new DiscoveryError('LIMIT_EXCEEDED');
          found.push(Object.freeze(result));
        }
        if (next === undefined) return;
        if (typeof next !== 'string' || !next.trim() || next.length > 8192 || markers.has(next)) malformed();
        markers.add(next);
        marker = next;
      }
      throw new DiscoveryError('LIMIT_EXCEEDED');
    },
  };
  try {
    await Promise.race([stopped, work(scope)]);
    check();
    return Object.freeze(found);
  } catch (error) {
    if (options.signal?.aborted) throw new ExecutionCancelledError();
    if (abortSignal.aborted) throw failure('TIMEOUT');
    if (error instanceof DiscoveryError) throw failure(error.code);
    throw failure(error instanceof Error && denied.has(error.name) ? 'ACCESS_DENIED' : 'REQUEST_FAILED');
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
    controller.abort();
    for (const client of clients) {
      try { client.destroy(); } catch { /* Continue cleanup without exposing SDK text. */ }
    }
  }
}
