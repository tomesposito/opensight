import { kpiTargetFieldId, dataFields, serializeVisual, visualDimensions } from './authoring.js';
import type { AuthorVisual, AuthorDataset, CalculatedField } from './authoring.js';
import { buildAuthorQuery } from './author-query.js';
import { executeFixtureQuery, supportsFixturePreview } from './fixture-query.js';
import { topBottomMoversTimeColumn } from './insight-configuration.js';
import { FACETED_KINDS } from './facet-layout.js';
import type { FixtureVisual } from './model.js';

export function buildAuthorPreview(visual: AuthorVisual): FixtureVisual {
  const request = buildAuthorQuery(visual);
  const rows = request && supportsFixturePreview(visual) ? executeFixtureQuery(request).rows : null;
  return { ...buildAuthorVisual(visual), rows };
}

/** A row-free definition shared by the fixture and live previews. */
export function buildAuthorVisual(visual: AuthorVisual, calculations: readonly CalculatedField[] = [], dataset?: AuthorDataset): FixtureVisual {
  return {
    source: 'bundle', definition: serializeVisual(visual, false, calculations, dataset), rows: null,
    ...(dataset?.metrics ? { metrics: dataset.metrics } : {}),
    // Thread interaction actions so view-mode surfaces can offer them; absent stays absent.
    ...(visual.filterActions?.length ? { filterActions: [...visual.filterActions] } : {}),
    ...(visual.urlActions?.length ? { urlActions: [...visual.urlActions] } : {}),
    ...(visual.navigationActions?.length ? { navigationActions: [...visual.navigationActions] } : {}),
    bindings: { ...(visual.kind === 'kpi' && visual.targetField ? { [kpiTargetFieldId(visual)!]: kpiTargetFieldId(visual)! } : {}), ...Object.fromEntries([...visualDimensions(visual), ...((() => { try { const t = visual.kind === 'insight' && visual.insightConfiguration ? topBottomMoversTimeColumn(visual.insightConfiguration) : undefined; return t && !visualDimensions(visual).includes(t) ? [t] : []; } catch { return []; } })()), ...(FACETED_KINDS.includes(visual.kind) ? visual.smallMultiples ?? [] : []), ...(visual.kind === 'waterfall' ? visual.breakdowns ?? [] : [])].filter(name => dataFields(calculations, dataset).some(f => f.name === name && f.type === 'DATETIME')).map(name => [name, (visual.dateGrain ?? 'MONTH').toLowerCase()])) },
    placement: { column: 0, columns: 36, row: 0, rows: 6 },
    path: `author.${visual.id}`,
  };
}

export { fixtureCategoryValues } from './fixture-query.js';
