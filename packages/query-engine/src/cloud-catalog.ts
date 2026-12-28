export type CatalogPhase = 'test' | 'databases' | 'schemas' | 'tables';
export interface CatalogResult {
  items: { name: string; kind?: 'table' | 'view' }[];
  truncated: boolean;
}
export const catalogLimit = 200;

/** Copy only own, bounded string fields. A request cannot supply an SDK or HTTP option. */
export function personalFields(value: unknown, fields: string[], invalid: () => never, optional: string[] = []) {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
      || Object.keys(value).some(k => !fields.includes(k) && !optional.includes(k))) return invalid();
  const out: Record<string, string> = Object.create(null);
  for (const key of [...fields, ...optional]) {
    if (!Object.hasOwn(value, key) && optional.includes(key)) continue;
    const field = Object.getOwnPropertyDescriptor(value, key)?.value;
    if (typeof field !== 'string' || !field || field.length > 8192 || field.trim() !== field || /[\x00-\x1f\x7f]/.test(field)) return invalid();
    out[key] = field;
  }
  return out;
}
