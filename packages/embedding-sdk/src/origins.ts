/** Compact parent-origin membership filter for embed shells (#450).
 *
 * The fixed embed shell used to carry the grant's full parent-origin list
 * twice on the wire — once in the inline payload and once in the CSP
 * `frame-ancestors` header — which pushed the shell over the gateway wire
 * bound at the maximum configuration (64 origins). The exact list now
 * travels only in the CSP header. The payload carries this fixed-size
 * Bloom filter instead, and the frame uses it as a pre-filter when the
 * parent window first identifies itself.
 *
 * The filter is NOT an authorization check: it has no false negatives
 * (every configured origin always passes), and a rare false positive still
 * faces both exact checks — the browser's enforcement of the CSP
 * `frame-ancestors` list and the server-side origin check at redemption,
 * which remains authoritative. A malformed or missing filter fails closed.
 */
const FILTER_BITS = 2048;
const FILTER_BYTES = FILTER_BITS / 8;
const HASHES = 22;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function fnv1a(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) { hash ^= value.charCodeAt(i); hash = Math.imul(hash, 0x01000193); }
  return hash >>> 0;
}
function djb2(value: string): number {
  let hash = 5381;
  for (let i = 0; i < value.length; i++) hash = (Math.imul(hash, 33) ^ value.charCodeAt(i)) >>> 0;
  return hash >>> 0;
}
function positions(origin: string): number[] {
  const first = fnv1a(origin), step = djb2(origin) | 1;
  const result: number[] = [];
  for (let i = 0; i < HASHES; i++) result.push(((first + Math.imul(i, step)) >>> 0) % FILTER_BITS);
  return result;
}
function encode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!, b = bytes[i + 1], c = bytes[i + 2];
    out += ALPHABET[a >> 2]! + ALPHABET[((a & 3) << 4) | (b === undefined ? 0 : b >> 4)]!;
    if (b !== undefined) out += ALPHABET[((b & 15) << 2) | (c === undefined ? 0 : c >> 6)]!;
    if (c !== undefined) out += ALPHABET[c & 63]!;
  }
  return out;
}
function decode(filter: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(filter)) return undefined;
  const bytes = new Uint8Array(FILTER_BYTES);
  let bits = 0, count = 0, index = 0;
  for (const char of filter) {
    bits = (bits << 6) | ALPHABET.indexOf(char); count += 6;
    if (count >= 8) {
      count -= 8;
      if (index >= FILTER_BYTES) return undefined;
      bytes[index++] = (bits >> count) & 0xff;
      bits &= (1 << count) - 1;
    }
  }
  // The final character carries four padding bits; a canonical filter has
  // them zero. Anything else is malformed and fails closed.
  return index === FILTER_BYTES && bits === 0 ? bytes : undefined;
}

/** Build the fixed-size filter for a grant's exact parent origins. */
export function embedOriginFilter(origins: readonly string[]): string {
  const bytes = new Uint8Array(FILTER_BYTES);
  for (const origin of origins) for (const bit of positions(origin)) bytes[bit >> 3]! |= 1 << (bit & 7);
  return encode(bytes);
}

/** Membership pre-check: true only when the filter is well-formed and every
 * probed bit is set. Configured origins always pass; anything else is
 * rejected unless it is a rare Bloom false positive (see module note). */
export function embedOriginAllowed(filter: unknown, origin: string): boolean {
  if (typeof filter !== 'string' || typeof origin !== 'string' || !origin) return false;
  const bytes = decode(filter);
  if (!bytes) return false;
  return positions(origin).every(bit => (bytes[bit >> 3]! & (1 << (bit & 7))) !== 0);
}
