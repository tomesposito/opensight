import { MetadataError } from './metadata-db.js';
import { identifier, object } from './metadata-resources.js';

export interface VerifiedAnswerInput { questionPattern: string; vettedQuery: string }
export interface VerifiedAnswer extends VerifiedAnswerInput {
  id: string; datasetId: string; owner: string; version: number;
  lastVerifiedAt: string; createdAt: string; updatedAt: string;
}
export const maxVerifiedAnswers = 100;
export const placeholder = /\{([A-Za-z_][A-Za-z0-9_]{0,63})\}/g;
const quotedPlaceholder = new RegExp(`^"${placeholder.source}"$`);

/** Scan whole literals in order. A single-quoted string must never swallow
 * the double quotes that are supposed to delimit a parameter. */
export function validVerifiedQueryTemplate(query: string): boolean {
  for (const [token] of query.matchAll(/"[^"]*"|'[^'"]*'|["'{}]/g)) {
    if (token.length === 1) return false; // Stray quote or bare brace.
    if (/[{}]/.test(token) && !quotedPlaceholder.test(token)) return false;
  }
  return true;
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000 || value.includes('\0')) {
    throw new MetadataError('VERIFIED_ANSWER_TEXT_INVALID', 400);
  }
  return value;
}
function names(template: string) {
  const found = [...template.matchAll(placeholder)].map(m => m[1]!);
  if (found.length > 20 || /[{}]/.test(template.replace(placeholder, ''))) throw new MetadataError('VERIFIED_ANSWER_PLACEHOLDER_INVALID', 400);
  return new Set(found);
}
// Keep older entries readable so owners can repair or delete unsafe queries.
function readDefinition(raw: unknown): VerifiedAnswerInput {
  const body = object(raw, ['questionPattern', 'vettedQuery']);
  const questionPattern = text(body.questionPattern), vettedQuery = text(body.vettedQuery);
  const pattern = names(questionPattern), query = names(vettedQuery);
  if (pattern.size !== query.size || [...pattern].some(name => !query.has(name))) throw new MetadataError('VERIFIED_ANSWER_PLACEHOLDER_MISMATCH', 400);
  return { questionPattern, vettedQuery };
}
export function verifiedAnswerInput(raw: unknown): VerifiedAnswerInput {
  const input = readDefinition(raw);
  if (!validVerifiedQueryTemplate(input.vettedQuery)) throw new MetadataError('VERIFIED_ANSWER_PLACEHOLDER_INVALID', 400);
  return input;
}

function invalid(): never { throw new MetadataError('VERIFIED_ANSWER_REGISTRY_INVALID', 400); }
function timestamp(value: unknown) {
  if (typeof value !== 'string' || new Date(value).toJSON() !== value) invalid();
  return value;
}
/** Each registry is stored in creation order, including entries created in the same millisecond. */
export function verifiedAnswerRegistry(raw: unknown, datasetId: string): VerifiedAnswer[] {
  const { entries } = object(raw, ['entries']);
  if (!Array.isArray(entries) || entries.length > maxVerifiedAnswers) invalid();
  const ids = new Set<string>();
  return entries.map((entry: unknown) => {
    const { id: key, owner, version, createdAt: created, updatedAt: updated, lastVerifiedAt, datasetId: storedId, ...input } = object(entry);
    const id = identifier(key), createdAt = timestamp(created), updatedAt = timestamp(updated);
    if (storedId !== datasetId || ids.has(id) || !Number.isSafeInteger(version) || Number(version) < 1
      || updatedAt < createdAt || lastVerifiedAt !== updatedAt) invalid();
    ids.add(id);
    return { ...readDefinition(input), id, datasetId, owner: identifier(owner), version: Number(version),
      createdAt, updatedAt, lastVerifiedAt };
  });
}
