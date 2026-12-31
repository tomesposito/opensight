import { isDeepStrictEqual } from 'node:util';
import { prepInputs as references, recipeRevision, type DashboardPins, type RecipeRevision } from './dashboard-revisions.js';
import type { DashboardVersion } from './dashboard-model.js';
import { inputStamp, type DashboardUse } from './dashboard-inputs.js';
import { visualBindings } from './visual-bindings.js';
import { compilePrepJoinSample, PrepJoinBudget, PREP_JOIN_SAMPLE_LIMIT, type PrepJoinDiagnostics } from '@opensight/query-engine';
import { prepFail } from '@opensight/bundle-parser/prep';
import { tableDownload, tableDownloadFormat, type TableDownload } from './table-download.js';
import { storedFileKey } from './retained-generations.js';
import { storedMaterialization, storedFailure, storedStatus, storedCapacity } from './stored-tables.js';
import { lookupMetrics, metricQuery, metricDefinition } from './metric-consumption.js';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { containedWork, wireTable, type WireTable, type TableResult, type QueryResult } from './contained-work.js';
import { parseBundleResource, ValidationError, type BundleDataSet } from '@opensight/bundle-parser';
import { validatePrepPipeline, type PrepPipeline, type PrepColumn } from '@opensight/bundle-parser/prep';
import { compilePrep, planPreparedQuery, planPreparedVisual, type PrepDataset } from '@opensight/query-engine';
import { HostedData, type Admission } from './hosted-data.js';
import { claimedAppSession } from './embed-sessions.js';
import { checkPreparedTags, checkTagColumns, preparedTagConfiguration, preparedTags, type PreparedTags } from './prepared-tags.js';
import { object, identifier } from './metadata-resources.js';
import { type TenantContext, type Revisions } from './metadata.js';
import type { RetryCommit } from './retry-store.js';
import { MetadataError } from './metadata-db.js';
import { sourceError } from './source-schema.js';
import { BlazeTable, executionSettings, directSettings, type ExecutionSettings } from './blaze.js';
import { materializationReason } from './blaze-policy.js';
import { startQueryTimer, validateQuery, type QueryTiming } from './query.js';
import { recordQuery, type QueryWatch } from './query-watch.js';
import type { JobStore } from './job-store.js';

export type VisualPeriod = Parameters<typeof planPreparedVisual>[5];
interface GraphOptions {
  recipeOwner?: string; validate?: boolean; use?: DashboardUse; pins?: DashboardPins;
  // Only read surfaces supply a saved resource. Builds and previews must
  // continue to reject claimed sessions, even on a configured dataset.
  output?: BundleDataSet; storedColumns?: readonly PrepColumn[];
}
interface Graph { tags?: PreparedTags; pipeline: PrepPipeline; datasets: PrepDataset[]; leaves: Admission[]; revisions: Revisions; reason: string | null; modes: Map<string, { version: number; execution: ExecutionSettings }>; reader: boolean }
/** Owner-only authoring. Published recipes require reader-owned or explicitly granted inputs.
 * The complete graph is checked even when reading an owner's cached output. */
