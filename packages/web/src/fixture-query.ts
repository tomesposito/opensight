import { evaluatePlan, interactiveRequest, planVisual } from '@opensight/query-engine/browser';
import type { QueryRequest } from './api-client.js';
import { buildDistinctQuery, type AuthorRows } from './author-query.js';
import sales from './sales.generated.json' with { type: 'json' };

export function executeFixtureQuery(request: QueryRequest): AuthorRows {
  try { return { rows: evaluatePlan(planVisual(interactiveRequest(request, sales.metadata)), sales.rows) }; }
  catch (e) { return { rows: null, message: e instanceof Error ? e.message : String(e) }; }
}

/** Use the same grouped category query as the live filter editor. */
export function fixtureCategoryValues(column: string): string[] {
  const { rows } = executeFixtureQuery(buildDistinctQuery(column, []));
  return (rows ?? []).flatMap(row => typeof row[column] === 'string' ? [row[column]] : []);
}
