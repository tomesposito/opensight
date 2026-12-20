import { PREP_JOIN_SAMPLE_LIMIT } from './prep-join-diagnostics.js';
import { rowFilterSql } from './row-filter.js';
import { validatePrepPipeline, validatePrepDateSpineConfig, prepFail, prepName, prepTypes, type PrepColumn, type PrepPipeline, type PrepType, type PrepJoinInput, type PrepJoinKey, type PrepJoinRange } from '@opensight/bundle-parser/prep';
import { connectorDefinition, connectorDialect } from './connectors.js';
import { parseExpression, expressionSql } from './expressions.js';
import { compilePrepWindow } from './prep-window.js';
import type { ScalarType } from './types.js';
import { quoteIdentifier as q } from './validation.js';

export interface PrepSource {
  id: string; connectorId: string; table: string; schema?: string; columns: readonly PrepColumn[];
  /** Caller-owned authorization result. Imported metadata cannot grant access. */
  security: 'unrestricted' | 'protected';
}
/** Prepared definitions are supplied by the trusted host, never by source assertions. */
export interface PrepDataset { id: string; pipeline: PrepPipeline; materialized?: PrepSource }
export interface PrepCompileOptions {
  dialect?: PrepPlan['dialect']; through?: string | null; limit?: number; now?: string;
  datasets?: readonly PrepDataset[]; datasetId?: string;
  /** Trusted executor output bound, never accepted by the preview HTTP route. */
  executionLimit?: number;
}
export interface PrepPlan {
  dialect: 'duckdb' | 'postgres'; pipeline: PrepPipeline; columns: PrepColumn[];
  stages: { id: string; columns: PrepColumn[] }[]; sql: string; parameters: (string | number)[];
  limit: number; through: string | null;
}
export function prepColumns(columns: readonly PrepColumn[], path: string): PrepColumn[] {
  if (!Array.isArray(columns) || !columns.length || columns.length > 256) prepFail('PREP_SCHEMA_MISMATCH', path, 'Expected 1–256 columns');
  const seen = new Set<string>();
  for (const c of columns) {
    if (!c || !prepTypes.includes(c.type)) prepFail('PREP_SCHEMA_MISMATCH', path, 'Unsupported column type');
    if (typeof c.name !== 'string' || !c.name.trim() || c.name !== c.name.trim() || c.name.length > 128 || /[\x00-\x1f]/.test(c.name)) prepFail('PREP_SCHEMA_MISMATCH', path, 'Output names must contain 1–128 characters without control characters');
    if (seen.has(c.name.toLowerCase())) prepFail('PREP_SCHEMA_MISMATCH', path, 'Duplicate or case-ambiguous output columns');
    seen.add(c.name.toLowerCase());
  }
  return columns.map(c => ({ ...c }));
}
export function prepSource(id: string, sources: readonly PrepSource[], dialect: PrepPlan['dialect']): PrepSource {
  const matching = sources.filter(s => s.id === id);
  if (matching.length !== 1) prepFail('PREP_SOURCE_NOT_FOUND', '$.input', 'Source is missing or ambiguous');
  const source = matching[0]!;
  if (source.security !== 'unrestricted') prepFail('PREP_SECURITY_REJECTED', '$.input', 'Protected or unresolved source requires security-aware preparation');
  connectorDefinition(source.connectorId);
  if (connectorDialect(source.connectorId) !== dialect) prepFail('UNSUPPORTED_PREP_STEP', '$.input', 'Sources must use the same supported connector dialect');
  prepName(source.table, '$.source.table'); if (source.schema !== undefined) prepName(source.schema, '$.source.schema');
  prepColumns(source.columns, '$.source.columns');
  return source;
}
const relation = (s: PrepSource): string => s.schema ? `${q(s.schema)}.${q(s.table)}` : q(s.table);
export function compilePrep(raw: unknown, sources: readonly PrepSource[], options: PrepCompileOptions = {}): PrepPlan {
  return compile(raw, sources, options);
}
export interface PrepJoinSamplePlan extends PrepPlan { sampleSources: PrepSource[] }
/** Bounds every physical input BEFORE transformations, then probes each join input.
 * The ordinary preview compiler never enters this mode. */
