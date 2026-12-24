import type { Row } from './model.js';

export interface MemberValue { member: string; value: number }
export interface Comparison { a: MemberValue; b: MemberValue; difference: number }
interface MonthlyDifference { period: string; aValue: number; bValue: number; difference: number }
type Problem = { problem: 'FOLLOWUP_MEMBER_MISSING' | 'FOLLOWUP_INCOMPLETE' };
const incomplete: Problem = { problem: 'FOLLOWUP_INCOMPLETE' };

/** One row per member. A missing SUM (including SQL NULL) is not a zero. */
export function extractMembers(rows: readonly Row[], dimension: string, valueKey: string): MemberValue[] | Problem {
  const members = new Map<string, number>();
  for (const row of rows) {
    const member = row[dimension], value = row[valueKey];
    if (typeof member !== 'string' || !member.trim() || members.has(member)
      || typeof value !== 'number' || !Number.isFinite(value)) return incomplete;
    members.set(member, value);
  }
  return Array.from(members, ([member, value]) => ({ member, value }));
}

export function compareMembers(values: readonly MemberValue[] | Problem, a: string, b: string): Comparison | Problem {
  if ('problem' in values) return values;
  const first = values.find(v => v.member === a), second = values.find(v => v.member === b);
  if (!first || !second) return { problem: 'FOLLOWUP_MEMBER_MISSING' };
  const difference = first.value - second.value;
  if (a === b || !Number.isFinite(difference)) return incomplete;
  return { a: first, b: second, difference };
}

/** Check both sums as well as the gap. Dropping equal amounts from both sides
 * would otherwise leave a misleadingly correct difference. */
export function monthlyDifferences(rows: readonly Row[], dimension: string, periodKey: string,
  a: MemberValue, b: MemberValue, valueKey = 'value',
): { periods: MonthlyDifference[]; total: number; reconciles: boolean } | Problem {
  if (!rows.length) return incomplete;
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const period = row[periodKey];
    if (typeof period !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) return incomplete;
    const group = groups.get(period);
    if (group) group.push(row);
    else groups.set(period, [row]);
  }
  const periods: MonthlyDifference[] = [];
  let total = 0, aTotal = 0, bTotal = 0;
  for (const period of [...groups.keys()].sort()) {
    const values = extractMembers(groups.get(period)!, dimension, valueKey);
    const pair = compareMembers(values, a.member, b.member);
    if ('problem' in pair) return incomplete;
    periods.push({ period, aValue: pair.a.value, bValue: pair.b.value, difference: pair.difference });
    total += pair.difference;
    aTotal += pair.a.value;
    bTotal += pair.b.value;
  }
  if (!Number.isFinite(total)) return incomplete;
  // Monthly sums and grouped totals come from separate query rows, so the same
  // decimal amounts accumulate different float rounding (0.10 + 0.20 !== 0.3).
  // Reconcile within rounding noise scaled to the magnitudes involved; a real
  // change (a cent or more on currency-shaped data) is far outside it.
  const close = (x: number, y: number) =>
    Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(x), Math.abs(y));
  return { periods, total, reconciles: close(total, a.value - b.value) && close(aTotal, a.value) && close(bTotal, b.value) };
}
