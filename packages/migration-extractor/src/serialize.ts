/** Byte-capped pretty JSON serialization (#438).
 *
 * The output is byte-identical to `JSON.stringify(value, null, 2)` — same
 * key order, same escaping, same handling of `toJSON`, undefined object
 * properties (skipped), undefined or missing array entries (`null`),
 * non-finite numbers (`null`), circular structures and BigInt (TypeError)
 * — but the text is accumulated in chunks and its UTF-8 byte count is
 * checked as it grows. The moment the count passes the caller's cap the
 * serializer throws `SERIALIZE_BYTE_LIMIT` instead of finishing the value,
 * so a caller enforcing a size limit never materializes a string (or,
 * later, a Buffer) larger than the cap plus one small chunk: string values
 * are escaped and emitted in slices, never as one whole-string chunk.
 * Measurement and the file writer share this one serializer so the bytes
 * counted are always the bytes written.
 *
 * `lineExtraBytes` additionally charges that many bytes per output line
 * (the first line included) as serialization proceeds — a member nested in
 * the bundle envelope is indented four spaces per line, and charging the
 * indentation during serialization keeps the cap honest for the written
 * representation, not just the standalone one. */
export const SERIALIZE_BYTE_LIMIT = 'SERIALIZE_BYTE_LIMIT';

/** One `JSON.stringify` property step: consult `toJSON` (with the property
 * key, `''` at the root; primitives that can carry one — string, bigint —
 * included), then unwrap boxed primitives. */
function resolve(raw: unknown, key: string): unknown {
  let current = raw;
  if (current && (typeof current === 'object' || typeof current === 'function') || typeof current === 'string' || typeof current === 'bigint') {
    const toJSON = (current as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') current = (toJSON as (k: string) => unknown).call(current as object, key);
  }
  if (current instanceof Number || current instanceof String || current instanceof Boolean || current instanceof BigInt) current = current.valueOf();
  return current;
}
const skippable = (value: unknown): boolean => value === undefined || typeof value === 'function' || typeof value === 'symbol';
const STRING_SLICE = 4096;

export function serializePrettyCapped(value: unknown, capBytes: number, lineExtraBytes = 0): string {
  const chunks: string[] = [];
  let bytes = lineExtraBytes; // The first line carries the indentation too.
  const push = (chunk: string): void => {
    if (!chunk) return;
    let newlines = 0;
    for (let i = chunk.indexOf('\n'); i !== -1; i = chunk.indexOf('\n', i + 1)) newlines++;
    bytes += Buffer.byteLength(chunk) + lineExtraBytes * newlines;
    if (bytes > capBytes) throw new Error(SERIALIZE_BYTE_LIMIT);
    chunks.push(chunk);
  };
  /** Escape a string in slices so one huge string cannot allocate an
   * escaped form far past the cap before the count is checked. Slice
   * boundaries never split a surrogate pair: `JSON.stringify` escapes a
   * lone surrogate but emits a pair as the raw character. */
  const serializeString = (text: string): void => {
    if (text.length <= STRING_SLICE) { push(JSON.stringify(text)); return; }
    // Escape slice by slice, emitting one opening quote, the escaped
    // interiors joined seamlessly, and one closing quote.
    let first = true;
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + STRING_SLICE, text.length);
      if (end < text.length) {
        const last = text.charCodeAt(end - 1);
        if (last >= 0xd800 && last <= 0xdbff) end++;
      }
      const escaped = JSON.stringify(text.slice(start, end));
      push(first ? escaped.slice(0, -1) : escaped.slice(1, -1));
      first = false;
      start = end;
    }
    push('"');
  };
  const ancestors = new Set<object>();
  const write = (resolved: unknown, depth: number): void => {
    if (resolved === null) { push('null'); return; }
    switch (typeof resolved) {
      case 'string': serializeString(resolved); return;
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
        // Index loop, not forEach: holes serialize as `null`, like
        // JSON.stringify, instead of being skipped.
        for (let i = 0; i < resolved.length; i++) {
          if (i) push(',\n');
          push(indent);
          const child = resolve(resolved[i], String(i));
          if (skippable(child)) push('null'); else write(child, depth + 1);
        }
        push(`\n${closing}]`);
        return;
      }
      // Entries resolve and write one at a time, in key order, exactly as
      // JSON.stringify visits them: a later sibling is not even read until
      // every earlier sibling has been emitted (or the cap has thrown).
      let written = 0;
      for (const [name, entry] of Object.entries(resolved as Record<string, unknown>)) {
        const child = resolve(entry, name);
        if (skippable(child)) continue;
        push(written ? ',\n' : '{\n');
        push(indent); serializeString(name); push(': ');
        write(child, depth + 1);
        written++;
      }
      if (!written) { push('{}'); return; }
      push(`\n${closing}}`);
    } finally { ancestors.delete(resolved); }
  };
  const root = resolve(value, '');
  if (skippable(root)) throw new TypeError('Cannot serialize an undefined, function or symbol value');
  write(root, 0);
  return chunks.join('');
}