export function compilePrepJoinSample(raw: unknown, sources: readonly PrepSource[], step: string, options: PrepCompileOptions = {}): PrepJoinSamplePlan {
  return compile(raw, sources, options, step) as PrepJoinSamplePlan;
}
function compile(raw: unknown, sources: readonly PrepSource[], options: PrepCompileOptions, diagnosticStep?: string): PrepPlan | PrepJoinSamplePlan {
  const pipeline = validatePrepPipeline(raw), dialect = options.dialect ?? 'duckdb', limit = options.limit ?? 100;
  if (!['duckdb', 'postgres'].includes(dialect)) prepFail('UNSUPPORTED_PREP_STEP', '$.dialect', 'Only DuckDB and Postgres preparation is supported');
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) prepFail('PREP_LIMIT_EXCEEDED', '$.limit', 'Preview limit must be 1–500 rows');
  if (options.executionLimit !== undefined && (!Number.isSafeInteger(options.executionLimit) || options.executionLimit < 1)) prepFail('PREP_LIMIT_EXCEEDED', '$.executionLimit', 'Invalid execution limit');
  const through = options.through === undefined ? pipeline.output ?? pipeline.steps.at(-1)?.id ?? null : options.through;
  if (through !== null && !pipeline.steps.some(s => s.id === through)) prepFail('PREP_NOT_FOUND', '$.through', 'Step not found');
  // Never shadow a caller-owned physical table with a generated CTE name.
  let prefix = '__prep_'; while (sources.some(s => s.table.toLowerCase().startsWith(prefix))) prefix += '_';
  const ctes: string[] = [], parameters: (string | number)[] = [], stages: PrepPlan['stages'] = [];
  const now = options.now ?? new Date().toISOString();
  type Stage = { from: string; columns: PrepColumn[]; nesting: number; inputs: string[] };
  const datasets = options.datasets ?? [], cache = new Map<string, Stage>();
  const active = new Set<string>(options.datasetId ? [options.datasetId] : []);
  let totalSteps = 0, selectedFrom = '', selectedColumns: PrepColumn[] = [];
  const bind = (value: string | number): string => { parameters.push(value); return `$${parameters.length}`; };
  let selectedParameters = 0, selectedCtes = 0;
  const sampled = new Map<string, { source: PrepSource; from: string }>();
  let diagnostic: { left: Stage; right: Stage; keys: PrepJoinKey[]; range?: PrepJoinRange; on: string; ctes: number; parameters: number } | undefined;
  const physical = (source: PrepSource, path: string): Stage => {
    let from = relation(source);
    if (diagnosticStep !== undefined) {
      let sample = sampled.get(source.id);
      if (!sample) {
        const name = q(`${prefix}${ctes.length}`);
        ctes.push(`${name} AS MATERIALIZED (SELECT * FROM ${from} LIMIT ${PREP_JOIN_SAMPLE_LIMIT + 1})`);
        sample = { source, from: name }; sampled.set(source.id, sample);
      }
      from = `(SELECT * FROM ${sample.from} LIMIT ${PREP_JOIN_SAMPLE_LIMIT})`;
    }
    return { from, columns: prepColumns(source.columns, path), nesting: 0, inputs: [source.id] };
  };
  function resolve(ref: PrepJoinInput, previous: Map<string, Stage>, path: string, depth: number): Stage {
    if (typeof ref === 'string') {
      const source = prepSource(ref, sources, dialect);
      return physical(source, path);
    }
    if ('step' in ref) return previous.get(ref.step) ?? prepFail('INVALID_PREP_PIPELINE', path, `Join source must reference an earlier step: ${ref.step}`);
    if (active.has(ref.dataset)) prepFail('INVALID_PREP_PIPELINE', path, `Prepared dataset cycle: ${ref.dataset}`);
    if (depth >= 16) prepFail('PREP_LIMIT_EXCEEDED', path, 'At most 16 nested prepared datasets');
    const cached = cache.get(ref.dataset);
    if (cached) {
      if (depth + cached.nesting > 16) prepFail('PREP_LIMIT_EXCEEDED', path, 'At most 16 nested prepared datasets');
      return cached;
    }
    const matches = datasets.filter(d => d.id === ref.dataset);
    if (matches.length !== 1) prepFail('PREP_SOURCE_NOT_FOUND', path, `Prepared dataset is missing or ambiguous: ${ref.dataset}`);
    const materialized = matches[0]!.materialized;
    if (materialized) {
      const source = prepSource(materialized.id, [materialized], dialect);
      return physical(source, path);
    }
    active.add(ref.dataset);
    const result = build(validatePrepPipeline(matches[0]!.pipeline, `${path}.dataset`), false, `${path}.dataset`, depth + 1);
    active.delete(ref.dataset);
    const nested = { ...result, nesting: result.nesting + 1 }; cache.set(ref.dataset, nested); return nested;
  }
  function build(p: PrepPipeline, root: boolean, basePath: string, depth: number): Stage {
    totalSteps += p.steps.length;
    if (totalSteps > 500) prepFail('PREP_LIMIT_EXCEEDED', basePath, 'At most 500 expanded transformation steps');
    const previous = new Map<string, Stage>();
    let { from, columns, nesting, inputs } = resolve(p.input, previous, `${basePath}.input`, depth);
    const inputStage = { from, columns, nesting, inputs };
    const select = () => { selectedFrom = from; selectedColumns = columns; selectedParameters = parameters.length; selectedCtes = ctes.length; };
    if (root) select();
    for (const [i, step] of p.steps.entries()) {
      if (step.from !== undefined) ({ from, columns, nesting, inputs } = previous.get(step.from)!);
      const path = `${basePath}.steps[${i}].config`;
      const column = (name: string, cols = columns): PrepColumn => cols.find(c => c.name === name) ?? prepFail('PREP_SCHEMA_MISMATCH', path, `Unknown column: ${name}`);
      const measure = (name: string, aggregation: string): PrepColumn => {
        const c = column(name);
        if (['SUM', 'AVG'].includes(aggregation) && !['INTEGER', 'DECIMAL'].includes(c.type) || c.type === 'BOOLEAN' && aggregation !== 'COUNT') prepFail('PREP_SCHEMA_MISMATCH', path, 'Invalid aggregation for column type');
        return { name, type: aggregation === 'COUNT' ? 'INTEGER' : ['SUM', 'AVG'].includes(aggregation) ? 'DECIMAL' : c.type };
      };
      const aggregateSql = (value: string, aggregation: string): string => ['SUM', 'AVG'].includes(aggregation) ? `${aggregation}(CAST(${value} AS ${dialect === 'postgres' ? 'DOUBLE PRECISION' : 'DOUBLE'}))` : `${aggregation}(${value})`;
      let sql: string;
      switch (step.kind) {
        case 'changeType': {
          const c = column(step.config.column), type = step.config.type;
          const types: Record<PrepType, string> = { INTEGER: 'BIGINT', DECIMAL: dialect === 'postgres' ? 'DOUBLE PRECISION' : 'DOUBLE', STRING: 'VARCHAR', DATETIME: 'TIMESTAMP', BOOLEAN: 'BOOLEAN' };
          // Integer conversion truncates toward zero; text parsing follows the shared scalar library.
          const value = type === 'INTEGER' && c.type === 'DECIMAL' ? `TRUNC(${q(c.name)})` : q(c.name);
          if (type !== c.type && !(type === 'STRING' || ['INTEGER', 'DECIMAL'].includes(type) && ['INTEGER', 'DECIMAL', 'STRING'].includes(c.type) || type === 'DATETIME' && c.type === 'STRING' || type === 'BOOLEAN' && c.type === 'STRING')) prepFail('UNSUPPORTED_PREP_STEP', path, 'Unsupported type conversion');
          const conversion = type === 'STRING' && ['INTEGER', 'DECIMAL'].includes(c.type) ? 'toString' : c.type === 'STRING' && type !== 'STRING' ? type === 'INTEGER' ? 'parseInt' : type === 'DECIMAL' ? 'parseDecimal' : type === 'DATETIME' ? 'parseDate' : undefined : undefined;
          const parsed = conversion ? expressionSql(parseExpression(`${conversion}({value})`, path, { bind: () => ({ scalarType: scalarType(c.type), nullable: true }) }), dialect, bind).replaceAll(q('value'), q(c.name)) : undefined;
          const converted = parsed ?? (c.type === 'STRING' && type === 'BOOLEAN' ? `CASE WHEN ${q(c.name)} = 'true' THEN TRUE WHEN ${q(c.name)} = 'false' THEN FALSE END` : c.type === 'DATETIME' && type === 'STRING' ? timestamp(q(c.name), dialect) : c.type === 'BOOLEAN' && type === 'STRING' ? `CASE WHEN ${q(c.name)} THEN 'true' WHEN NOT ${q(c.name)} THEN 'false' END` : `CAST(${value} AS ${types[type]})`);
          sql = `SELECT ${columns.map(col => col.name === c.name ? `${converted} AS ${q(col.name)}` : q(col.name)).join(', ')} FROM ${from}`;
          columns = columns.map(col => col.name === c.name ? { ...col, type } : col); break;
        }
        case 'rename': {
          column(step.config.column);
          sql = `SELECT ${columns.map(c => `${q(c.name)}${c.name === step.config.column ? ` AS ${q(step.config.name)}` : ''}`).join(', ')} FROM ${from}`;
          columns = columns.map(c => c.name === step.config.column ? { ...c, name: step.config.name } : c); break;
        }
        case 'select': {
          columns = step.config.columns.map(name => column(name)); sql = `SELECT ${columns.map(c => q(c.name)).join(', ')} FROM ${from}`; break;
        }
        case 'filter': {
          const predicates = step.config.filters.map(f => {
            const c = column(f.columnName), values = 'value' in f ? [f.value] : f.values;
            if (c.type === 'BOOLEAN' || values.some(v => ['INTEGER', 'DECIMAL'].includes(c.type) ? typeof v !== 'number' : typeof v !== 'string')) prepFail('PREP_SCHEMA_MISMATCH', path, 'Filter values must match the column type');
            if (c.type === 'DATETIME' && values.some(v => typeof v !== 'string' || !/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d(?:\.\d{1,3})?Z)?$/.test(v) || !Number.isFinite(Date.parse(v)) || new Date(v).toISOString().slice(0,10) !== v.slice(0,10))) prepFail('PREP_SCHEMA_MISMATCH', path, 'Expected an ISO date or UTC timestamp');
            return rowFilterSql({ ...f, path, scalarType: scalarType(c.type) }, dialect, bind);
          });
          sql = `SELECT * FROM ${from} WHERE ${predicates.join(' AND ')}`; break;
        }
        case 'calculate': {
          const expression = parseExpression(step.config.expression, path, { now, bind: name => ({ scalarType: scalarType(column(name).type), nullable: true }) });
          if (expression.level !== 'row') prepFail('UNSUPPORTED_PREP_STEP', path, 'Prep calculated columns require row expressions; use Aggregate for grouping. Visual table and level-aware calculations belong to visual post-processing');
          if (expression.scalarType === 'unknown') prepFail('PREP_SCHEMA_MISMATCH', path, 'Calculated column must have a known scalar type');
          sql = `SELECT *, ${expressionSql(expression, dialect, bind)} AS ${q(step.config.name)} FROM ${from}`;
          const type: PrepType = expression.scalarType === 'number' ? 'DECIMAL' : expression.scalarType === 'datetime' ? 'DATETIME' : expression.scalarType === 'boolean' ? 'BOOLEAN' : 'STRING';
          columns = [...columns, { name: step.config.name, type }]; break;
        }
        case 'window': {
          const result = compilePrepWindow(step.config, columns, dialect, path);
          sql = `SELECT *, ${result.sql} AS ${q(step.config.name)} FROM ${from}`;
          columns = [...columns, { name: step.config.name, type: result.type }]; break;
        }
        case 'aggregate': {
          const c = step.config, groups = c.groupBy.map(name => column(name));
          const measures = c.measures.map(m => ({ ...measure(m.column, m.aggregation), name: m.name }));
          const projections = [...groups.map(g => q(g.name)), ...c.measures.map(m => `${aggregateSql(q(m.column), m.aggregation)} AS ${q(m.name)}`)];
          sql = `SELECT ${projections.join(', ')} FROM ${from}${groups.length ? ` GROUP BY ${groups.map(g => q(g.name)).join(', ')}` : ''}`;
          columns = [...groups, ...measures]; break;
        }
        case 'dateSpine': {
          const c = step.config;
          validatePrepDateSpineConfig(c, path);
          if (columns.some(col => col.name.toLowerCase() === c.column.toLowerCase())) prepFail('PREP_SCHEMA_MISMATCH', `${path}.column`, 'Date spine column conflicts with an input column');
          const interval = { day: '1 day', week: '7 days', month: '1 month' }[c.grain];
          sql = `SELECT spine.dt AS ${q(c.column)} FROM generate_series(CAST(${bind(c.start)} AS TIMESTAMP), CAST(${bind(c.end)} AS TIMESTAMP), INTERVAL '${interval}') AS spine(dt)`;
          columns = [{ name: c.column, type: 'DATETIME' }];
          inputs = []; // Generated rows cannot inherit truncation from the preceding source.
          break;
        }
        case 'join': {
          const c = step.config, right = resolve(c.source, previous, `${path}.source`, depth);
          nesting = Math.max(nesting, right.nesting);
          const keys = c.keys ?? [];
          const predicates = keys.map((k, n) => {
            const leftCol = column(k.left), rightCol = column(k.right, right.columns);
            if (leftCol.type !== rightCol.type) prepFail('PREP_SCHEMA_MISMATCH', `${path}.keys[${n}]`, `Join keys must have identical types: ${k.left} (${leftCol.type}) and ${k.right} (${rightCol.type})`);
            return `l.${q(k.left)} = r.${q(k.right)}`;
          });
          if (c.range) {
            const { left, rightLow, rightHigh, inclusive = 'both' } = c.range;
            const value = column(left), low = column(rightLow, right.columns), high = column(rightHigh, right.columns);
            if (value.type !== low.type || value.type !== high.type) prepFail('PREP_SCHEMA_MISMATCH', `${path}.range`, `Range columns must have identical types: ${left} (${value.type}), ${rightLow} (${low.type}) and ${rightHigh} (${high.type})`);
            predicates.push(`l.${q(left)} ${inclusive === 'both' || inclusive === 'low' ? '>=' : '>'} r.${q(rightLow)}`,
              `l.${q(left)} ${inclusive === 'both' || inclusive === 'high' ? '<=' : '<'} r.${q(rightHigh)}`);
          }
          const on = predicates.join(' AND ');
          if (root && step.id === diagnosticStep) {
            diagnostic = { left: { from, columns, nesting, inputs }, right, keys, range: c.range, on, ctes: ctes.length, parameters: parameters.length };
          }
          inputs = [...new Set([...inputs, ...right.inputs])];
          const outputs = c.columns ?? right.columns.map(col => ({ column: col.name, name: `${c.prefix}${col.name}` }));
          const added = outputs.map(c => ({ ...column(c.column, right.columns), name: c.name }));
          const rightFields = outputs.map(c => `r.${q(c.column)} AS ${q(c.name)}`);
          // Postgres requires a hashable or mergeable key for native FULL JOIN.
          const fullRange = dialect === 'postgres' && c.joinType === 'full' && !keys.length;
          const joinType = fullRange ? 'LEFT' : c.joinType.toUpperCase();
          sql = `SELECT ${[...columns.map(c => `l.${q(c.name)}`), ...rightFields].join(', ')} FROM ${from} l ${joinType} JOIN ${right.from} r ON ${on}`;
          if (fullRange) sql += ` UNION ALL SELECT ${[...columns.map(() => 'NULL'), ...rightFields].join(', ')} FROM ${right.from} r WHERE NOT EXISTS (SELECT 1 FROM ${from} l WHERE ${on})`;
          columns = [...columns, ...added]; break;
        }
        case 'append': {
          const right = prepSource(step.config.source, sources, dialect);
          const rightStage = physical(right, path); inputs = [...new Set([...inputs, ...rightStage.inputs])];
          if (right.columns.length !== columns.length || columns.some(c => !right.columns.some(r => r.name === c.name && r.type === c.type))) prepFail('PREP_SCHEMA_MISMATCH', path, 'Append requires identical names and types; column order is matched by name');
          const projection = columns.map(c => q(c.name)).join(', ');
          sql = `SELECT ${projection} FROM ${from} UNION${step.config.duplicates === 'dedupe' ? '' : ' ALL'} SELECT ${projection} FROM ${rightStage.from}`; break;
        }
        case 'pivot': {
          const c = step.config, key = column(c.column), groups = c.groupBy.map(name => column(name)), result = measure(c.value, c.aggregation);
          if (key.type === 'BOOLEAN' || key.type === 'DATETIME') prepFail('UNSUPPORTED_PREP_STEP', path, 'Pivot keys must be string or numeric');
          if (c.values.some(v => typeof v.value !== (key.type === 'STRING' ? 'string' : 'number')) || new Set(c.values.map(v => JSON.stringify(v.value))).size !== c.values.length) prepFail('PREP_SCHEMA_MISMATCH', path, 'Pivot values must be unique and match the key type');
          const projections = [...groups.map(g => q(g.name)), ...c.values.map(v => `${aggregateSql(`CASE WHEN ${q(c.column)} = ${bind(v.value)} THEN ${q(c.value)} END`, c.aggregation)} AS ${q(v.name)}`)];
          sql = `SELECT ${projections.join(', ')} FROM ${from}${groups.length ? ` GROUP BY ${groups.map(g => q(g.name)).join(', ')}` : ''}`;
          columns = [...groups, ...c.values.map(v => ({ name: v.name, type: result.type }))]; break;
        }
        case 'unpivot': {
          const c = step.config, values = c.columns.map(name => column(name)), kept = columns.filter(col => !c.columns.includes(col.name));
          if (values.some(v => v.type !== values[0]!.type)) prepFail('PREP_SCHEMA_MISMATCH', path, 'Unpivot columns must have identical types');
          sql = values.map(v => `SELECT ${[...kept.map(c => q(c.name)), `${bind(v.name)} AS ${q(c.nameColumn)}`, `${q(v.name)} AS ${q(c.valueColumn)}`].join(', ')} FROM ${from}`).join(' UNION ALL ');
          columns = [...kept, { name: c.nameColumn, type: 'STRING' }, { name: c.valueColumn, type: values[0]!.type }]; break;
        }
        default: prepFail('UNSUPPORTED_PREP_STEP', path, 'Transformation compiler is unavailable');
      }
      columns = prepColumns(columns, path);
      from = q(`${prefix}${ctes.length}`); ctes.push(`${from} AS (${sql})`);
      previous.set(step.id, { from, columns, nesting, inputs });
      if (root) { stages.push({ id: step.id, columns }); if (step.id === through) select(); }
    }
    const output = p.output ?? p.steps.at(-1)?.id;
    // Prepared dataset references consume the selected output, even when other
    // branches were compiled afterwards for validation and stage metadata.
    const result = output === undefined ? inputStage : previous.get(output)!;
    return { ...result, nesting: Math.max(inputStage.nesting, ...[...previous.values()].map(s => s.nesting)) };
  }
  build(pipeline, true, '$.opensightPrep', 0);
  if (diagnosticStep !== undefined) {
    if (!diagnostic) prepFail('PREP_NOT_FOUND', '$.through', 'Configured join step not found');
    const d = diagnostic;
    // Counts are computed by the engine itself over the bounded samples, using
    // native comparisons on the raw column values. Shipping keys to JS — as
    // millisecond-formatted datetimes or Numbers — counted matches a real join
    // never makes (sub-millisecond timestamps, precision-sensitive decimals,
    // mixed native types), so no key value leaves the engine here.
    const keyNames = d.keys.map((_, i) => q(`key_${i}`));
    const sample = (stage: Stage, which: 'left' | 'right', tag: string) => {
      const fields = d.keys.map(k => k[which]);
      if (d.range) fields.push(...(which === 'left' ? [d.range.left] : [d.range.rightLow, d.range.rightHigh]));
      const projection = d.range ? [...new Set(fields)].map(name => q(name)) : fields.map((name, i) => `${q(name)} AS ${keyNames[i]}`);
      const raw = q(`${prefix}diag_${tag}`), rows = q(`${prefix}rows_${tag}`);
      const probes = [...new Set(stage.inputs)].map(id => `EXISTS (SELECT 1 FROM ${sampled.get(id)!.from} OFFSET ${PREP_JOIN_SAMPLE_LIMIT} LIMIT 1)`);
      const bounded = `(SELECT * FROM ${raw} LIMIT ${PREP_JOIN_SAMPLE_LIMIT}) AS bounded`;
      let id = '__row_id';
      while (fields.some(name => name.toLowerCase() === id)) id += '_';
      const sampleSql = d.range
        ? `SELECT *, ROW_NUMBER() OVER () AS ${q(id)} FROM ${bounded}`
        : `SELECT ${keyNames.join(', ')}, COUNT(*) AS ${q('n')} FROM ${bounded} GROUP BY ${keyNames.join(', ')}`;
      return { rows, id: q(id),
        ctes: [`${raw} AS MATERIALIZED (SELECT ${projection.join(', ')} FROM ${stage.from} LIMIT ${PREP_JOIN_SAMPLE_LIMIT + 1})`,
          `${rows} AS MATERIALIZED (${sampleSql})`],
        truncated: `(EXISTS (SELECT 1 FROM ${raw} OFFSET ${PREP_JOIN_SAMPLE_LIMIT} LIMIT 1)${probes.length ? ` OR ${probes.join(' OR ')}` : ''})` };
    };
    const l = sample(d.left, 'left', 'l'), r = sample(d.right, 'right', 'r');
    const eq = keyNames.map(name => `l.${name} = r.${name}`).join(' AND ');
    const count = (expr: string) => `CAST(${expr} AS BIGINT)`;
    const metrics = d.range ? rangeJoinMetrics(l, r, d.on) : `SELECT ${[
      `${count(`COALESCE((SELECT SUM(l.${q('n')} * r.${q('n')}) FROM ${l.rows} l JOIN ${r.rows} r ON ${eq}), 0)`)} AS ${q('matchedRows')}`,
      `${count(`COALESCE((SELECT SUM(l.${q('n')}) FROM ${l.rows} l WHERE NOT EXISTS (SELECT 1 FROM ${r.rows} r WHERE ${eq})), 0)`)} AS ${q('unmatchedLeft')}`,
      `${count(`COALESCE((SELECT SUM(r.${q('n')}) FROM ${r.rows} r WHERE NOT EXISTS (SELECT 1 FROM ${l.rows} l WHERE ${eq})), 0)`)} AS ${q('unmatchedRight')}`,
      // Multiplicities sum every group matching one opposing key before the
      // maximum: groups are formed in each side's native type, so two distinct
      // high-precision keys can both equal one floating-point key under the
      // database's cross-type equality — taking the largest single group
      // would report 1 for both and suppress the fan-out warning.
      `${count(`COALESCE((SELECT MAX(${q('s')}) FROM (SELECT SUM(l.${q('n')}) AS ${q('s')} FROM ${l.rows} l JOIN ${r.rows} r ON ${eq} GROUP BY ${keyNames.map(name => `r.${name}`).join(', ')}) summed), 0)`)} AS ${q('maxLeftMultiplicity')}`,
      `${count(`COALESCE((SELECT MAX(${q('s')}) FROM (SELECT SUM(r.${q('n')}) AS ${q('s')} FROM ${l.rows} l JOIN ${r.rows} r ON ${eq} GROUP BY ${keyNames.map(name => `l.${name}`).join(', ')}) summed), 0)`)} AS ${q('maxRightMultiplicity')}`,
      `${count(`COALESCE((SELECT SUM(${q('n')}) FROM ${l.rows}), 0)`)} AS ${q('leftRowsSampled')}`,
      `${count(`COALESCE((SELECT SUM(${q('n')}) FROM ${r.rows}), 0)`)} AS ${q('rightRowsSampled')}`].join(', ')}`;
    const sql = `WITH ${[...ctes.slice(0, d.ctes), ...l.ctes, ...r.ctes].join(',\n')}\nSELECT metrics.*,
      ${l.truncated} AS ${q('leftTruncated')}, ${r.truncated} AS ${q('rightTruncated')} FROM (${metrics}) AS metrics`;
    return { dialect, pipeline, stages, through: diagnosticStep, limit: PREP_JOIN_SAMPLE_LIMIT,
      columns: [{ name: 'matchedRows', type: 'INTEGER' }, { name: 'unmatchedLeft', type: 'INTEGER' }, { name: 'unmatchedRight', type: 'INTEGER' },
        { name: 'maxLeftMultiplicity', type: 'INTEGER' }, { name: 'maxRightMultiplicity', type: 'INTEGER' },
        { name: 'leftRowsSampled', type: 'INTEGER' }, { name: 'rightRowsSampled', type: 'INTEGER' },
        { name: 'leftTruncated', type: 'BOOLEAN' }, { name: 'rightTruncated', type: 'BOOLEAN' }] as PrepColumn[], parameters: parameters.slice(0, d.parameters),
      sql, sampleSources: [...sampled.values()].filter(s => ctes.slice(0, d.ctes).some(c => c.startsWith(`${s.from} AS `))).map(s => s.source) };
  }
  const projection = selectedColumns.map(c => `${c.type === 'DATETIME' ? timestamp(q(c.name), dialect) : q(c.name)} AS ${q(c.name)}`).join(', ');
  const withSql = selectedCtes ? `WITH ${ctes.slice(0, selectedCtes).join(',\n')}\n` : '';
  return { dialect, pipeline, columns: selectedColumns, stages, parameters: parameters.slice(0, selectedParameters), sql: `${withSql}SELECT ${projection} FROM ${selectedFrom} LIMIT ${options.executionLimit ?? limit + 1}`, limit, through };
}
// One inner join feeds both per-row counts. GROUPING SETS produces a row for
// each matched left ID and another for each matched right ID, even when the
// original values repeat. No expanded list of matching pairs is materialized.
function rangeJoinMetrics(l: { rows: string; id: string }, r: { rows: string; id: string }, on: string): string {
  const left = `(SELECT COUNT(*) FROM ${l.rows})`, right = `(SELECT COUNT(*) FROM ${r.rows})`;
  return `SELECT
    CAST(COALESCE(SUM(n) FILTER (WHERE lid IS NOT NULL), 0) AS BIGINT) AS "matchedRows",
    ${left} - COUNT(lid) AS "unmatchedLeft", ${right} - COUNT(rid) AS "unmatchedRight",
    COALESCE(MAX(n) FILTER (WHERE rid IS NOT NULL), 0) AS "maxLeftMultiplicity",
    COALESCE(MAX(n) FILTER (WHERE lid IS NOT NULL), 0) AS "maxRightMultiplicity",
    ${left} AS "leftRowsSampled", ${right} AS "rightRowsSampled"
    FROM (SELECT l.${l.id} AS lid, r.${r.id} AS rid, COUNT(*) AS n
          FROM ${l.rows} l JOIN ${r.rows} r ON ${on}
          GROUP BY GROUPING SETS ((l.${l.id}), (r.${r.id}))) AS matches`;
}
function timestamp(value: string, dialect: PrepPlan['dialect']): string {
  return dialect === 'postgres' ? `TO_CHAR(${value}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')` : `STRFTIME(${value}, '%Y-%m-%dT%H:%M:%S.%gZ')`;
}

const scalarType = (type: PrepType): ScalarType => type === 'STRING' ? 'string' : type === 'DATETIME' ? 'datetime' : type === 'BOOLEAN' ? 'boolean' : 'number';
