import { validatePrepPipeline, type PrepInput, type PrepPipeline } from '@opensight/bundle-parser/prep';
import { definitionMetricColumns, parseMetricReference } from '@opensight/query-engine';
import { projectDefinition, type AnalysisSchema } from '@opensight/web/analysis';
import type { AnalysisRecord } from './analysis-model.js';
import type { DashboardVersion } from './dashboard-model.js';
import { MetadataError } from './metadata-db.js';

/** Recipes have no durable revision history. Retain only the reviewed pipelines,
 * never materializations, execution settings, source policies or credentials. */
export interface RecipeRevision { id: string; version: number; pipeline: PrepPipeline }
interface MetricRevision { identifier: string; column: string; version: number }
export interface DashboardPins { mode: 'pinned'; recipes: RecipeRevision[]; metrics: MetricRevision[] }
export type DashboardRevisions = DashboardPins | { mode: 'latest' };

export function missingRevision(): never { throw new MetadataError('DASHBOARD_REVISION_UNAVAILABLE', 409); }

/** Only the absence of the entire record denotes a pre-pinning publication. */
export function revisionMode(v: DashboardVersion) {
  if (v.revisions === undefined) return 'legacy-unpinned';
  if (v.revisions?.mode === 'latest' || v.revisions?.mode === 'pinned') return v.revisions.mode;
  return missingRevision();
}

/** Include unused branches and cross-dataset joins, but not intra-pipeline step references. */
export const prepInputs = (p: PrepPipeline): PrepInput[] => [p.input, ...p.steps.flatMap(s => s.kind === 'append' ? [s.config.source] : s.kind === 'join' && !(typeof s.config.source !== 'string' && 'step' in s.config.source) ? [s.config.source as PrepInput] : [])];

export function recipeRevision(pins: DashboardPins, id: string) {
  return pins.recipes.find(r => r?.id === id) ?? missingRevision();
}

/** Use the same schema resolutions as validation, including explicit @vN references. */
export function pinDefinitions(source: AnalysisRecord, schemas: ReadonlyMap<string, AnalysisSchema>, recipes: Map<string, RecipeRevision>): DashboardPins {
  const metrics: MetricRevision[] = [];
  for (const [identifier, columns] of definitionMetricColumns(projectDefinition(source.definition))) {
    for (const column of new Set(columns)) {
      const ref = parseMetricReference(column)!;
      const version = ref.version ?? schemas.get(identifier)?.metrics?.metrics.find(m => m.id === ref.id)?.version ?? missingRevision();
      metrics.push({ identifier, column, version });
    }
  }
  return { mode: 'pinned', recipes: [...recipes.values()], metrics };
}

/** Check completeness on storage admission and reads. A damaged pin must never
 * turn into a lookup of today's recipe or metric, even for an unused branch. */
export function validateRevisions(v: DashboardVersion): void {
  if (revisionMode(v) !== 'pinned') return;
  const pins = v.revisions as DashboardPins;
  const valid = (n: number) => Number.isSafeInteger(n) && n > 0;
  if (!Array.isArray(pins.recipes) || !Array.isArray(pins.metrics)) missingRevision();
  const pending = new Set(Object.values(v.datasetBindings).filter(b => b.kind === 'prepared-dataset').map(b => b.id));
  for (const id of pending) {
    const recipe = recipeRevision(pins, id);
    if (!valid(recipe.version)) missingRevision();
    let pipeline: PrepPipeline;
    try { pipeline = validatePrepPipeline(recipe.pipeline); } catch { missingRevision(); }
    for (const input of prepInputs(pipeline)) if (typeof input !== 'string') pending.add(input.dataset);
  }
  if (pending.size !== pins.recipes.length) missingRevision();
  let count = 0;
  for (const [identifier, columns] of definitionMetricColumns(v.wireDefinition)) {
    for (const column of new Set(columns)) {
      const pin = pins.metrics.find(m => m?.identifier === identifier && m.column === column);
      const explicit = parseMetricReference(column)!.version;
      if (!pin || !valid(pin.version) || explicit !== undefined && explicit !== pin.version) missingRevision();
      count++;
    }
  }
  if (count !== pins.metrics.length) missingRevision();
}
