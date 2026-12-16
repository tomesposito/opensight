import { useEffect, useMemo, useState } from 'react';
import { datetime, describeInterpretation, type Interpretation } from '@opensight/o-interpreter';
import { resolveMetricPublication } from '@opensight/query-engine/browser';
import type { AuthorDraft, AuthorVisual } from './authoring.js';
import type { AuthorRows, QueryClient } from './author-query.js';
import type { Row } from './model.js';
import { LiveAuthorVisual } from './LiveAuthorVisual.js';
import { oVocabulary, prepareOVisual } from './o-authoring.js';
import { compareMembers, extractMembers, monthlyDifferences, type Comparison } from './o-followup.js';

interface Answer {
  draft: AuthorDraft;
  interpretation: Interpretation;
  client?: QueryClient;
}

const number = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 17 });
const signed = (value: number) => (value > 0 ? '+' : value < 0 ? '−' : '') + number.format(Math.abs(value));

function matchesPublication({ draft, interpretation }: Answer, key: string, metrics: AuthorRows['metrics']) {
  const expected = draft.dataset?.metrics?.find(m => m.name === interpretation.measure);
  const executed = resolveMetricPublication(key, metrics ?? []);
  if (!expected) return !executed && !interpretation.grounding.metricsUsed?.length;
  return executed?.id === expected.id && executed.version === expected.version && executed.name === expected.name
    && !interpretation.grounding.metricsUsed?.some(m => m.id !== executed.id || m.version !== executed.version);
}

export function OFollowUp({ visual, rows, metrics, onRetry, ...answer }: Answer & {
  visual: AuthorVisual; rows: Row[]; metrics: AuthorRows['metrics']; onRetry: () => void;
}) {
  const { draft, interpretation } = answer;
  const { dimensions, aggregation, measure, filters, topN } = interpretation;
  const [picks, setPicks] = useState<[string, string]>();
  const [step, setStep] = useState<'pick' | 'compare' | 'monthly'>('pick');
  const [showRows, setShowRows] = useState(false);
  const [problem, setProblem] = useState<string>();
  const key = visual.measures[0], dimension = visual.dimension;
  const values = useMemo(() => {
    if (!dimension || !key || aggregation !== 'SUM' || measure === null || dimensions.length !== 1) return;
    const members = extractMembers(rows, dimension, key);
    return 'problem' in members ? members : members.sort((a, b) => b.value - a.value);
  }, [rows, dimension, key, aggregation, measure, dimensions.length]);
  if (!values || !key || !rows.length) return null;
  const fields = oVocabulary(draft.calculatedFields, draft.dataset);
  const group = fields.find(f => f.name === dimensions[0]);
  if (!group || datetime(group)) return null;
  const date = fields.find(datetime);
  if (!matchesPublication(answer, key, metrics)) return <p role="status">The metric version could not be verified. Refresh the dashboard and ask again.</p>;
  if ('problem' in values) return <p role="status">The grouped result is incomplete. Check the filters and ask again.</p>;
  if (values.length < 2) return <p role="status">A comparison needs at least two members in this result.</p>;
  // A new query may have lost access to a member. Only a fresh execution of
  // the grouped answer can offer another comparison after that point.
  if (problem) return <section className="o-followup" aria-label="Follow up">
    <p role="status">{problem} Start over to refresh the grouped result or ask again.</p>
    <button type="button" onClick={onRetry}>Start over</button>
  </section>;

  const [a, b] = picks ?? [values[0]!.member, values[1]!.member];
  const pair = compareMembers(values, a, b);
  const select = (label: string, value: string, other: string, first: boolean) =>
    <label>{label}<select value={value} onChange={event => {
      const next = event.target.value;
      setPicks(next === other ? [b, a] : first ? [next, b] : [a, next]);
      setStep('pick');
    }}>{values.map(item => <option key={item.member} value={item.member}>{item.member}</option>)}</select></label>;

  return <section className="o-followup" aria-label="Follow up">
    <div className="o-answer-actions">
      <strong>Follow up</strong>
      <button type="button" aria-expanded={showRows} onClick={() => setShowRows(!showRows)}>View rows</button>
      <button type="button" onClick={() => { setPicks(undefined); setStep('pick'); setShowRows(false); }}>Start over</button>
    </div>
    <p>Sum of {measure} by {group.name}{topN !== null && ` · Top ${topN}`}
      {filters.map((f, index) => <span key={index}> · {f.field} {f.operator === 'year' ? 'in year' : 'is'} {f.value}</span>)}</p>
    {showRows && <div className="o-followup-rows"><table aria-label="Grouped result">
      <thead><tr><th scope="col">{group.name}</th><th scope="col">Sum of {measure}</th></tr></thead>
      <tbody>{values.map(({ member, value }) => <tr key={member}><th scope="row">{member}</th><td>{number.format(value)}</td></tr>)}</tbody>
    </table></div>}
    <div className="o-followup-members">{select('Compare', a, b, true)}{select('With', b, a, false)}</div>
    {step === 'pick' ? <button type="button" onClick={() => setStep('compare')}>How far ahead?</button>
      : 'problem' in pair ? <p role="status">Choose two available members or ask again.</p>
      : step === 'monthly' && date ? <MonthlyGap {...answer} date={date.name} pair={pair} onProblem={setProblem} />
      : <>
        <Headline pair={pair} />
        {date && <button type="button" onClick={() => setStep('monthly')}>Show the gap by month</button>}
      </>}
  </section>;
}

