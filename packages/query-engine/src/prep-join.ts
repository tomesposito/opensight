import type { PrepColumn, PrepJoinKey } from '@opensight/bundle-parser/prep';

/** Metadata hints only: callers must ask the author to confirm each key.
 * Case-insensitive whole names match; similar names and coercible types do not.
 * Ambiguous names on either side are deliberately excluded. */
export function suggestPrepJoinKeys(left: readonly PrepColumn[], right: readonly PrepColumn[]): PrepJoinKey[] {
  return left.flatMap(column => {
    const name = column.name.toLowerCase();
    const matches = right.filter(c => c.name.toLowerCase() === name);
    return left.filter(c => c.name.toLowerCase() === name).length === 1 && matches.length === 1 && matches[0]!.type === column.type
      ? [{ left: column.name, right: matches[0]!.name }] : [];
  });
}
