import { describeInterpretation, type Interpretation } from '@opensight/o-interpreter';
import type { AuthorDraft, AuthorVisual, Placement } from './authoring.js';
import type { OPlan, OPlanTile } from './api-client.js';
import { prepareOVisual, type PreparedOVisual } from './o-authoring.js';
import type { OStepPatch } from './OSteps.js';
export interface StagedTile extends OPlanTile { kept: boolean; interpretation?: Interpretation; prepared?: PreparedOVisual }
export interface StagedPlan { sheetTitle: string; tiles: StagedTile[]; delivered: number }
export function editOInterpretation(i: Interpretation, patch: OStepPatch): Interpretation {
  const next = { ...i, ...patch };
  next.explanation = describeInterpretation(next);
  const fieldsUsed = [...new Set([...(next.measure ? [next.measure] : []), ...next.dimensions, ...next.filters.map(f => f.field)])];
  next.grounding = { ...i.grounding, fieldsUsed, synonymsMatched: i.grounding.synonymsMatched.filter(s => fieldsUsed.includes(s.field)) };
  return next;
}
/** Rebuild in plan order after any edit; removed tiles cannot own helpers used by kept tiles. */
export function prepareOPlan(plan: OPlan | StagedPlan, draft: AuthorDraft): StagedPlan {
  const existing = [...draft.calculatedFields];
  const tiles = plan.tiles.map(tile => {
    const staged = tile as StagedTile, interpretation = staged.interpretation ?? tile.result?.interpretations[0];
    const next: StagedTile = { ...tile, kept: staged.kept ?? true, interpretation, prepared: undefined };
    if (!interpretation) return next;
    try {
      next.prepared = prepareOVisual(interpretation, existing, draft.dataset);
      if (next.kept) existing.push(...next.prepared.calculatedFields);
      next.status = 'ok'; delete next.code; delete next.message;
    } catch (e) { next.status = 'failed'; next.code = 'O_PREPARATION_FAILED'; next.message = e instanceof Error ? e.message : String(e); }
    return next;
  });
  return { ...plan, tiles };
}
/** Stable class order (KPIs, charts, tables), packed greedily into 12-wide rows
 * (#486): a KPI sits beside the first chart instead of alone on a mostly empty
 * row, and the last chart in a row widens to fill any unused width, so no row
 * ends in an orphaned half row. Row height is the tallest tile in the row;
 * placements stay monotonic in plan order, which is the reading order. */
export function packOTiles(visuals: readonly Pick<AuthorVisual, 'id' | 'kind'>[], bottom = 0, leadId?: string): Placement[] {
  const size = (kind: string) => kind === 'kpi' ? { w: 3, h: 4 } : kind === 'table' ? { w: 12, h: 8 } : { w: 6, h: 8 };
  // A build-around proposal leads with its reviewed chart (#485): it stays first
  // and the complementary tiles pack after it in class order.
  const lead = leadId ? visuals.find(v => v.id === leadId) : undefined;
  const rest = lead ? visuals.filter(v => v !== lead) : visuals;
  const ordered = [...(lead ? [lead] : []), ...[['kpi'], ['bar', 'line', 'pie'], ['table']].flatMap(kinds => rest.filter(v => kinds.includes(v.kind)))];
  const rows: (typeof ordered)[] = [];
  let row: typeof ordered = [], used = 0;
  for (const v of ordered) {
    const { w } = size(v.kind);
    if (used && used + w > 12) { rows.push(row); row = []; used = 0; }
    row.push(v); used += w;
  }
  if (row.length) rows.push(row);
  const result: Placement[] = [];
  let y = bottom;
  for (const r of rows) {
    let x = 0;
    const rowHeight = Math.max(...r.map(v => size(v.kind).h));
    r.forEach((v, index) => {
      const s = size(v.kind);
      const w = index === r.length - 1 && v.kind !== 'kpi' && v.kind !== 'table' ? 12 - x : s.w;
      result.push({ i: v.id, x, y, w, h: s.h });
      x += w;
    });
    y += rowHeight;
  }
  return result;
}
export function oPlanItems(plan: StagedPlan, draft: AuthorDraft, bottom = 0, leadFirst = false) {
  const ready = prepareOPlan(plan, draft).tiles.flatMap((tile, index) => tile.kept && tile.status === 'ok' && tile.prepared ? [{ ...tile.prepared, visual: { ...tile.prepared.visual, id: `o-plan-${index}` } }] : []);
  const placements = packOTiles(ready.map(p => p.visual), bottom, leadFirst ? ready[0]?.visual.id : undefined);
  return ready.map(p => ({ ...p, placement: placements.find(l => l.i === p.visual.id)! }));
}
