import type { Interpretation } from '@opensight/o-interpreter';
export interface OProvenance { question: string; interpretation: Interpretation }
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(n => typeof n === 'string');
/** Metadata is structurally validated, independent of the current dataset (remaps retain it). */
export function validOProvenance(value: unknown): value is OProvenance {
  if (!object(value) || !keys(value, ['question', 'interpretation']) || typeof value.question !== 'string' || !value.question.trim() || value.question.length > 2000) return false;
  const i = value.interpretation;
  if (!object(i) || !keys(i, ['measure', 'aggregation', 'dimensions', 'filters', 'granularity', 'topN', 'suggestedVisualType', 'confidence', 'explanation', 'grounding'])) return false;
  if (!(i.measure === null || typeof i.measure === 'string' && !!i.measure.trim()) || !['SUM', 'AVG', 'COUNT', 'MIN', 'MAX', 'DISTINCT_COUNT'].includes(String(i.aggregation)) || !strings(i.dimensions) || !Array.isArray(i.filters)) return false;
  if (!i.filters.every(f => object(f) && keys(f, ['field', 'operator', 'value']) && typeof f.field === 'string' && ['equals', 'year'].includes(String(f.operator)) && (typeof f.value === 'string' || typeof f.value === 'number' && Number.isFinite(f.value)))) return false;
  if (!(i.granularity === null || ['YEAR', 'QUARTER', 'MONTH', 'DAY'].includes(String(i.granularity))) || !(i.topN === null || Number.isSafeInteger(i.topN) && Number(i.topN) > 0 && Number(i.topN) <= 10000) || !['bar', 'line', 'pie', 'table', 'kpi'].includes(String(i.suggestedVisualType)) || typeof i.confidence !== 'number' || !Number.isFinite(i.confidence) || i.confidence < 0 || i.confidence > 1 || typeof i.explanation !== 'string') return false;
  const g = i.grounding;
  return object(g) && keys(g, ['fieldsUsed', 'synonymsMatched', 'unmatchedTerms', 'metricsUsed']) && strings(g.fieldsUsed) && strings(g.unmatchedTerms) && Array.isArray(g.synonymsMatched) && g.synonymsMatched.every(s => object(s) && keys(s, ['term', 'field']) && typeof s.term === 'string' && typeof s.field === 'string') && (g.metricsUsed === undefined || Array.isArray(g.metricsUsed) && g.metricsUsed.every(m => object(m) && keys(m, ['id', 'name', 'version']) && typeof m.id === 'string' && typeof m.name === 'string' && Number.isSafeInteger(m.version) && Number(m.version) > 0));
}
const humanizeField = (name: string) => name.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** Short display label for the measure itself ("revenue", "rows" for a row count).
 * Presentation only: field identifiers, formulas and provenance never change. */
export const oMeasureLabel = (i: Interpretation) => i.measure === null ? 'rows' : humanizeField(i.measure);
/** Capitalized measure label for series/legend display ("Revenue"), so a chart
 * never exposes the internal "O sum revenue" helper field name (#486). */
export const oMeasureDisplayName = (i: Interpretation) => capitalize(oMeasureLabel(i));
const GRAIN_TITLES: Record<string, string> = { YEAR: 'Yearly', QUARTER: 'Quarterly', MONTH: 'Monthly', DAY: 'Daily' };
/** The pre-#486 title form (the full explanation). Kept so a revision can still
 * tell an untouched auto-generated title on an older sheet from a user-edited
 * one: a legacy auto title advances to the new short title, a custom one stays. */
export const oLegacyTitle = (i: Interpretation) => i.explanation.replace(/^Showing /, '').replace(/\.$/, '');
/** Short, editable sheet title for a generated visual (#486): "Total revenue",
 * "Monthly revenue", "Revenue by region". The full calculation stays in the
 * interpretation's explanation, which the inspectable details keep showing.
 * Currency is never inferred from a field name. */
export function oTitle(i: Interpretation): string {
  const label = oMeasureLabel(i);
  // Non-SUM aggregations stay visible in the title; SUM is the plain reading.
  const aggWord = ({ SUM: '', AVG: 'average', COUNT: i.measure === null ? '' : 'count of', MIN: 'lowest', MAX: 'highest', DISTINCT_COUNT: 'distinct' })[i.aggregation];
  let title: string;
  if (!i.dimensions.length) {
    title = i.aggregation === 'SUM' ? `Total ${label}` : i.aggregation === 'COUNT' && i.measure === null ? 'Total rows' : `${capitalize(aggWord)} ${label}`;
  } else if (i.dimensions.length === 1 && i.granularity) {
    title = `${GRAIN_TITLES[i.granularity]}${aggWord ? ` ${aggWord}` : ''} ${label}`;
  } else {
    const head = aggWord === 'count of' ? `Count of ${label}` : aggWord ? `${capitalize(aggWord)} ${label}` : capitalize(label);
    title = `${head} by ${i.dimensions.map(humanizeField).join(' and ')}`;
  }
  return i.topN === null ? title : `Top ${i.topN} ${title.charAt(0).toLowerCase() + title.slice(1)}`;
}
/** Canonical seed describes the final edited steps, so a later follow-up cannot revert them. */
export function oQuestion(i: Interpretation): string {
  const quote = (s: string) => s.includes('"') ? `'${s}'` : `"${s}"`;
  return `${i.aggregation === 'DISTINCT_COUNT' ? '' : i.aggregation.toLowerCase() + ' '}${i.measure === null ? 'rows' : quote(i.measure)}${i.dimensions.length ? ' by ' + i.dimensions.map(quote).join(' and ') : ''}${i.granularity ? ' per ' + i.granularity.toLowerCase() : ''}${i.filters.map(f => f.operator === 'year' ? ` in ${f.value}` : ` where ${quote(f.field)} is ${typeof f.value === 'number' ? f.value : quote(f.value)}`).join('')}${i.topN ? ' top ' + i.topN : ''}${i.suggestedVisualType === 'kpi' ? '' : ' ' + i.suggestedVisualType}`;
}
