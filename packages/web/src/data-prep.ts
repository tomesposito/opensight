import { validatePrepDateSpineConfig, validatePrepPipeline, type PrepStep, type PrepColumn, type PrepPipeline, type PrepInput, type PrepJoinInput, type PrepWindowFunction, type PrepWindowStructured } from '@opensight/bundle-parser/prep';
import type { BundleDataSet, QsBundle } from '@opensight/bundle-parser/browser';
import { compilePrep, type PrepSource } from '@opensight/query-engine/browser';
export interface PrepSourceSummary { execution?: import('./api-client.js').ExecutionStatus; id: string; ref?: PrepJoinInput; name?: string; connectorId: string; columns: PrepColumn[]; available: boolean; errorCode?: string }
export const prepRefKey = (ref: PrepJoinInput): string => JSON.stringify(ref);
export const prepSourceRef = (source: PrepSourceSummary): PrepJoinInput => source.ref ?? source.id;
export const prepRefLabel = (ref: PrepJoinInput): string => typeof ref === 'string' ? ref : 'dataset' in ref ? `Dataset · ${ref.dataset}` : `Step · ${ref.step}`;
export const prepSourceLabel = (source: PrepSourceSummary): string => `${source.ref && typeof source.ref !== 'string' ? 'dataset' in source.ref ? 'Prepared dataset' : 'Earlier step' : source.connectorId === 'file' ? 'Uploaded file' : source.connectorId} · ${source.name ?? source.id}${source.execution ? ` · ${source.execution.mode === 'BLAZE' ? 'BLAZE' : 'DIRECT QUERY'}` : ''}`;
export function prepMessage(e: unknown): string {
  return e instanceof Error ? `${'code' in e && typeof e.code === 'string' ? `${e.code}: ` : ''}${e.message}` : 'Invalid pipeline';
}
export interface PrepSchemaContext { datasets?: readonly BundleDataSet[]; datasetId?: string }
/** One graph node per source occurrence: repeated references to the same source render as
 *  distinct nodes (self-join instances: Product, Product (2), Product (3)), ordered by first use. */
export function prepInputNodes(pipeline: PrepPipeline): { ref: PrepInput; instance: number; consumers: string[] }[] {
  const nodes: { ref: PrepInput; instance: number; consumers: string[] }[] = [];
  const seen = new Map<string, number>();
  const add = (ref: PrepJoinInput, consumer: string) => {
    if (typeof ref !== 'string' && 'step' in ref) return;
    const key = prepRefKey(ref), instance = (seen.get(key) ?? 0) + 1;
    seen.set(key, instance);
    nodes.push({ ref, instance, consumers: [consumer] });
  };
  add(pipeline.input, 'Input');
  for (const [i, step] of pipeline.steps.entries()) if (step.kind === 'join' || step.kind === 'append') add(step.config.source, `${i + 1}. ${prepStepLabel(step)}`);
  return nodes;
}
/** QuickSight-style instance label: first occurrence plain, later ones get " (2)", " (3)". */
export const prepInstanceLabel = (base: string, instance: number): string => instance > 1 ? `${base} (${instance})` : base;
/** Report incomplete configuration on the canvas even if an earlier step is invalid. */
export function prepStepIssue(step: PrepStep): string {
  if (step.kind === 'dateSpine') {
    try { validatePrepDateSpineConfig(step.config, 'Date spine'); } catch (error) { return prepMessage(error); }
  }
  if (step.kind === 'join') {
    const { keys = [], range } = step.config;
    if ((!keys.length && !range) || keys.some(k => !k.left || !k.right)) return 'Join keys are not set';
    if (range && (!range.left || !range.rightLow || !range.rightHigh)) return 'Join range is incomplete';
    return '';
  }
  if (step.kind === 'append') return step.config.source ? '' : 'Append source is not set';
  return '';
}
/** 1-based occurrence of a join/append step's source among same-ref uses in the pipeline,
 *  ordered by position (input first, then steps in order). Bundle refs distinguish instances
 *  by position; a step not yet in the pipeline counts as the next occurrence. */
