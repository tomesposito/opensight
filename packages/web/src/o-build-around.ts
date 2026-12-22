import { describeInterpretation, datetime, type Interpretation } from '@opensight/o-interpreter';
import { datasetFields, type AuthorDraft } from './authoring.js';
import { prepareOPlan, type StagedPlan } from './o-dashboard.js';

export type BuildAroundKind = 'total' | 'trend' | 'breakdown';
export interface BuildAroundOmission { kind: BuildAroundKind; reason: string }
export interface BuildAroundCandidate { kind: BuildAroundKind; interpretation: Interpretation; warnings: string[] }
/** A build-around proposal: tile 0 is always the reviewed chart, the rest are
 * complementary views derived from its (possibly hand-edited) interpretation. */
export interface BuildAroundProposal { plan: StagedPlan; omissions: BuildAroundOmission[]; warnings: string[]; maxAdditionalCredits: number }

/** Analytical identity only: a different visual type over the same grouping,
 * aggregation, filters and Top N is the same view, not a complementary one. */
const sameView = (a: Interpretation, b: Interpretation) =>
  a.measure === b.measure && a.aggregation === b.aggregation && a.granularity === b.granularity
  && JSON.stringify(a.dimensions) === JSON.stringify(b.dimensions)
  && JSON.stringify(a.filters) === JSON.stringify(b.filters) && a.topN === b.topN;

function candidate(base: Interpretation, patch: Partial<Interpretation>): Interpretation {
  const next: Interpretation = { ...base, ...patch, filters: base.filters.map(f => ({ ...f })) };
  next.explanation = describeInterpretation(next);
  const fieldsUsed = [...new Set([...(next.measure ? [next.measure] : []), ...next.dimensions, ...next.filters.map(f => f.field)])];
  next.grounding = { ...base.grounding, fieldsUsed, synonymsMatched: base.grounding.synonymsMatched.filter(s => fieldsUsed.includes(s.field)) };
  return next;
}

function warningsFor(base: Interpretation, view: Interpretation, fields: readonly { name: string }[]): string[] {
  const warnings: string[] = [];
  for (const f of base.filters) {
    if (!fields.some(x => x.name === f.field)) warnings.push(`Filter on ${f.field} is not in the current dataset, so this view cannot be built until that filter is removed.`);
    else if (f.operator === 'equals' && view.dimensions.includes(f.field)) warnings.push(`A filter pins ${f.field} to ${f.value}, so the breakdown by ${f.field} would show a single member.`);
  }
  // Complementary views cannot keep a Top N that belongs to the reviewed
  // grouping; say so before committing instead of silently broadening scope.
  if (base.topN !== null && view.topN !== base.topN) warnings.push(`The reviewed chart is limited to the top ${base.topN}; this view covers every member, not just the top ${base.topN}.`);
  return [...new Set(warnings)];
}

/** Pure proposal builder (#485). Complementary views only: the reviewed chart's
 * total, its monthly trend, and a breakdown by the first other categorical field.
 * Anything the schema cannot support is omitted with a reason — never invented,
 * never silently broadened. Definitions (measure, aggregation, filters) are the
 * reviewed interpretation's own, so a hand edit is honored exactly. */
export function proposeBuildAround(base: Interpretation, draft: AuthorDraft): { candidates: BuildAroundCandidate[]; omissions: BuildAroundOmission[] } {
  // Calculated fields are buildable fields too: a filter on one is not missing.
  const fields = [...datasetFields(draft.dataset), ...draft.calculatedFields.map(c => ({ name: c.name, type: c.role === 'measure' ? 'DECIMAL' : 'STRING' }))];
  const omissions: BuildAroundOmission[] = [], candidates: BuildAroundCandidate[] = [];
  const add = (kind: BuildAroundKind, view: Interpretation) => {
    if (sameView(view, base)) { omissions.push({ kind, reason: 'Same as the reviewed chart, so it is not proposed again.' }); return; }
    candidates.push({ kind, interpretation: view, warnings: warningsFor(base, view, fields) });
  };
  add('total', candidate(base, { dimensions: [], granularity: null, topN: null, suggestedVisualType: 'kpi' }));
  const dateField = fields.find(f => datetime({ name: f.name, type: f.type }));
  if (!dateField) omissions.push({ kind: 'trend', reason: 'No date field in the dataset, so a monthly trend is not supported.' });
  else add('trend', candidate(base, { dimensions: [dateField.name], granularity: 'MONTH', topN: null, suggestedVisualType: 'line' }));
  const category = fields.find(f => f.type.toUpperCase() === 'STRING' && f.name !== base.measure && !base.dimensions.includes(f.name));
  if (!category) omissions.push({ kind: 'breakdown', reason: 'No other categorical field in the dataset, so another breakdown is not supported.' });
  else add('breakdown', candidate(base, { dimensions: [category.name], granularity: null, topN: null, suggestedVisualType: 'bar' }));
  return { candidates, omissions };
}

/** Stage the full proposal through the #196 plan machinery: tile 0 is the
 * reviewed chart (kept, locked by the component), then each candidate.
 * Preparation failures stay explicit per tile — a partial proposal still
 * commits its healthy tiles. Cost is 0: proposals are derived locally from
 * the reviewed answer, no AI generation runs. */
export function buildAroundPlan(base: Interpretation, draft: AuthorDraft): BuildAroundProposal {
  const { candidates, omissions } = proposeBuildAround(base, draft);
  const tiles = [base, ...candidates.map(c => c.interpretation)].map(interpretation => ({
    question: describeInterpretation(interpretation), status: 'ok' as const, interpretation,
  }));
  const plan = prepareOPlan({ sheetTitle: `${base.measure ?? 'Rows'} around: ${base.explanation.replace(/^Showing /, '').replace(/\.$/, '')}`, delivered: tiles.length, tiles }, draft);
  const warnings = [...new Set(candidates.flatMap(c => c.warnings))];
  return { plan, omissions, warnings, maxAdditionalCredits: 0 };
}