function Headline({ pair: { a, b, difference } }: { pair: Comparison }) {
  return <p role="status" className="o-followup-gap">
    {a.member} − {b.member}<br />{number.format(a.value)} − {number.format(b.value)} = <strong>{signed(difference)}</strong>
  </p>;
}

function checkMonthlyResult(answer: Answer, visual: AuthorVisual | undefined, pair: Comparison,
  rows: Row[] | null | undefined, metrics: AuthorRows['metrics']) {
  const key = visual?.measures[0];
  if (!key || !visual?.dimension || !visual.dateGrain) return 'Could not prepare the monthly query.';
  if (rows === undefined) return;
  if (!rows) return 'The monthly result is unavailable.';
  if (!matchesPublication(answer, key, metrics)) return 'The metric version changed or could not be verified.';
  const result = monthlyDifferences(rows, visual.dimension, visual.dateGrain.toLowerCase(), pair.a, pair.b, key);
  if ('problem' in result) return 'The monthly result is incomplete.';
  if (!result.reconciles) return 'The monthly totals do not reconcile with the grouped result.';
  return result;
}

function MonthlyGap({ pair, date, onProblem, ...answer }: Answer & { pair: Comparison; date: string; onProblem: (message: string) => void }) {
  const { draft, interpretation, client } = answer;
  const [rows, setRows] = useState<Row[] | null>();
  const [metrics, setMetrics] = useState<AuthorRows['metrics']>();
  const prepared = useMemo(() => {
    // Top N selected the members already. Ranking member-months would truncate their series.
    const fieldsUsed = [...new Set([...interpretation.grounding.fieldsUsed, date])];
    const monthly: Interpretation = { ...interpretation, dimensions: [...interpretation.dimensions, date],
      topN: null, granularity: 'MONTH', suggestedVisualType: 'table', grounding: { ...interpretation.grounding, fieldsUsed } };
    monthly.explanation = describeInterpretation(monthly);
    try {
      const { visual, calculatedFields } = prepareOVisual(monthly, draft.calculatedFields, draft.dataset);
      if (interpretation.topN !== null && visual.dimension) {
        visual.filters.push({ columnName: visual.dimension, values: [pair.a.member, pair.b.member] });
      }
      return { visual: { ...visual, id: 'o-monthly-preview' }, calculations: [...draft.calculatedFields, ...calculatedFields] };
    } catch { return undefined; }
  }, [interpretation, date, draft.calculatedFields, draft.dataset, pair.a.member, pair.b.member]);
  const result = checkMonthlyResult(answer, prepared?.visual, pair, rows, metrics);
  useEffect(() => { if (typeof result === 'string') onProblem(result); }, [result, onProblem]);
  if (typeof result === 'string' || !prepared) return null;
  return <>
    {!result ? <p role="status">Checking monthly totals…</p>
      : <>
        <Headline pair={pair} />
        <div className="o-followup-rows"><table aria-label="Monthly differences">
          <thead><tr><th scope="col">Month</th><th scope="col">{pair.a.member}</th><th scope="col">{pair.b.member}</th><th scope="col">Difference</th></tr></thead>
          <tbody>{result.periods.map(p => <tr key={p.period}><th scope="row">{p.period}</th>
            <td>{number.format(p.aValue)}</td><td>{number.format(p.bValue)}</td><td>{signed(p.difference)}</td></tr>)}</tbody>
          <tfoot><tr><th scope="row">Total</th><td>{number.format(pair.a.value)}</td><td>{number.format(pair.b.value)}</td><td>{signed(result.total)}</td></tr></tfoot>
        </table></div>
        <p role="status">The monthly total reconciles with {pair.a.member} − {pair.b.member}.</p>
      </>}
    <details hidden={!result}><summary>Monthly query rows by {date}</summary>
      <LiveAuthorVisual visual={prepared.visual} calculations={prepared.calculations} client={client} theme={draft.theme}
        onExecutedRows={setRows} onExecutedMetrics={setMetrics} />
    </details>
  </>;
}