export function prepStepSourceInstance(pipeline: PrepPipeline, step: PrepStep): number {
  if (step.kind !== 'join' && step.kind !== 'append') return 1;
  const source = step.config.source;
  if (typeof source !== 'string' && 'step' in source) return 1;
  const key = prepRefKey(source), pos = pipeline.steps.findIndex(s => s.id === step.id);
  let n = prepRefKey(pipeline.input) === key ? 1 : 0;
  for (const [i, s] of pipeline.steps.entries()) {
    if (pos >= 0 && i >= pos) break;
    if (s.kind !== 'join' && s.kind !== 'append') continue;
    if (typeof s.config.source !== 'string' && 'step' in s.config.source) continue;
    if (prepRefKey(s.config.source) === key) n++;
  }
  return n + 1;
}
export const prepCatalog: { kind: PrepStep['kind']; label: string; group: string }[] = [
  { kind: 'calculate', label: 'Add calculated columns', group: 'Column transformations' },
  { kind: 'window', label: 'Window (rank, running totals)', group: 'Column transformations' },
  { kind: 'changeType', label: 'Change data type', group: 'Column transformations' },
  { kind: 'rename', label: 'Rename columns', group: 'Column transformations' },
  { kind: 'select', label: 'Select columns', group: 'Column transformations' },
  { kind: 'append', label: 'Append', group: 'Combine transformations' }, { kind: 'join', label: 'Join', group: 'Combine transformations' },
  { kind: 'aggregate', label: 'Aggregate', group: 'Other' }, { kind: 'filter', label: 'Filter', group: 'Other' },
  { kind: 'pivot', label: 'Pivot', group: 'Other' }, { kind: 'unpivot', label: 'Unpivot', group: 'Other' },
  { kind: 'dateSpine', label: 'Generate date spine', group: 'Other' },
];
export const prepLabel = (kind: PrepStep['kind']) => prepCatalog.find(c => c.kind === kind)!.label;
export const prepStepLabel = (step: PrepStep): string => step.name ?? prepLabel(step.kind);
export function prepBindings(sources: readonly PrepSourceSummary[]): PrepSource[] {
  return sources.filter(s => !s.ref || typeof s.ref === 'string').map(s => ({ ...s, table: s.id, security: s.available ? 'unrestricted' : 'protected' }));
}
export function prepPlan(pipeline: PrepPipeline, sources: readonly PrepSourceSummary[], through?: string | null, context: PrepSchemaContext = {}) {
  const input = sources.find(s => prepRefKey(prepSourceRef(s)) === prepRefKey(pipeline.input));
  const sourceDialect = input?.connectorId === 'redshift-manual' ? 'redshift' : input?.connectorId === 'postgresql' ? 'postgres' : input?.connectorId === 'mysql' || input?.connectorId === 'mariadb' ? 'mysql' : 'duckdb';
  // Hosted MySQL/MariaDB/Redshift prep reads admitted rows into DuckDB. The prep compiler
  // has no native dialect for these sources: validate the same staged schema, keeping the
  // source dialect separate from the SQL actually used for transformations.
  const dialect = sourceDialect === 'mysql' || sourceDialect === 'redshift' ? 'duckdb' : sourceDialect;
  const bindings = prepBindings(sources).map(s => s.connectorId === 'mysql' || s.connectorId === 'mariadb' || s.connectorId === 'redshift-manual' ? { ...s, connectorId: 'file' } : s);
  const datasets = context.datasets?.filter(d => d.opensightPrep).map(d => {
    const cached = sources.find(s => typeof s.ref === 'object' && 'dataset' in s.ref && s.ref.dataset === d.dataSetId && (s.execution?.mode === 'BLAZE' || s.execution?.mode === 'STORED'));
    const materialized: PrepSource | undefined = cached ? { id: `cached-${cached.id}`, table: `cached-${cached.id}`, connectorId: 'file', columns: cached.columns, security: cached.available ? 'unrestricted' : 'protected' } : undefined;
    return { id: d.dataSetId, pipeline: d.opensightPrep!, ...(materialized ? { materialized } : {}) };
  });
  return { ...compilePrep(pipeline, bindings, { dialect, through, datasetId: context.datasetId, datasets }), sourceDialect, sourceConnectorId: input?.connectorId ?? 'file' };
}
export function prepSchema(pipeline: PrepPipeline, sources: readonly PrepSourceSummary[], through?: string | null, context: PrepSchemaContext = {}): PrepColumn[] {
  return prepPlan(pipeline, sources, through, context).columns;
}
export function newPrepStep(kind: PrepStep['kind'], columns: readonly PrepColumn[], sources: readonly PrepSourceSummary[], input: PrepInput): PrepStep {
  const col = columns[0]?.name ?? '', numeric = columns.find(c => c.type === 'DECIMAL' || c.type === 'INTEGER')?.name ?? col;
  const available = sources.filter(s => s.available);
  const right = available.find(s => prepRefKey(prepSourceRef(s)) !== prepRefKey(input)) ?? available[0];
  const source = right ? prepSourceRef(right) : input;
  const id = `step-${globalThis.crypto.randomUUID()}`;
  switch (kind) {
    case 'changeType': return { id, kind, config: { column: col, type: 'STRING' } };
    case 'rename': return { id, kind, config: { column: col, name: `${col}_renamed` } };
    case 'select': return { id, kind, config: { columns: columns.map(c => c.name) } };
    case 'filter': return { id, kind, config: { filters: [{ columnName: col, values: [] }] } };
    case 'calculate': return { id, kind, config: { name: 'calculated_column', expression: `{${numeric}}` } };
    case 'window': return { id, kind, config: prepWindowDefaults('rowNumber', columns) };
    case 'aggregate': return { id, kind, config: { groupBy: [], measures: [{ column: numeric, name: 'total', aggregation: 'SUM' }] } };
    case 'dateSpine': {
      const now = new Date(), month = now.toISOString().slice(0, 7);
      const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
      return { id, kind, config: { start: `${month}-01`, end, grain: 'day', column: unusedColumnName('spine_date', columns) } };
    }
    case 'join': return { id, kind, config: { source, joinType: 'left', keys: [], prefix: 'joined_' } };
    case 'append': return { id, kind, config: { source: available.find(s => !s.ref && s.id !== input)?.id ?? (typeof input === 'string' ? input : '') } };
    case 'pivot': return { id, kind, config: { groupBy: [], column: col, value: numeric, aggregation: 'SUM', values: [{ value: 'value', name: 'pivot_value' }] } };
    case 'unpivot': return { id, kind, config: { columns: [numeric], nameColumn: 'column_name', valueColumn: 'column_value' } };
  }
}
function unusedColumnName(base: string, columns: readonly PrepColumn[]): string {
  let name = base, suffix = 1;
  while (columns.some(c => c.name.toLowerCase() === name.toLowerCase())) name = `${base}_${suffix++}`;
  return name;
}
export const prepWindowLabels: Record<PrepWindowFunction, string> = {
  rowNumber: 'Row number', rank: 'Rank', denseRank: 'Dense rank', runningTotal: 'Running total', runningAverage: 'Running average',
  lag: 'Lag', lead: 'Lead', movingAverage: 'Moving average', movingSum: 'Moving sum', ntile: 'Bucket (ntile)',
};
/** Changing function removes settings that no longer apply, preserving explicit grouping/order. */
export function prepWindowDefaults(fn: PrepWindowFunction, columns: readonly PrepColumn[], previous?: PrepWindowStructured): PrepWindowStructured {
  const config: PrepWindowStructured = {
    name: previous?.name ?? unusedColumnName('row_number', columns), function: fn,
    partitionBy: previous?.partitionBy ?? [], orderBy: previous?.orderBy ?? (columns[0] ? [{ column: columns[0].name, direction: 'asc' }] : []),
  };
  const numeric = columns.filter(c => c.type === 'INTEGER' || c.type === 'DECIMAL');
  if (['runningTotal', 'runningAverage', 'movingAverage', 'movingSum', 'lag', 'lead'].includes(fn)) {
    const choices = fn === 'lag' || fn === 'lead' ? columns : numeric;
    config.valueColumn = choices.find(c => c.name === previous?.valueColumn)?.name ?? numeric[0]?.name ?? choices[0]?.name ?? '';
  }
  if (fn === 'movingAverage' || fn === 'movingSum') { config.frameBefore = previous?.frameBefore ?? 1; config.frameAfter = previous?.frameAfter ?? 0; }
  if (fn === 'lag' || fn === 'lead') config.offset = previous?.offset ?? 1;
  if (fn === 'ntile') config.buckets = previous?.buckets ?? 4;
  return config;
}
/** This recipe deliberately requires the author to choose the group's first/latest ordering. */
export function prepKeepFirstRecipe(columns: readonly PrepColumn[]): [Extract<PrepStep, { kind: 'window' }>, Extract<PrepStep, { kind: 'filter' }>] {
  const name = unusedColumnName('__keep_row_number', columns), id = `step-${globalThis.crypto.randomUUID()}`;
  return [
    { id, kind: 'window', config: { name, function: 'rowNumber', partitionBy: [], orderBy: [] } },
    { id: `step-${globalThis.crypto.randomUUID()}`, from: id, kind: 'filter', config: { filters: [{ columnName: name, operator: 'EQUALS', value: 1 }] } },
  ];
}
/** Render only the bounded advanced grammar, without dialect casts or compiler-only SQL. */
export function prepWindowExpression(c: PrepWindowStructured): string {
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const functions: Record<PrepWindowFunction, string> = { rowNumber: 'ROW_NUMBER', rank: 'RANK', denseRank: 'DENSE_RANK', ntile: 'NTILE', runningTotal: 'SUM', movingSum: 'SUM', runningAverage: 'AVG', movingAverage: 'AVG', lag: 'LAG', lead: 'LEAD' };
  const argument = c.function === 'ntile' ? String(c.buckets) : c.valueColumn === undefined ? '' : `${quote(c.valueColumn)}${c.function === 'lag' || c.function === 'lead' ? `, ${c.offset ?? 1}` : ''}`;
  const clauses = [
    ...(c.partitionBy.length ? [`PARTITION BY ${c.partitionBy.map(quote).join(', ')}`] : []),
    ...(c.orderBy.length ? [`ORDER BY ${c.orderBy.map(o => `${quote(o.column)} ${o.direction.toUpperCase()}`).join(', ')}`] : []),
    ...(['runningTotal', 'runningAverage'].includes(c.function) ? ['ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW'] : []),
    ...(['movingSum', 'movingAverage'].includes(c.function) ? [`ROWS BETWEEN ${c.frameBefore ?? 0} PRECEDING AND ${c.frameAfter ?? 0} FOLLOWING`] : []),
  ];
  return `${functions[c.function]}(${argument}) OVER (${clauses.join(' ')})`;
}
/** Preserve every other member/property of a supplied bundle during prep editing. */
export function prepBundle(resource: BundleDataSet, pipeline: PrepPipeline, original?: QsBundle): QsBundle {
  const bundle = original ? structuredClone(original) : { members: [{ path: `dataset/${resource.dataSetId}.json`, resource: structuredClone(resource) }] };
  const member = bundle.members.find(m => m.resource.resourceType === 'dataset' && m.resource.dataSetId === resource.dataSetId);
  if (!member || member.resource.resourceType !== 'dataset') throw new Error('Prepared dataset is missing from the bundle');
  member.resource.name = resource.name;
  member.resource.opensightPrep = validatePrepPipeline(pipeline);
  return bundle;
}

