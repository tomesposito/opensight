import { Resolver } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { ExecutionCancelledError } from './prep-stream.js';
import type { CatalogPhase } from './cloud-catalog.js';

export type RelationalId = 'postgresql' | 'redshift-manual' | 'mysql' | 'mariadb';
export interface RelationalSettings {
  id: RelationalId; host: string; port: number; username: string; password: string;
  database: string; schema: string; table?: string;
}
export class RelationalError extends Error {
  constructor(readonly code: 'RELATIONAL_SETTINGS_INVALID' | 'RELATIONAL_ENDPOINT_DENIED' | 'RELATIONAL_CONNECTION_FAILED'
    | 'RELATIONAL_AUTH_FAILED' | 'RELATIONAL_QUERY_FAILED' | 'RELATIONAL_UNSUPPORTED_COLUMNS') {
    super(code); this.name = 'RelationalError';
  }
}

const invalid = (): never => { throw new RelationalError('RELATIONAL_SETTINGS_INVALID'); };
const denied = (): never => { throw new RelationalError('RELATIONAL_ENDPOINT_DENIED'); };
export function mysqlFamily(id: RelationalId): id is 'mysql' | 'mariadb' {
  return id === 'mysql' || id === 'mariadb';
}
export function validName(id: RelationalId, value: unknown): value is string {
  // Prevent silent identifier truncation (notably PostgreSQL's 63-byte limit).
  return typeof value === 'string' && !!value && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value)
    && Buffer.byteLength(value) <= (id === 'postgresql' ? 63 : id === 'redshift-manual' ? 127 : 64);
}

/** Accept only explicit credentials and the exact fields needed for this step.
 * Never pass raw options, URIs, custom CA data or socket paths to the driver. */
export function relationalSettings(id: string, input: unknown, phase: CatalogPhase | 'source'): RelationalSettings {
  if (id !== 'mysql' && id !== 'mariadb' && id !== 'postgresql' && id !== 'redshift-manual') return invalid();
  if (!input || typeof input !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) return invalid();
  const raw = input as Record<string, unknown>;
  const mysql = mysqlFamily(id), scoped = phase === 'tables' || phase === 'source';
  if (mysql && phase === 'schemas') return invalid();
  const keys = ['host', 'port', 'username', 'password', 'database',
    ...(!mysql && scoped ? ['schema'] : []), ...(phase === 'source' ? ['table'] : [])];
  if (Object.keys(raw).length !== keys.length || !keys.every(k => Object.getOwnPropertyDescriptor(raw, k)?.value !== undefined)) return invalid();
  const { host, port, username, password, database, table } = raw;
  if (typeof host !== 'string' || host.length > 253 || !/\.[a-z]{2,63}$/i.test(host)
    || host.split('.').some(label => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))
    || /\.(localhost|local|localdomain|internal|home|lan|onion|arpa)$/i.test(host)
    || typeof port !== 'number' || port !== (mysql ? 3306 : id === 'postgresql' ? 5432 : 5439)) return denied();
  if (typeof username !== 'string' || !username.trim() || username.length > 256 || /[\x00-\x1f\x7f]/.test(username)
    || typeof password !== 'string' || !password.length || password.length > 8192 || password.includes('\0')
    || !validName(id, database)) return invalid();
  const schema = mysql || !scoped ? database : raw.schema;
  if (!validName(id, schema) || phase === 'source' && !validName(id, table)) return invalid();
  return { id, host: host.toLowerCase(), port, username, password, database, schema,
    ...(typeof table === 'string' ? { table } : {}) };
}

// IANA special-purpose address registries. Limit IPv6 to global unicast
// before excluding special prefixes, including documentation and 6to4.
const special = new BlockList(), globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const range of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8',
  '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.31.196.0/24',
  '192.52.193.0/24', '192.88.99.0/24', '192.168.0.0/16', '192.175.48.0/24', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3', '168.63.129.16/32',
  '2001::/23', '2001:db8::/32', '2002::/16', '2620:4f:8000::/48', '3fff::/20']) {
  const [address, bits] = range.split('/');
  special.addSubnet(address!, Number(bits), isIP(address!) === 4 ? 'ipv4' : 'ipv6');
}
export function publicAddress(address: string): boolean {
  if (isIP(address) === 4) return !special.check(address);
  return isIP(address) === 6 && !address.includes('%') && globalV6.check(address, 'ipv6') && !special.check(address, 'ipv6');
}

/** Re-resolve on every operation, vet the entire answer and pin one numeric
 * address. No second name lookup or automatic fallback after sending a login. */
export async function resolveRelationalHost(host: string, signal: AbortSignal): Promise<string> {
  const resolver = new Resolver({ timeout: 2500, tries: 1 });
  const cancel = () => resolver.cancel();
  const records = async (query: Promise<string[]>) => {
    try { return await query; }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENODATA') return [];
      throw new RelationalError('RELATIONAL_CONNECTION_FAILED');
    }
  };
  if (signal.aborted) throw new ExecutionCancelledError();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const answers = (await Promise.all([records(resolver.resolve6(host + '.')), records(resolver.resolve4(host + '.'))])).flat();
    if (signal.aborted) throw new ExecutionCancelledError();
    if (!answers.length) throw new RelationalError('RELATIONAL_CONNECTION_FAILED');
    if (!answers.every(publicAddress)) return denied();
    return answers[0]!;
  } finally {
    signal.removeEventListener('abort', cancel);
    resolver.cancel();
  }
}