export class HostedPrep {
  downloadsEnabled = true;
  constructor(readonly data: HostedData, private readonly jobs?: JobStore, private readonly queryWatch?: QueryWatch) {}
  private key(context: TenantContext, id: string) { return { kind: 'prepared-dataset' as const, id: identifier(id), ownerId: context.userId }; }
  private cacheKey(context: TenantContext, id: string) { return storedFileKey(context, context.userId, id); }
  private async stored(context: TenantContext, id: string, recipeOwner?: string) {
    const r = recipeOwner === undefined ? await this.data.sources.metadata.get(context, this.key(context, id))
      : await this.data.sources.metadata.dashboardRecipe(context, recipeOwner, id);
    const resource = parseBundleResource(r.body.resource);
    if (resource.resourceType !== 'dataset' || !resource.opensightPrep) sourceError('INVALID_PREP_PIPELINE');
    return { resource, materialization: r.body.materialization === undefined ? undefined : storedMaterialization(r.body.materialization), version: r.version, execution: r.body.execution === undefined ? directSettings : executionSettings(r.body.execution) };
  }
  // A pinned version owns its pipelines. Current authoring caches (including
  // nested STORED generations) may have been built from different definitions.
  private async recipe(context: TenantContext, id: string, recipeOwner?: string, pins?: DashboardPins) {
    if (pins) {
      const revision = recipeRevision(pins, id);
      // Pin the transformations only. A claimed viewer must still satisfy
      // today's rules on the publisher's resource, including pinned children.
      const resource = claimedAppSession(context) ? (await this.stored(context, id, recipeOwner)).resource : undefined;
      return { ...revision, resource, execution: directSettings, materialization: undefined };
    }
    const stored = await this.stored(context, id, recipeOwner);
    return { ...stored, pipeline: stored.resource.opensightPrep! };
  }
  private async graph(context: TenantContext, id: string, pipeline: PrepPipeline, options: GraphOptions = {}): Promise<Graph> {
    const { recipeOwner, validate = true, use, pins, output, storedColumns } = options;
    const reader = recipeOwner !== undefined;
    const tags = output && preparedTags(context, output);
    const revisions = await this.data.sources.capability(context, reader ? 'view' : 'build');
    const datasets: PrepDataset[] = [], leaves: Admission[] = [], done = new Set<string>(), active = new Set<string>(), modes = new Map<string, { version: number; execution: ExecutionSettings }>();
    let steps = 0;
    const visit = async (key: string, p: PrepPipeline, depth: number, passThrough: boolean) => {
      if (active.has(key)) sourceError('INVALID_PREP_PIPELINE');
      if (depth > 16 || (steps += p.steps.length) > 500) sourceError('PREP_LIMIT_EXCEEDED');
      if (done.has(key)) return;
      active.add(key);
      for (const ref of references(p)) {
        if (typeof ref === 'string') {
          if (!leaves.some(a => a.source.id === ref)) leaves.push(await this.data.admit(context, ref, reader ? 'query' : 'prep', tags, use));
        } else {
          if (ref.dataset === id || active.has(ref.dataset)) sourceError('INVALID_PREP_PIPELINE');
          const stored = await this.recipe(context, ref.dataset, recipeOwner, pins), child = stored.pipeline;
          // A predicate on the final output cannot in general enforce a
          // child's policy across joins, renames or aggregates. Only an
          // unchanged chain with the same rules proves equivalence.
          const unchanged = passThrough && !p.steps.length;
          if (tags) {
            if (!stored.resource) sourceError('EMBED_TAG_CONFIGURATION_REQUIRED', 403);
            const nested = preparedTagConfiguration(stored.resource);
            if (nested && (!unchanged || !isDeepStrictEqual(tags.config, nested))) sourceError('EMBED_TAG_CONFIGURATION_REQUIRED', 403);
          }
          modes.set(ref.dataset, { version: stored.version, execution: stored.execution });
          if (!datasets.some(d => d.id === ref.dataset)) datasets.push({ id: ref.dataset, pipeline: child, ...(!reader && stored.execution.mode === 'STORED' && stored.materialization ? { materialized: { id: `stored_${datasets.length}`, table: `stored_${datasets.length}`, connectorId: 'file', columns: stored.materialization.columns, security: 'unrestricted' as const } } : {}) });
          await visit(ref.dataset, child, depth + 1, unchanged);
        }
      }
      active.delete(key); done.add(key);
    };
    await visit(id, pipeline, 0, true);
    const reason = materializationReason(id, [{ id, pipeline, mode: 'DIRECT_QUERY' }, ...datasets.map(d => ({ ...d, mode: modes.get(d.id)!.execution.mode }))]);
    const graph = { pipeline, datasets, leaves, revisions, reason, modes, reader, tags };
    // Validate every stage, including branches outside the selected output.
    const plan = validate ? this.plan(graph, id) : undefined;
    if (tags) graph.tags = checkPreparedTags(tags, storedColumns ?? (plan ?? this.plan(graph, id)).columns);
    await this.data.finish(context, leaves, revisions); return graph;
  }
  private readStored(context: TenantContext, id: string, consumed?: Map<string, string>) {
    return this.data.storedFiles.readCurrent(this.cacheKey(context, id), async () => {
      const value = (await this.stored(context, id)).materialization;
      // Capture the pointer selected under readCurrent's lease, not metadata
      // observed after the read: a refresh can replace it while we execute.
      if (value) consumed?.set(id, value.generation);
      return value;
    }, this.data.limits(context));
  }
  /** Execution stops at cached datasets. Descendants still participate in graph
   * policy/definition checks, but their current generations were not consumed. */
  private inputs(graph: Graph) {
    const sources = new Set<string>(), cached = new Set<string>(), visited = new Set<string>();
    const visit = (pipeline: PrepPipeline): void => {
      for (const ref of references(pipeline)) {
        if (typeof ref === 'string') { sources.add(ref); continue; }
        if (visited.has(ref.dataset)) continue;
        visited.add(ref.dataset);
        if (!graph.reader && graph.modes.get(ref.dataset)!.execution.mode !== 'DIRECT_QUERY') cached.add(ref.dataset);
        else visit(graph.datasets.find(d => d.id === ref.dataset)!.pipeline);
      }
    };
    visit(graph.pipeline); return { sources, cached };
  }
  private materializationStamp(id: string, version: number, graph: Graph, consumed: ReadonlyMap<string, string>): string {
    const dependencies = [...graph.modes].map(([childId, mode]) => [childId, mode.version, consumed.get(childId) ?? null]);
    return JSON.stringify([id, version, dependencies, graph.leaves.map(a => [a.source.id, a.source.version])]);
  }
  private async currentMaterializationStamp(context: TenantContext, id: string, version: number, graph: Graph): Promise<string> {
    const current = new Map<string, string>();
    for (const childId of this.inputs(graph).cached) if (graph.modes.get(childId)!.execution.mode === 'STORED') {
      const value = (await this.stored(context, childId)).materialization;
      if (value) current.set(childId, value.generation);
    }
    return this.materializationStamp(id, version, graph, current);
  }
  private async storedState(context: TenantContext, id: string, stored: Awaited<ReturnType<HostedPrep['stored']>>, graph: Graph) {
    const value = stored.materialization;
    if (value?.state === 'current' && value.stamp !== await this.currentMaterializationStamp(context, id, stored.version, graph)) {
      const stale = { ...value, state: 'stale' as const };
      try {
        // Status-only write: CAS on the captured generation so a delayed
        // stale marking can never restore a generation a concurrent refresh
        // has already replaced (and whose file it removed) (#305).
        await this.data.sources.metadata.materialization(context, id, stored.version, { value: stale, expectedGeneration: value.generation }, graph.revisions);
      } catch (error) {
        if (error instanceof MetadataError && error.code === 'STORED_GENERATION_CHANGED') return (await this.stored(context, id)).materialization;
        throw error;
      }
      return stale;
    }
    return value;
  }
  private sources(g: Graph) { return g.leaves.map((a, i) => ({ ...a.physical, connectorId: 'file', schema: undefined, table: `leaf_${i}`,
    // Reader tables enter the compiler only AFTER HostedData.table enforces RLS,
    // tenant predicates and CLS. Denied columns never enter the recipe schema.
    ...(g.reader ? { security: 'unrestricted' as const, columns: a.physical.columns.filter(c => !a.deniedColumns.includes(c.name)) } : {}) })); }
  private plan(g: Graph, id: string, through?: string | null) {
    return compilePrep(g.pipeline, this.sources(g), { datasets: g.datasets, datasetId: id, ...(through === undefined ? {} : { through }) });
  }
  private async load(context: TenantContext, id: string, g: Graph, output: BlazeTable, through?: string | null) {
    const scope = this.data.scope(context), consumed = new Map<string, string>();
    const tables: WireTable[] = [], sources = this.sources(g), datasets = structuredClone(g.datasets), inputs = this.inputs(g);
    // Check every cache dependency before opening any leaf. Full graph policy checks already ran.
    for (const childId of inputs.cached) {
      const d = datasets.find(d => d.id === childId)!, mode = g.modes.get(childId)!;
      const key = this.cacheKey(context, childId), stamp = JSON.stringify([mode.version, g.revisions]);
      const table = mode.execution.mode === 'STORED' ? await this.readStored(context, childId, consumed) : await this.data.cache!.read(scope, key, stamp); scope.rows(table.rowCount);
      d.materialized = { id: `cached_${tables.length}`, table: `cached_${tables.length}`, connectorId: 'file', columns: table.columns, security: 'unrestricted' };
      tables.push(await wireTable(scope, table, d.materialized));
    }
    for (const [i, a] of g.leaves.entries()) if (inputs.sources.has(a.source.id)) {
      const table = await this.data.table(context, a, sources[i]!.columns.map(c => c.name));
      tables.push(await wireTable(scope, table, sources[i]!));
    }
    await this.data.finish(context, g.leaves, g.revisions);
    const result = await containedWork<TableResult>(scope, { kind: 'prep', pipeline: g.pipeline, sources, datasets, id, tables, ...(through === undefined ? {} : { through }) }, this.data.limits(context));
    const sink = this.data.sink(context, output); sink.start(result.columns);
    for (const [i, row] of result.rows.entries()) { if (i % 256 === 0) await yieldTurn(); sink.row(row); }
    await this.data.finish(context, g.leaves, g.revisions);
    return consumed;
  }
  async save(context: TenantContext, id: string, input: unknown,
    receipt?: (result: { resource: BundleDataSet; version: number; execution: ExecutionSettings }) => RetryCommit | undefined) {
    const raw = object(structuredClone(input), ['name', 'pipeline', 'expectedVersion', 'RowLevelPermissionTagConfiguration', 'rowLevelPermissionTagConfiguration']);
    if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 512) sourceError('INVALID_PREP_PIPELINE');
    const pipeline = validatePrepPipeline(raw.pipeline), graph = await this.graph(context, id, pipeline);
    const resource: BundleDataSet = { resourceType: 'dataset', dataSetId: identifier(id), name: raw.name, physicalTableMap: {}, importMode: 'DIRECT_QUERY', opensightPrep: pipeline };
    const previous = Number(raw.expectedVersion) > 0 ? await this.stored(context, id) : undefined;
    // A pipeline-only edit must not silently remove its existing binding.
    const tags = preparedTagConfiguration(raw) ?? (previous && preparedTagConfiguration(previous.resource));
    if (tags) {
      checkTagColumns(tags, this.plan(graph, id).columns);
      resource.RowLevelPermissionTagConfiguration = tags;
    }
    const execution: ExecutionSettings = previous?.execution.mode === 'STORED' ? previous.execution : graph.reason ? { mode: 'BLAZE', intervalMinutes: null } : directSettings;
    const result = { resource, version: Number(raw.expectedVersion) + 1, execution };
    // The caller's idempotency receipt persists inside the batch transaction
    // (#430): if receipt persistence fails, the dataset write rolls back too.
    await this.data.sources.metadata.batch(context, [{ key: this.key(context, id), body: { resource, execution, updatedAt: new Date().toISOString() }, expectedVersion: raw.expectedVersion as number }], graph.revisions, receipt?.(result));
    this.data.analytics.track(context, { name: 'dataset_prep_saved' });
    await this.data.cache?.invalidate(this.cacheKey(context, id)); return result;
  }
  async import(context: TenantContext, input: unknown) {
    const raw = object(structuredClone(input), ['resource', 'expectedVersion']), resource = parseBundleResource(raw.resource);
    if (resource.resourceType !== 'dataset' || !resource.opensightPrep) sourceError('INVALID_PREP_PIPELINE');
    // Imported bindings/credentials/security assertions never populate a source grant.
    if (Object.keys(resource.physicalTableMap).length || resource.logicalTableMap && Object.keys(resource.logicalTableMap).length
      || ['rowLevelPermissionDataSet', 'columnLevelPermissionRules', 'RowLevelPermissionDataSet', 'ColumnLevelPermissionRules'].some(key => Object.hasOwn(resource, key))) sourceError('PREP_SECURITY_REJECTED', 403);
    return this.save(context, resource.dataSetId, { name: resource.name, pipeline: resource.opensightPrep, expectedVersion: raw.expectedVersion,
      RowLevelPermissionTagConfiguration: resource.RowLevelPermissionTagConfiguration, rowLevelPermissionTagConfiguration: resource.rowLevelPermissionTagConfiguration });
  }
  async get(context: TenantContext, id: string) {
    const stored = await this.stored(context, id), materialized = stored.execution.mode === 'STORED';
    const graph = await this.graph(context, id, stored.resource.opensightPrep!, {
      output: stored.resource, validate: !materialized, storedColumns: materialized ? stored.materialization?.columns : undefined,
    });
    await this.data.finish(context, graph.leaves, graph.revisions);
    const execution = materialized ? { ...storedStatus(await this.storedState(context, id, stored, graph)), downloadsEnabled: this.downloadsEnabled, version: stored.version,
      ...(graph.tags ? { rowCount: null, bytes: 0, error: null, downloadsEnabled: false } : {}) } : stored.execution;
    // The generation includes an unfiltered row sample. Keep it internal.
    return { ...stored, ...(graph.tags ? { materialization: undefined } : {}), execution };
  }
  /** Headless v1 building block: schema columns, pipeline references and execution
   * settings without running any data. `inputs` are the direct PrepInputs
   * (source ids as strings, nested datasets as `{ dataset }`); callers walk
   * them transitively with their own cycle guard. */
  async describe(context: TenantContext, id: string, recipes?: Map<string, RecipeRevision>) {
    const stored = await this.stored(context, id), graph = await this.graph(context, id, stored.resource.opensightPrep!, {
      validate: false, output: stored.resource, storedColumns: !recipes && stored.execution.mode === 'STORED' ? stored.materialization?.columns : undefined,
    });
    await this.data.finish(context, graph.leaves, graph.revisions);
    const pipeline = stored.resource.opensightPrep!;
    if (recipes) {
      // Pinned execution recomputes from source. A previous STORED generation
      // can still advertise columns dropped by the pipeline being reviewed.
      recipes.set(id, { id, version: stored.version, pipeline });
      for (const child of graph.datasets) {
        recipes.set(child.id, { id: child.id, version: graph.modes.get(child.id)!.version, pipeline: child.pipeline });
        delete child.materialized;
      }
    }
    const schema = !recipes && stored.execution.mode === 'STORED' && stored.materialization
      ? stored.materialization : this.plan(graph, id);
    return { resource: stored.resource, version: stored.version, execution: stored.execution,
      columns: schema.columns.map(c => ({ name: c.name, type: c.type })),
      steps: pipeline.steps.map(s => ({ id: s.id, kind: s.kind, name: s.name ?? null, from: s.from ?? null })),
      inputs: references(pipeline).map(r => typeof r === 'string' ? { kind: 'source' as const, id: r } : { kind: 'dataset' as const, id: r.dataset }) };
  }
  /** Stored prepared-dataset ids for the owner, read from storage only —
   * no graph admission, so unavailable datasets are included. */
  async storedDatasetIds(context: TenantContext): Promise<string[]> {
    return (await this.data.sources.metadata.list(context, 'prepared-dataset')).map(r => r.id);
  }
  /** Direct pipeline inputs of a prepared dataset, read from its stored
   * record only — no graph admission and no execution planning. Returns
   * null when the dataset no longer exists (RESOURCE_NOT_FOUND); any other
   * stored-record parse error propagates, so an unreadable recipe is never
   * silently treated as having no references. */
  async storedInputs(context: TenantContext, id: string): Promise<{ kind: 'source' | 'dataset'; id: string }[] | null> {
    let stored;
    try { stored = await this.stored(context, id); }
    catch (error) {
      if (error instanceof MetadataError && error.code === 'RESOURCE_NOT_FOUND') return null;
      throw error;
    }
    return references(stored.resource.opensightPrep!)
      .map(r => typeof r === 'string' ? { kind: 'source' as const, id: r } : { kind: 'dataset' as const, id: r.dataset });
  }
  /** Listing degrades per dataset like `HostedData.discover()` degrades per source:
   * a dataset that fails admission with a known unavailable code is listed as
   * unavailable instead of failing the whole catalog. Anything else still
   * throws (fail-closed: unknown errors are never swallowed into the catalog). */
  async list(context: TenantContext) {
    const rev = await this.data.sources.metadata.revisions(context), datasets: Awaited<ReturnType<HostedPrep['get']>>[] = [], unavailable: { id: string; errorCode: string }[] = [];
    for (const r of await this.data.sources.metadata.list(context, 'prepared-dataset')) {
      try { datasets.push(await this.get(context, r.id)); }
      catch (error) {
        if (!(error instanceof MetadataError) && !(error instanceof Error && 'code' in error)) throw error;
        const code = String((error as { code: unknown }).code);
        if (!['SOURCE_RETIRED', 'UPLOAD_EXPIRED', 'ROW_ACCESS_DENIED', 'SOURCE_POLICY_REQUIRED', 'EMBED_TAG_CONFIGURATION_REQUIRED', 'SOURCE_ENDPOINT_DENIED', 'SOURCE_MIGRATION_REQUIRED'].includes(code)) throw error;
        unavailable.push({ id: r.id, errorCode: code });
      }
    }
    await this.data.sources.metadata.assertRevisions(context, rev); return { datasets, unavailable };
  }
  remove(context: TenantContext, id: string, expectedVersion: number) {
    return this.deleteStored(context, id, () => this.data.sources.metadata.remove(context, this.key(context, id), expectedVersion));
  }
  async deleteStored<T>(context: TenantContext, id: string, commit: () => Promise<T>): Promise<T> {
    const key = this.cacheKey(context, id);
    let metadataRemoved = false;
    const work = async () => {
      // The pointer is read inside the same per-key exclusion publication
      // uses (#357): a generation committed between a pre-lock read and the
      // cleanup below must never be the one deletion retires or reconciles
      // against.
      const stored = await this.stored(context, id);
      const result = await commit();
      metadataRemoved = true;
      await this.data.storedFiles.remove(key, stored.materialization);
      if (this.data.storedFiles.durable) {
        // Recover any sibling generation orphaned around an earlier swap
        // (#309). If the dataset was concurrently recreated, keep its live
        // generation; deployments without a stored-files directory skip this.
        // Only a confirmed missing resource counts as absence (#357): any
        // other read error aborts the cleanup instead of reconciling against
        // a guessed empty keep set, which would delete live generations.
        let keep: string[] = [];
        try { const again = await this.stored(context, id); if (again.materialization) keep = [again.materialization.generation]; }
        catch (error) { if (!(error instanceof MetadataError && error.code === 'RESOURCE_NOT_FOUND')) throw error; }
        await this.data.storedFiles.reconcileKey(key, keep);
      }
      return result;
    };
    try {
      return await (this.data.storedFiles.durable ? this.data.storedFiles.exclusive(key, work) : work());
    } finally {
      // The metadata deletion may already have committed when a later step
      // (e.g. the keep-set read) fails: the cache entry must not survive it.
      // A delete rejected before that removal (stale version, missing
      // dataset) changed nothing, so its cache entry stays valid (#357
      // review).
      if (metadataRemoved) await this.data.cache?.invalidate(key);
    }
  }
  async joinDiagnostics(context: TenantContext, id: string, input: unknown) {
    const raw = object(structuredClone(input), ['pipeline', 'through']);
    const pipeline = validatePrepPipeline(raw.pipeline ?? (await this.stored(context, id)).resource.opensightPrep);
    const graph = await this.graph(context, id, pipeline), step = identifier(raw.through), sources = this.sources(graph);
    return this.data.work(context, false, graph.leaves, async () => {
      const scope = this.data.scope(context), budget = new PrepJoinBudget();
      const timer = setTimeout(() => scope.cancel(), budget.remaining());
      try {
        const tables: WireTable[] = [], datasets = graph.datasets.map(d => ({ ...d })), visited = new Set<string>();
        const visit = async (p: PrepPipeline): Promise<void> => {
          for (const ref of references(p)) {
            if (typeof ref === 'string' || visited.has(ref.dataset)) continue;
            visited.add(ref.dataset);
            const d = datasets.find(d => d.id === ref.dataset)!, mode = graph.modes.get(d.id)!;
            if (mode.execution.mode === 'DIRECT_QUERY') { await visit(d.pipeline); continue; }
            const key = this.cacheKey(context, d.id), stamp = JSON.stringify([mode.version, graph.revisions]);
            let table: BlazeTable;
            if (mode.execution.mode === 'STORED') table = await this.data.storedFiles.boundedSample(key, async () => (await this.stored(context, d.id)).materialization, this.data.limits(context), () => budget.check());
            else {
              if (!this.data.cache?.boundedSample) prepFail('UNSUPPORTED_PREP_STEP', '$.joinDiagnostics', 'Cache adapter has no bounded snapshot reader');
              table = await this.data.cache.boundedSample(scope, key, stamp);
            }
            budget.check();
            if (table.rowCount > PREP_JOIN_SAMPLE_LIMIT + 1) prepFail('PREP_EXECUTION_FAILED', '$.joinDiagnostics', 'Cache exceeded the bounded snapshot contract');
            scope.rows(table.rowCount);
            let sampleId = `cached_${tables.length}`;
            while (sources.some(s => s.id === sampleId) || datasets.some(d => d.materialized?.id === sampleId)) sampleId += '_';
            d.materialized = { id: sampleId, table: `cached_${tables.length}`, connectorId: 'file', columns: table.columns, security: 'unrestricted' };
            tables.push(await wireTable(scope, table, d.materialized));
          }
        };
        await visit(pipeline);
        const plan = compilePrepJoinSample(pipeline, sources, step, { datasets, datasetId: id });
        const leaves = graph.leaves.filter(a => plan.sampleSources.some(s => s.id === a.source.id));
        for (const a of leaves) this.data.assertBoundedSample(a);
        for (const a of leaves) {
          const table = await this.data.boundedSample(context, a, budget);
          tables.push(await wireTable(scope, table, sources.find(s => s.id === a.source.id)!)); budget.check();
        }
        const result = await containedWork<PrepJoinDiagnostics>(scope, { kind: 'join-diagnostics', pipeline, sources,
          datasets, id, step, tables: tables.filter(t => plan.sampleSources.some(s => s.id === t.source.id)) }, this.data.limits(context), budget.remaining());
        budget.check(); await this.data.finish(context, graph.leaves, graph.revisions); budget.check(); return result;
      } finally { clearTimeout(timer); }
    }, graph.revisions);
  }
  async preview(context: TenantContext, id: string, input: unknown) {
    const raw = object(structuredClone(input), ['pipeline', 'through', 'limit']);
    const pipeline = validatePrepPipeline(raw.pipeline ?? (await this.stored(context, id)).resource.opensightPrep), graph = await this.graph(context, id, pipeline);
    const through = raw.through === undefined || raw.through === null ? raw.through : identifier(raw.through);
    const limit = raw.limit ?? 100;
    if (!Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > 500) sourceError('PREP_LIMIT_EXCEEDED');
    const plan = this.plan(graph, id, through), table = new BlazeTable(this.data.limits(context));
    return this.data.work(context, false, graph.leaves, async () => {
      await this.load(context, id, graph, table, through);
      await this.data.finish(context, graph.leaves, graph.revisions);
      return { columns: table.columns, rows: table.rows(Number(limit)), truncated: table.rowCount > Number(limit), stages: plan.stages, through: plan.through };
    }, graph.revisions);
  }
  async configure(context: TenantContext, id: string, input: unknown) {
    const raw = object(structuredClone(input), ['expectedVersion', 'mode', 'intervalMinutes']), settings = executionSettings({ mode: raw.mode, intervalMinutes: raw.intervalMinutes });
    if (settings.intervalMinutes !== null && !this.jobs) sourceError('HOSTED_AUTOMATION_UNAVAILABLE', 503);
    const stored = await this.stored(context, id), graph = await this.graph(context, id, stored.resource.opensightPrep!, { validate: stored.execution.mode !== 'STORED' });
    if (settings.mode === 'DIRECT_QUERY' && graph.reason) sourceError('BLAZE_MATERIALIZATION_REQUIRED', 409);
    if (this.jobs) await this.jobs.configurePrepared(context, id, settings, raw.expectedVersion as number, graph.revisions);
    else await this.data.sources.metadata.batch(context, [{ key: this.key(context, id), body: { resource: stored.resource, execution: settings }, expectedVersion: raw.expectedVersion as number }], graph.revisions);
    await this.data.cache?.invalidate(this.cacheKey(context, id)); return settings;
  }
  /** Call only with an authorized durable version. A pinned release always
   * recomputes, even for its owner. Only readers can use versioned input grants. */
  publishedDashboard(context: TenantContext, dashboardId: string | undefined, v: DashboardVersion, id: string) {
    const owner = v.bindingOwnerId, reader = owner !== context.userId;
    const pins = v.revisions?.mode === 'pinned' ? v.revisions : undefined;
    if ((reader || pins) && !dashboardId) throw new MetadataError('DASHBOARD_DATASET_ACCESS_DENIED', 403);
    const use = reader && dashboardId ? { dashboardId, version: v.version, ownerId: owner, datasetId: id } : undefined;
    return {
      columns: async () => reader || pins ? this.dashboardSchema(context, owner, id, use, pins) : (await this.describe(context, id)).columns,
      query: (analysis: unknown, visualId: string, dataSetArn: string, includeContext = false, period?: VisualPeriod) => reader || pins
        ? this.readerDashboardVisual(context, owner, id, analysis, visualId, dataSetArn, includeContext, use, pins, dashboardId, period)
        : this.dashboardVisual(context, id, analysis, visualId, dataSetArn, includeContext, dashboardId, period),
    };
  }
  async dashboardVisual(context: TenantContext, id: string, analysis: unknown, visualId: string, dataSetArn: string, includeContext = false, dashboardId?: string, period?: VisualPeriod) {
    return await this.execute(context, id, 'rows', {}, { analysis, visualId, dataSetArn, includeContext, period }, dashboardId) as QueryResult & QueryTiming & ReturnType<typeof visualBindings>;
  }
  /** Recompute all prepared stages in request-local memory, even across
   * BLAZE/STORED boundaries. Verify the complete grant before any payload I/O. */
  private async dashboardGraph(context: TenantContext, recipeOwner: string, id: string, use?: DashboardUse, pins?: DashboardPins) {
    const revisions = await this.data.sources.capability(context, 'view');
    const readerOwner = recipeOwner === context.userId ? undefined : recipeOwner;
    const stored = await this.recipe(context, id, readerOwner, pins);
    const graph = await this.graph(context, id, stored.pipeline, { recipeOwner: readerOwner, use, pins, output: stored.resource });
    if (graph.leaves.some(a => a.promoted)) {
      const recipes: [string, number][] = [[id, stored.version]];
      for (const [child, mode] of graph.modes) recipes.push([child, mode.version]);
      const stamp = inputStamp(recipes, graph.leaves.map(a => [a.source.id, a.source.version]));
      if (use?.ownerId !== recipeOwner || use.datasetId !== id || graph.leaves.some(a => a.promoted?.stamp !== stamp)) sourceError('SOURCE_ACCESS_DENIED', 403);
    }
    await this.data.finish(context, graph.leaves, revisions);
    return graph;
  }
  async dashboardSchema(context: TenantContext, recipeOwner: string, id: string, use?: DashboardUse, pins?: DashboardPins) {
    try { return this.plan(await this.dashboardGraph(context, recipeOwner, id, use, pins), id).columns; }
    catch (error) { if (recipeOwner === context.userId) throw error; return this.readerError(error); }
  }
  async readerDashboardVisual(context: TenantContext, recipeOwner: string, id: string, analysis: unknown, visualId: string, dataSetArn: string, includeContext = false, use?: DashboardUse, pins?: DashboardPins, dashboardId = use?.dashboardId, period?: VisualPeriod) {
    try {
      const graph = await this.dashboardGraph(context, recipeOwner, id, use, pins);
      const plan = planPreparedVisual(this.plan(graph, id).columns, analysis, visualId, dataSetArn, graph.tags?.security, period);
      return await this.data.work(context, false, graph.leaves, async () => {
        const scope = this.data.scope(context), timing = startQueryTimer(scope.queueMs);
        const output = new BlazeTable(this.data.limits(context));
        await this.load(context, id, graph, output);
        const table = await this.filteredOutput(context, id, output, graph.tags);
        const result = await containedWork<QueryResult>(scope, { kind: 'visual', table: await wireTable(scope, table,
          { id, table: 'output', connectorId: 'file', columns: table.columns, security: 'unrestricted' }), analysis, visualId, dataSetArn, period,
          omitEmptyFilteredGroup: graph.leaves.some(a => a.promoted) }, this.data.limits(context));
        const measured = timing();
        await this.data.finish(context, graph.leaves, graph.revisions);
        if (dashboardId) recordQuery(this.queryWatch, context, { surface: 'dashboard', assetId: dashboardId, visualId, datasetId: id }, measured);
        return { ...result, ...measured, ...visualBindings(plan, includeContext) };
      }, graph.revisions);
    } catch (error) { if (recipeOwner === context.userId) throw error; return this.readerError(error); }
  }
  private readerError(error: unknown): never {
    // The tag resolver's public denial is distinct from a source policy
    // rejection (QueryEngineError), which still hides private input details.
    if (error instanceof MetadataError && error.code === 'ROW_ACCESS_DENIED' && error.status === 403) throw error;
    // Do not expose unavailable inputs, policy details or private column names
    // through visual, export or question diagnostics.
    if (error instanceof ValidationError || error instanceof Error && 'code' in error && /^(RESOURCE_NOT_FOUND|AUTHORIZATION_REVISED|METADATA_REVISED|UNKNOWN_PRINCIPAL|TENANT_CONTEXT_REQUIRED|TENANT_UNAVAILABLE|ROW_ACCESS_DENIED|COLUMN_ACCESS_DENIED|INVALID_SECURITY_POLICY|UNRESOLVED_BINDING|DASHBOARD_INPUT_.*|INVALID_PREP_PIPELINE|UNSUPPORTED_PREP_STEP|PREP_.*|SOURCE_.*|UPLOAD_EXPIRED)$/.test(String(error.code))) {
      throw new MetadataError('DASHBOARD_DATASET_ACCESS_DENIED', 403);
    }
    throw error;
  }
  async download(context: TenantContext, id: string, input: unknown, transmit: (download: TableDownload) => Promise<void>): Promise<void> {
    const raw = object(input, ['format']), format = tableDownloadFormat(raw.format);
    if (!this.downloadsEnabled) throw new MetadataError('DOWNLOADS_DISABLED', 403);
    const stored = await this.stored(context, id);
    if (stored.execution.mode !== 'STORED') throw new MetadataError('STORED_MODE_REQUIRED', 409);
    const graph = await this.graph(context, id, stored.resource.opensightPrep!, { validate: false });
    await this.data.work(context, false, graph.leaves, async () => {
      const table = await this.readStored(context, id), scope = this.data.scope(context); scope.rows(table.rowCount);
      const result = await tableDownload(scope, id, table, format);
      await this.data.finish(context, graph.leaves, graph.revisions); scope.check();
      // Transmission owns the work reservation, including retained input/output
      // and worker capacity, until finish or disconnect cleanup has completed.
      await transmit(result); return { bytes: result.byteLength };
    }, graph.revisions);
  }
  private async filteredOutput(context: TenantContext, id: string, table: BlazeTable, tags?: PreparedTags) {
    if (!tags) return table;
    // The generation selected under the read lease may have changed since
    // admission. Bind again to the actual table before projecting any rows.
    const { security } = checkPreparedTags(tags, table.columns);
    return this.data.readMemory(context, table, {
      source: { id, table: 'output', connectorId: 'file', columns: table.columns, security: 'protected' },
      security, columns: table.columns.map(c => c.name),
    });
  }
  async execute(context: TenantContext, id: string, path: 'rows' | 'query' | 'refresh' | 'publish', input: unknown = {}, visual?: { analysis: unknown; visualId: string; dataSetArn: string; includeContext: boolean; period?: VisualPeriod }, dashboardId?: string) {
    const stored = await this.stored(context, id), key = this.cacheKey(context, id);
    const graph = await this.graph(context, id, stored.resource.opensightPrep!, {
      output: path === 'rows' || path === 'query' ? stored.resource : undefined,
      storedColumns: stored.execution.mode === 'STORED' ? stored.materialization?.columns : undefined,
    });
    let metrics: readonly import('@opensight/query-engine').PublishedMetric[] | undefined;
    const query = path === 'query' ? await metricQuery(validateQuery(input), { kind: 'prepared-dataset', id, ownerId: context.userId }, lookupMetrics({ scope: context, transaction: (write, work) => this.data.sources.metadata.assetTransaction(context, write, work), metricExecution: ref => this.data.sources.metadata.metricExecution(context, ref) }), value => { metrics = value; }) : undefined;
    if (!query) object(input, []);
    const columns = stored.execution.mode === 'STORED' && stored.materialization ? stored.materialization.columns : this.plan(graph, id).columns;
    if (query) planPreparedQuery(columns, query, graph.tags?.security); // Query semantics are checked before loading data.
    const bindings = visual && visualBindings(planPreparedVisual(columns, visual.analysis, visual.visualId, visual.dataSetArn, graph.tags?.security, visual.period), visual.includeContext);
    const stamp = JSON.stringify([stored.version, graph.revisions]);
    if (stored.execution.mode === 'STORED' && (path === 'refresh' || path === 'publish')) {
      return this.data.storedFiles.exclusive(key, async () => {
        const capacity = storedCapacity(this.data.limits(context));
        // Recover generations orphaned around an earlier metadata swap
        // (crash before commit leaves the new file; crash after commit
        // leaves the old one) before admitting new bytes (#309). The keep
        // pointer is re-read inside this per-key lock: the `stored` value
        // captured before the lock may predate a concurrent publish, and
        // reconciling against it would delete the generation that publish
        // just committed (#309 review).
        const fresh = await this.stored(context, id);
        await this.data.storedFiles.reconcileKey(key, fresh.materialization ? [fresh.materialization.generation] : []);
        await this.data.sources.metadata.materialization(context, id, stored.version, { reserve: capacity }, graph.revisions);
        let value: import('./stored-tables.js').StoredMaterialization | undefined, committed = false;
        try {
          return await this.data.work(context, true, graph.leaves, async () => {
            const output = new BlazeTable(this.data.limits(context)), consumed = await this.load(context, id, graph, output);
            await this.data.finish(context, graph.leaves, graph.revisions);
            const expectedDependencies = [...this.inputs(graph).cached].filter(childId => graph.modes.get(childId)!.execution.mode === 'STORED').map(childId => {
              const generation = consumed.get(childId);
              if (!generation) throw new MetadataError('STORED_GENERATION_CHANGED', 409);
              return { id: childId, version: graph.modes.get(childId)!.version, generation };
            });
            value = await this.data.storedFiles.write(key, output, this.materializationStamp(id, stored.version, graph, consumed), capacity);
            await this.data.sources.metadata.materialization(context, id, stored.version, { value, reserve: 0, expectedGeneration: fresh.materialization?.generation ?? null, expectedDependencies }, graph.revisions);
            committed = true;
            // Retire the generation read under this lock (`fresh`), not the
            // pointer captured before it (`stored`): a publish that committed
            // in between left an intermediate generation current, and retiring
            // the stale pointer would orphan it on disk (#357).
            await this.data.storedFiles.remove(key, fresh.materialization);
            return { ...storedStatus(value), downloadsEnabled: this.downloadsEnabled, version: stored.version };
          }, graph.revisions);
        } catch (error) {
          if (committed) throw error;
          if (value) await this.data.storedFiles.discardUnpublished(key, value);
          try { await this.data.sources.metadata.materialization(context, id, stored.version, { reserve: 0, ...(stored.materialization ? { value: storedFailure(stored.materialization, error), expectedGeneration: stored.materialization.generation } : {}) }); }
          catch (recordError) {
            // A generation conflict rejects the bundled reserve release too:
            // release this refresh's reservation on its own so it cannot leak
            // against the newer generation's quota gauge (#305 review).
            if (recordError instanceof MetadataError && recordError.code === 'STORED_GENERATION_CHANGED') {
              try { await this.data.sources.metadata.materialization(context, id, stored.version, { reserve: 0 }); } catch { /* the original error below still propagates */ }
            } else if (!(recordError instanceof MetadataError && ['STORED_DEFINITION_CHANGED', 'STORED_MODE_REQUIRED', 'RESOURCE_NOT_FOUND', 'AUTHORIZATION_REVISED', 'METADATA_WRITE_FORBIDDEN'].includes(recordError.code))) throw recordError;
          }
          throw error;
        }
      });
    }
    if (path === 'publish') throw new MetadataError('STORED_MODE_REQUIRED', 409);
    return this.data.work(context, path === 'refresh', graph.leaves, async () => {
      const scope = this.data.scope(context);
      let table: BlazeTable;
      if (path === 'refresh') {
        if (stored.execution.mode !== 'BLAZE') sourceError('BLAZE_MODE_REQUIRED', 409);
        await this.data.cache!.refresh(scope, key, stamp, async () => {
          const output = new BlazeTable(this.data.limits(context)); await this.load(context, id, graph, output);
          await this.data.finish(context, graph.leaves, graph.revisions); scope.check(); return output;
        });
        return { mode: 'BLAZE', state: 'ready' };
      }
      const timing = visual || query ? startQueryTimer(scope.queueMs) : undefined;
      if (stored.execution.mode === 'STORED') {
        await this.storedState(context, id, stored, graph);
        table = await this.readStored(context, id); scope.rows(table.rowCount);
      } else if (stored.execution.mode === 'BLAZE') {
        table = await this.data.cache!.read(scope, key, stamp); scope.rows(table.rowCount);
      } else {
        if (graph.reason) sourceError('BLAZE_MATERIALIZATION_REQUIRED', 409);
        table = new BlazeTable(this.data.limits(context)); await this.load(context, id, graph, table);
      }
      table = await this.filteredOutput(context, id, table, graph.tags);
      const result = visual ? await containedWork<QueryResult>(scope, { kind: 'visual', table: await wireTable(scope, table, { id, table: 'output', connectorId: 'file', columns: table.columns, security: 'unrestricted' }), ...visual }, this.data.limits(context)) : query ? await this.data.computeQuery(context, table, query) : { columns: table.columns, rows: table.rows(100), rowCount: table.rowCount, truncated: table.rowCount > 100 };
      const measured = timing?.();
      await this.data.finish(context, graph.leaves, graph.revisions);
      if (measured) recordQuery(this.queryWatch, context, {
        surface: dashboardId ? 'dashboard' : 'visual', assetId: dashboardId ?? id, visualId: visual?.visualId, datasetId: id,
      }, measured);
      return { ...result, ...measured, ...bindings, ...(metrics ? { metrics } : {}) };
    }, graph.revisions, path === 'refresh' ? {
      claim: { kind: 'prepared-dataset', id, version: stored.version },
      definitions: [...[...graph.modes].map(([id, mode]) => ({ kind: 'prepared-dataset' as const, id, version: mode.version })),
        ...graph.leaves.map(a => ({ kind: 'source' as const, id: a.source.id, version: a.source.version }))],
    } : undefined);
  }
}
