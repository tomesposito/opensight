import { evaluatePlan, interactiveRequest, planVisual } from '@opensight/query-engine/browser';
import type { QueryRequest } from './api-client.js';
import { buildDistinctQuery, type AuthorRows } from './author-query.js';
import { visualDimensions, type AuthorVisual } from './authoring.js';
import sales from './sales.generated.json' with { type: 'json' };

export function executeFixtureQuery(request: QueryRequest): AuthorRows {
  try { return { rows: evaluatePlan(planVisual(interactiveRequest(request, sales.metadata)), sales.rows) }; }
  catch (e) { return { rows: null, message: e instanceof Error ? e.message : String(e) }; }
}

/** Keep the manual preview limits independent of any extra tooltip measures.
 *  buildAuthorQuery already validates facets, breakdowns and KPI bindings. */
export function supportsFixturePreview(visual: AuthorVisual): boolean {
  if (visual.smallMultiples?.length || visual.breakdowns?.length ||
      (visual.kind === 'kpi' && (visual.trendField || visual.targetField))) return true;
  return !visual.filters.length && visual.measures.length === 1 && visual.measures[0] === 'revenue'
    && visualDimensions(visual).length <= 1;
}

/** Use the same grouped category query as the live filter editor. */
export function fixtureCategoryValues(column: string): string[] {
  const { rows } = executeFixtureQuery(buildDistinctQuery(column, []));
  return (rows ?? []).flatMap(row => typeof row[column] === 'string' ? [row[column]] : []);
}
