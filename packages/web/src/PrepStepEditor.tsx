import { ErrorBanner } from './ErrorBanner.js';
import { PrepJoinDiagnostics, type JoinDiagnosticsClient } from './PrepJoinDiagnostics.js';
import { useState, type ReactNode } from 'react';
import { PrepJoinEditor } from './PrepJoinEditor.js';
import { PrepWindowEditor } from './PrepWindowEditor.js';
import { PrepSqlView } from './PrepSqlView.js';
import { PrepColumns as Columns } from './PrepColumns.js';
import { prepName, prepTypes, type PrepColumn, type PrepStep, type PrepAggregation, type PrepJoinInput, type PrepPipeline } from '@opensight/bundle-parser/prep';
import { prepStepLabel, prepLabel, prepRefKey, prepRefLabel, prepSourceRef, prepSourceLabel, prepInstanceLabel, prepStepSourceInstance, prepMessage, type PrepSourceSummary } from './data-prep.js';
const aggregations: PrepAggregation[] = ['SUM', 'AVG', 'COUNT', 'MIN', 'MAX'];
function Select({ label, value, values, change }: { label: string; value: string; values: readonly string[]; change: (v: string) => void }) {
  return <label>{label}<select aria-label={label} value={value} onChange={e => change(e.target.value)}>{!values.includes(value) && <option value={value}>{value || 'Choose a column'}</option>}{values.map(v => <option key={v} value={v}>{v}</option>)}</select></label>;
}
export function PrepSourcePicker({ label, value, sources, change }: { label: string; value: PrepJoinInput; sources: readonly PrepSourceSummary[]; change: (ref: PrepJoinInput) => void }) {
  const key = prepRefKey(value);
  return <label>{label}<select aria-label={label} value={key} onChange={e => { const source = sources.find(s => prepRefKey(prepSourceRef(s)) === e.target.value); if (source) change(prepSourceRef(source)); }}>
    {!sources.some(s => prepRefKey(prepSourceRef(s)) === key) && <option value={key}>{prepRefLabel(value) || 'Choose a source'}</option>}
    {sources.map(s => <option key={prepRefKey(prepSourceRef(s))} value={prepRefKey(prepSourceRef(s))} disabled={!s.available}>{prepSourceLabel(s)}{!s.available ? ` (${s.errorCode ?? 'unavailable'})` : ''}</option>)}
  </select></label>;
}
function Text({ label, value, change }: { label: string; value: string; change: (v: string) => void }) { return <label>{label}<input value={value} onChange={e => change(e.target.value)} /></label>; }
export function PrepStepEditor({ diagnosticsClient, datasetId, step, columns: inputColumns, sources, pipeline, schemaContext, apply, cancel, validate }: { diagnosticsClient?: JoinDiagnosticsClient; datasetId?: string; step: PrepStep; columns: readonly PrepColumn[]; sources: readonly PrepSourceSummary[]; pipeline?: PrepPipeline; schemaContext?: import('./data-prep.js').PrepSchemaContext; apply: (step: PrepStep) => void; cancel: () => void; validate?: (step: PrepStep) => void }) {
  const [edited, setEdited] = useState<PrepStep>(() => structuredClone(step));
  const index = pipeline?.steps.findIndex(s => s.id === step.id) ?? -1;
  const earlier = pipeline?.steps.slice(0, index < 0 ? pipeline.steps.length : index) ?? [];
  const left = edited.from ?? earlier.at(-1)?.id;
  const columns = sources.find(s => left === undefined && pipeline ? prepRefKey(prepSourceRef(s)) === prepRefKey(pipeline.input) : typeof s.ref === 'object' && 'step' in s.ref && s.ref.step === left)?.columns ?? inputColumns;
  const names = columns.map(c => c.name), sourceIds = sources.filter(s => !s.ref || typeof s.ref === 'string').map(s => s.id);
  const leftInput = pipeline ? <label>{edited.kind === 'join' ? 'Left table' : 'Left input'}<select aria-label={edited.kind === 'join' ? 'Left table' : 'Left input'} value={edited.from ?? ''} onChange={e => {
    const next = { ...edited };
    if (e.target.value === '') delete next.from;
    else next.from = e.target.value;
    setEdited(next);
  }}><option value="">{earlier.length ? `Previous step · ${prepStepLabel(earlier.at(-1)!)} (default)` : `${prepRefLabel(pipeline.input)} (default)`}</option>{edited.from && !earlier.some(s => s.id === edited.from) && <option value={edited.from}>Invalid reference · {edited.from}</option>}{earlier.map(s => <option key={s.id} value={s.id}>{prepLabel(s.kind)} · {s.name ?? s.id}</option>)}</select></label> : <span>Left table</span>;
  let fields: ReactNode;
  switch (edited.kind) {
    case 'dateSpine': {
      const c = edited.config;
      fields = <>
        <p>This step replaces the input rows with a single date column. Join it to your data to keep dates with no matches.</p>
        <label>Start date<input type="date" value={c.start} onChange={e => setEdited({ ...edited, config: { ...c, start: e.target.value } })} /></label>
        <label>End date<input type="date" value={c.end} onChange={e => setEdited({ ...edited, config: { ...c, end: e.target.value } })} /></label>
        <Select label="Grain" value={c.grain} values={['day', 'week', 'month']} change={grain => setEdited({ ...edited, config: { ...c, grain: grain as typeof c.grain } })} />
        <Text label="Column name" value={c.column} change={column => setEdited({ ...edited, config: { ...c, column } })} />
        <p>Dates start at midnight UTC and include the end date if a step lands on it. Limit of 10,000 rows.</p>
      </>; break;
    }
    case 'changeType': { const c = edited.config; fields = <><Select label="Column" value={c.column} values={names} change={column => setEdited({ ...edited, config: { ...c, column } })} /><Select label="New type" value={c.type} values={prepTypes} change={type => setEdited({ ...edited, config: { ...c, type: type as typeof c.type } })} /><p>Invalid text conversions become null. Integer conversion truncates decimals.</p></>; break; }
    case 'rename': { const c = edited.config; fields = <><Select label="Column" value={c.column} values={names} change={column => setEdited({ ...edited, config: { ...c, column } })} /><Text label="New name" value={c.name} change={name => setEdited({ ...edited, config: { ...c, name } })} /></>; break; }
    case 'select': { const c = edited.config; fields = <Columns label="Keep columns" columns={columns} selected={c.columns} change={columns => setEdited({ ...edited, config: { columns } })} />; break; }
    case 'calculate': { const c = edited.config; fields = <><Text label="Column name" value={c.name} change={name => setEdited({ ...edited, config: { ...c, name } })} /><label>Expression<textarea aria-label="Expression" rows={5} value={c.expression} placeholder="{revenue} * 0.9" onChange={e => setEdited({ ...edited, config: { ...c, expression: e.target.value } })} /></label><p>Use row functions and {'{column}'} references. Calculations run in step order. Use Aggregate for totals.</p></>; break; }
    case 'window': fields = <PrepWindowEditor config={edited.config} columns={columns} change={config => setEdited({ ...edited, config })} />; break;
    case 'filter': {
      const c = edited.config;
      fields = <>{c.filters.map((f, i) => {
        const numeric = ['INTEGER', 'DECIMAL'].includes(columns.find(col => col.name === f.columnName)?.type ?? '');
        const update = (next: typeof f) => setEdited({ ...edited, config: { filters: c.filters.map((old, n) => n === i ? next : old) } });
        return <fieldset key={i}><legend>Condition {i + 1} (AND)</legend><Select label="Column" value={f.columnName} values={names} change={columnName => update({ columnName, values: [] })} /><Select label="Operator" value={'values' in f ? 'IN' : f.operator ?? 'EQUALS'} values={['IN','EQUALS','GREATER_THAN_OR_EQUAL_TO','LESS_THAN_OR_EQUAL_TO']} change={op => update(op === 'IN' ? { columnName: f.columnName, values: [] } : { columnName: f.columnName, operator: op as typeof f.operator, value: numeric ? 0 : '' })} />{'values' in f ? <label>Values (one per line)<textarea value={f.values.join('\n')} onChange={e => update({ ...f, values: e.target.value === '' ? [] : e.target.value.split('\n') })} /></label> : <Text label="Value" value={String(f.value)} change={value => update({ ...f, value })} />}<button type="button" onClick={() => setEdited({ ...edited, config: { filters: c.filters.filter((_, n) => n !== i) } })}>Remove condition</button></fieldset>;
      })}<button type="button" onClick={() => setEdited({ ...edited, config: { filters: [...c.filters, { columnName: names[0] ?? '', values: [] }] } })}>Add condition</button><p>An empty value list matches no rows. Nulls never match. Dates use ISO UTC values.</p></>; break;
    }
    case 'aggregate': {
      const c = edited.config;
      fields = <><Columns label="Group by" columns={columns} selected={c.groupBy} change={groupBy => setEdited({ ...edited, config: { ...c, groupBy } })} />{c.measures.map((m, i) => {
        const update = (next: typeof m) => setEdited({ ...edited, config: { ...c, measures: c.measures.map((v, n) => n === i ? next : v) } });
        return <fieldset key={i}><legend>Measure {i + 1}</legend><Select label="Column" value={m.column} values={names} change={column => update({ ...m, column })} /><Select label="Aggregation" value={m.aggregation} values={aggregations} change={aggregation => update({ ...m, aggregation: aggregation as PrepAggregation })} /><Text label="Output name" value={m.name} change={name => update({ ...m, name })} /><button type="button" onClick={() => setEdited({ ...edited, config: { ...c, measures: c.measures.filter((_, n) => n !== i) } })}>Remove measure</button></fieldset>;
      })}<button type="button" onClick={() => setEdited({ ...edited, config: { ...c, measures: [...c.measures, { column: names[0] ?? '', name: `measure_${c.measures.length + 1}`, aggregation: 'COUNT' }] } })}>Add measure</button></>; break;
    }
    case 'append': { const c = edited.config; fields = <><Select label="Append source" value={c.source} values={sourceIds} change={source => setEdited({ ...edited, config: { ...c, source } })} /><Select label="Duplicates" value={c.duplicates === 'dedupe' ? 'Remove duplicate rows' : 'Keep all rows'} values={['Keep all rows', 'Remove duplicate rows']} change={choice => setEdited({ ...edited, config: { ...c, duplicates: choice === 'Remove duplicate rows' ? 'dedupe' : 'keep' } })} /><p>Names and types must match. Columns align by name; duplicate removal compares the full output row.</p></>; break; }
    case 'join': {
      const c = edited.config, rightColumns = sources.find(s => prepRefKey(prepSourceRef(s)) === prepRefKey(c.source))?.columns ?? [], right = rightColumns.map(c => c.name);
      const rightSourceName = pipeline ? prepInstanceLabel(prepRefLabel(c.source), prepStepSourceInstance(pipeline, edited)) : prepRefLabel(c.source);
      const outputs = c.columns ?? right.map(column => ({ column, name: `${c.prefix}${column}` }));
      const { columns: _columns, prefix: _prefix, ...conditions } = c;
      const explicit = (columns: { column: string; name: string }[]) => setEdited({ ...edited, config: { ...conditions, columns } });
      fields = <PrepJoinEditor key={JSON.stringify([left, c.source])} config={c} leftColumns={columns} rightColumns={rightColumns} leftInput={leftInput}
        rightInput={<PrepSourcePicker label={`Right table · ${rightSourceName}`} value={c.source} sources={sources} change={source => setEdited({ ...edited, config: { ...c, source } })} />}
        change={config => setEdited({ ...edited, config })} outputs={<>
      <Select label="Right output mode" value={c.columns ? 'Explicit aliases' : 'All columns with prefix'} values={['All columns with prefix', 'Explicit aliases']} change={mode => mode === 'Explicit aliases' ? explicit(outputs) : setEdited({ ...edited, config: { ...conditions, prefix: 'joined_' } })} />
      {c.columns ? <>{c.columns.map((col, i) => {
        const update = (next: typeof col) => explicit(outputs.map((v, n) => n === i ? next : v));
        return <fieldset key={i}><legend>Right output {i + 1}</legend><Select label="Right column to include" value={col.column} values={right} change={column => update({ ...col, column })} /><Text label="Output name" value={col.name} change={name => update({ ...col, name })} /><button type="button" onClick={() => explicit(outputs.filter((_, n) => n !== i))}>Remove output</button></fieldset>;
      })}<button type="button" onClick={() => explicit([...outputs, { column: right[0] ?? '', name: `joined_${outputs.length + 1}` }])}>Add right output</button></> : <><Text label="Right column prefix" value={c.prefix} change={prefix => setEdited({ ...edited, config: { ...c, prefix } })} /><p className="prep-output-names">Right output columns: {outputs.map(c => c.name).join(', ') || 'Choose a right source'}</p></>}
      </>} />; break;
    }
    case 'pivot': {
      const c = edited.config, numeric = ['INTEGER','DECIMAL'].includes(columns.find(col => col.name === c.column)?.type ?? '');
      fields = <><Columns label="Group by" columns={columns} selected={c.groupBy} change={groupBy => setEdited({ ...edited, config: { ...c, groupBy } })} /><Select label="Pivot column" value={c.column} values={names} change={column => setEdited({ ...edited, config: { ...c, column } })} /><Select label="Value column" value={c.value} values={names} change={value => setEdited({ ...edited, config: { ...c, value } })} /><Select label="Aggregation" value={c.aggregation} values={aggregations} change={aggregation => setEdited({ ...edited, config: { ...c, aggregation: aggregation as PrepAggregation } })} />{c.values.map((v,i) => {
        const update = (next: typeof v) => setEdited({ ...edited, config: { ...c, values: c.values.map((old,n) => n === i ? next : old) } });
        return <fieldset key={i}><legend>Pivot output {i + 1}</legend><Text label="Pivot value" value={String(v.value)} change={value => update({ ...v, value })} /><Text label="Output name" value={v.name} change={name => update({ ...v, name })} /><button type="button" onClick={() => setEdited({ ...edited, config: { ...c, values: c.values.filter((_,n) => n !== i) } })}>Remove pivot output</button></fieldset>;
      })}<button type="button" onClick={() => setEdited({ ...edited, config: { ...c, values: [...c.values, { value: numeric ? 0 : '', name: `pivot_${c.values.length + 1}` }] } })}>Add pivot output</button><p>Only these explicit values contribute to pivot measures. Unlisted values contribute no measure.</p></>; break;
    }
    case 'unpivot': { const c = edited.config; fields = <><Columns label="Unpivot columns" columns={columns} selected={c.columns} change={columns => setEdited({ ...edited, config: { ...c, columns } })} /><Text label="Name column" value={c.nameColumn} change={nameColumn => setEdited({ ...edited, config: { ...c, nameColumn } })} /><Text label="Value column" value={c.valueColumn} change={valueColumn => setEdited({ ...edited, config: { ...c, valueColumn } })} /><p>Selected columns must have the same type. Null values are kept.</p></>; break; }
  }
  const configured = (): PrepStep => {
    const value = (raw: string | number, column: string): string | number => typeof raw === 'string' && raw.trim() && ['INTEGER', 'DECIMAL'].includes(columns.find(c => c.name === column)?.type ?? '') ? Number(raw) : raw;
    if (edited.kind === 'filter') return { ...edited, config: { filters: edited.config.filters.map(f => 'value' in f ? { ...f, value: value(f.value, f.columnName) } : { ...f, values: f.values.map(v => value(v, f.columnName)) }) } };
    if (edited.kind === 'pivot') return { ...edited, config: { ...edited.config, values: edited.config.values.map(v => ({ ...v, value: value(v.value, edited.config.column) })) } };
    return edited;
  };
  let problem = '';
  try {
    if (Object.hasOwn(edited, 'name')) prepName(edited.name, 'Step name');
    if (validate) validate(configured());
  } catch (e) { problem = prepMessage(e); }
  return <form className="prep-step-editor" onSubmit={e => { e.preventDefault(); if (!problem) apply(configured()); }}><h3>{prepLabel(edited.kind)}</h3><label>Step name (optional)<input type="text" value={edited.name ?? ''} title="Leave blank for the automatic label. Names must be 1–128 characters with no control characters or leading/trailing whitespace." maxLength={128} placeholder={prepLabel(edited.kind)} onChange={e => {
    const next = { ...edited };
    if (e.target.value === '') delete next.name;
    else next.name = e.target.value;
    setEdited(next);
  }} /></label>{edited.kind !== 'join' && leftInput}{fields}{edited.kind === 'join' && pipeline && <PrepJoinDiagnostics pipeline={pipeline} step={configured()} sources={sources} context={schemaContext} client={diagnosticsClient} datasetId={datasetId} />}{problem && <ErrorBanner className="prep-error">{problem}</ErrorBanner>}{pipeline && <PrepSqlView pipeline={pipeline} step={configured()} sources={sources} context={schemaContext} />}<div className="prep-actions"><button type="submit" disabled={!!problem}>Apply step</button><button type="button" onClick={cancel}>Cancel</button></div></form>;
}
