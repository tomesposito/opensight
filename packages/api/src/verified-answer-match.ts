import { placeholder, validVerifiedQueryTemplate, type VerifiedAnswerInput } from './verified-answer-model.js';

const normalize = (text: string) => text.trim().replace(/\s+/g, ' ');

/** Scan literal delimiters from left to right. Never turn a template into a
 * chain of backtracking wildcards. Keep the caller's case for filter values. */
export function matchVerifiedAnswer({ questionPattern, vettedQuery }: VerifiedAnswerInput, question: string): string | undefined {
  if (!validVerifiedQueryTemplate(vettedQuery)) return undefined;
  const input = normalize(question), [prefix, ...parts] = normalize(questionPattern).split(placeholder);
  const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!parts.length) return prefix!.toLowerCase() === input.toLowerCase() ? vettedQuery : undefined;
  if (!new RegExp('^' + literal(prefix!), 'iu').test(input)) return undefined;
  const values = new Map<string, string>();
  let start = prefix!.length;
  for (let i = 0; i < parts.length; i += 2) {
    const name = parts[i]!, delimiter = parts[i + 1]!;
    const next = new RegExp(literal(delimiter) + (i + 2 === parts.length ? '$' : ''), 'giu');
    // Require at least one non-space code point before the next literal.
    const first = start + (input[start] === ' ' ? 1 : 0);
    if (first >= input.length) return undefined;
    next.lastIndex = first + (input.codePointAt(first)! > 0xffff ? 2 : 1);
    const match = next.exec(input);
    if (!match) return undefined;
    const value = input.slice(start, match.index).trim(), previous = values.get(name);
    // The interpreter has no escape for a double quote inside a literal.
    if (value.includes('"')) return undefined;
    if (previous !== undefined && previous.toLowerCase() !== value.toLowerCase()) return undefined;
    values.set(name, previous ?? value);
    start = next.lastIndex;
  }
  return vettedQuery.replace(placeholder, (_, name: string) => values.get(name)!);
}
