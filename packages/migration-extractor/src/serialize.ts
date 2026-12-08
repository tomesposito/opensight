/** Byte-capped pretty JSON serialization (#438).
 *
 * The output is byte-identical to `JSON.stringify(value, null, 2)` — same
 * key order, same escaping, same handling of `toJSON`, undefined object
 * properties (skipped), undefined array entries (`null`), non-finite
 * numbers (`null`), circular structures and BigInt (TypeError) — but the
 * text is accumulated in chunks and its UTF-8 byte count is checked as it
 * grows. The moment the count passes the caller's cap the serializer
 * throws `SERIALIZE_BYTE_LIMIT` instead of finishing the value, so a
 * caller enforcing a size limit never materializes a string (or, later, a
 * Buffer) larger than the cap plus one primitive chunk. Measurement and
 * the file writer share this one serializer so the bytes counted are
 * always the bytes written. */
export const SERIALIZE_BYTE_LIMIT = 'SERIALIZE_BYTE_LIMIT';

/** One `JSON.stringify` property step: consult `toJSON` (with the property
 * key, `''` at the root), then unwrap boxed primitives. */
function resolve(raw: unknown, key: string): unknown {
  let current = raw;
  if (current && (typeof current === 'object' || typeof current === 'function')) {
    const toJSON = (current as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') current = (toJSON as (k: string) => unknown).call(current, key);
  }
  if (current instanceof Number || current instanceof String || current instanceof Boolean) current = current.valueOf();
  return current;
}
const skippable = (value: unknown): boolean => value === undefined || typeof value === 'function' || typeof value === 'symbol';

export function serializePrettyCapped(value: unknown, capBytes: number): string {
  const chunks: string[] = [];
  let bytes = 0;
  const push = (chunk: string): void => {
    if (!chunk) return;
    bytes += Buffer.byteLength(chunk);
    if (bytes > capBytes) throw new Error(SERIALIZE_BYTE_LIMIT);
    chunks.push(chunk);
  };
  const ancestors = new Set<object>();
  const write = (resolved: unknown, depth: number): void => {
    if (resolved === null) { push('null'); return; }
    switch (typeof resolved) {
      case 'string': push(JSON.stringify(resolved)); return;
      case 'number': push(Number.isFinite(resolved) ? String(resolved) : 'null'); return;
      case 'boolean': push(resolved ? 'true' : 'false'); return;
      case 'bigint': throw new TypeError('Do not know how to serialize a BigInt');
      case 'object': break;
      default: throw new TypeError('Cannot serialize an undefined, function or symbol value');
    }
    if (ancestors.has(resolved)) throw new TypeError('Converting circular structure to JSON');
    ancestors.add(resolved);
    try {
      const indent = '  '.repeat(depth + 1), closing = '  '.repeat(depth);
      if (Array.isArray(resolved)) {
        if (!resolved.length) { push('[]'); return; }
        push('[\n');
        resolved.forEach((entry, i) => {
          if (i) push(',\n');
          push(indent);
          const child = resolve(entry, String(i));
          if (skippable(child)) push('null'); else write(child, depth + 1);
        });
        push(`\n${closing}]`);
        return;
      }
      const visible = Object.entries(resolved as Record<string, unknown>)
        .map(([name, entry]) => [name, resolve(entry, name)] as const)
        .filter(([, entry]) => !skippable(entry));
      if (!visible.length) { push('{}'); return; }
      push('{\n');
      visible.forEach(([name, entry], i) => {
        if (i) push(',\n');
        push(indent); push(JSON.stringify(name)); push(': ');
        write(entry, depth + 1);
      });
      push(`\n${closing}}`);
    } finally { ancestors.delete(resolved); }
  };
  const root = resolve(value, '');
  if (skippable(root)) throw new TypeError('Cannot serialize an undefined, function or symbol value');
  write(root, 0);
  return chunks.join('');
}