/** Prefixes are for configuring/repairing a step, not selecting saved output. */
export function prepPrefix(pipeline: PrepPipeline, length: number): PrepPipeline {
  const { output: _output, ...rest } = pipeline;
  return { ...rest, steps: pipeline.steps.slice(0, length) };
}
/** Compile the edited prefix, so an unrelated later draft cannot hide this step's SQL. */
export function prepStepPlan(pipeline: PrepPipeline, step: PrepStep, sources: readonly PrepSourceSummary[], context: PrepSchemaContext = {}) {
  const index = pipeline.steps.findIndex(s => s.id === step.id);
  const prefix = prepPrefix(pipeline, index < 0 ? pipeline.steps.length : index);
  return prepPlan({ ...prefix, steps: [...prefix.steps, step] }, sources, step.id, context);
}
export function prepLeftInput(pipeline: PrepPipeline, step: PrepStep): string | null {
  const index = pipeline.steps.findIndex(s => s.id === step.id);
  return step.from ?? pipeline.steps[(index < 0 ? pipeline.steps.length : index) - 1]?.id ?? null;
}
export function removePrepStep(pipeline: PrepPipeline, id: string): PrepPipeline {
  const next = { ...pipeline, steps: pipeline.steps.filter(s => s.id !== id) };
  if (pipeline.output === id) {
    const last = next.steps.at(-1)?.id;
    if (last === undefined) delete next.output;
    else next.output = last;
  }
  // Keep dangling from/join references so the author must explicitly repair them.
  return next;
}
