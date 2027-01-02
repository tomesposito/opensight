import { ErrorBanner } from './ErrorBanner.js';
import type { OAnswer } from './api-client.js';
import { OMigration } from './OMigration.js';
import { ORevision } from './ORevision.js';
import { ODashboardBuilder } from './ODashboardBuilder.js';
import { OBuildAround } from './OBuildAround.js';
import { OSteps } from './OSteps.js';
import { OFollowUp } from './OFollowUp.js';
import { useAccess, allowed, useAI } from './access.js';
import { useMemo, useState, useRef, useEffect, type Dispatch, type ReactNode } from 'react';
import { describeInterpretation, interpretQuestion, type Interpretation } from '@opensight/o-interpreter';
import { activeSheet, type AuthorAction, type AuthorDraft } from './authoring.js';
import { prepareOVisual, oVocabulary, type PreparedOVisual } from './o-authoring.js';
import { LiveAuthorVisual } from './LiveAuthorVisual.js';
import type { AuthorRows, QueryClient } from './author-query.js';
import { OModeNotice } from './OModeNotice.js';

interface OEntryProps { draft: AuthorDraft; initialQuestion?: string; dispatch?: Dispatch<AuthorAction>; client?: QueryClient; dashboardId?: string; dashboardContext?: string; renderBar?: (bar: ReactNode) => ReactNode; onCanvasPreview?: (node: ReactNode) => void; onRevisionPreview?: (id?: string) => void }
export function OEntry(props: OEntryProps) {
  const access = useAccess();
  const { session } = access;
  const scope = JSON.stringify([access.mode, session?.tenantId, session?.namespaceId, session?.id, session?.role]);
  const [owner, setOwner] = useState({ scope, mode: access.mode, generation: 0 });
  if (scope !== owner.scope) {
    // A local question can be re-executed through the hosted client on sign-in.
    // Never carry a hosted question over to a different principal.
    const signingIn = owner.mode === 'local' && access.mode === 'hosted';
    setOwner({ scope, mode: access.mode, generation: signingIn ? owner.generation : owner.generation + 1 });
  }
  if (access.mode !== 'local' && !allowed(access, 'ai')) return <>{props.renderBar?.(null)}</>;
  return <OEntryContent key={JSON.stringify([owner.generation, props.dashboardId])} {...props} />;
}
function OEntryContent({ draft, initialQuestion = '', dispatch, client, renderBar, dashboardId, dashboardContext, onCanvasPreview, onRevisionPreview }: OEntryProps) {
  const access = useAccess();
  const sheet = activeSheet(draft), selectedVisual = sheet.visuals.find(v => v.id === sheet.selectedId);
  const offlineSample = access.mode === 'demo' && client?.dataset;
  const ai = useAI();
  const [mode, setMode] = useState<'ask' | 'build'>('ask'), [extensionsUnavailable, setExtensionsUnavailable] = useState(false);
  const [generative, setGenerative] = useState(false), [pending, setPending] = useState(false), [error, setError] = useState('');
  const revision = useRef(0);
  useEffect(() => () => { revision.current++; }, []);
  const previewClient = useMemo<QueryClient | undefined>(() => client ? { dataset: client.dataset, queryDataset: (id, query, signal) => {
    if (access.mode !== 'hosted' || draft.dataset && !dashboardId) return client.queryDataset(id, query, signal);
    if (!client.queryO) return Promise.reject(new Error('SECURITY_AI_REQUIRED: Hosted AI Assistant endpoint required.'));
    return client.queryO(query, dashboardId, signal);
  } } : undefined, [access.mode, client, dashboardId, draft.dataset]);
  const [question, setQuestion] = useState(initialQuestion);
  const [buildAround, setBuildAround] = useState(false);
  const [answer, setAnswer] = useState<{ id: number; result: OAnswer; schema: string; generated?: boolean }>();
  const [selected, setSelected] = useState(0);
  const [edited, setEdited] = useState<Interpretation>();
  const [added, setAdded] = useState('');
  // Governed-metric versions returned with the executed query result. The grounding line
  // names these once a result is displayed; the interpretation-time versions stay visible
  // separately when they differ (a publication landed between interpretation and execution).
  const [executedMetrics, setExecutedMetrics] = useState<AuthorRows['metrics']>();
  const schema = JSON.stringify([draft.calculatedFields, draft.dataset, dashboardContext]);
  useEffect(() => { revision.current++; setPending(false); setError(''); setAnswer(undefined); setEdited(undefined); setExecutedMetrics(undefined); setBuildAround(false); }, [schema, generative]);
  const result = answer?.schema === schema ? answer.result : undefined;
  const verified = result?.provenance?.kind === 'verified' ? result.provenance : undefined;
  const interpretation = result?.interpretations[selected] ? edited ?? result.interpretations[selected] : undefined;
  const edit = (patch: Partial<Pick<Interpretation, 'aggregation' | 'dimensions' | 'filters' | 'topN' | 'granularity' | 'suggestedVisualType'>>) => {
    if (!interpretation) return;
    setBuildAround(false); // An answer edit invalidates any staged build-around proposal.
    const next: Interpretation = { ...interpretation, ...patch };
    next.explanation = describeInterpretation(next);
    const fieldsUsed = [...new Set([...(next.measure ? [next.measure] : []), ...next.dimensions, ...next.filters.map(f => f.field)])];
    next.grounding = { ...interpretation.grounding, fieldsUsed, synonymsMatched: interpretation.grounding.synonymsMatched.filter(s => fieldsUsed.includes(s.field)) };
    setEdited(next); setExecutedMetrics(undefined);
  };
  const prepared = useMemo(() => {
    if (!interpretation) return;
    try { return { value: prepareOVisual(interpretation, draft.calculatedFields, draft.dataset) }; }
    catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  }, [interpretation, draft.calculatedFields, draft.dataset]);
  const metricsUsed = interpretation?.grounding.metricsUsed;
  const executedDiverged = !!metricsUsed?.length && executedMetrics !== undefined && metricsUsed.some(m => { const ex = executedMetrics.find(x => x.id === m.id); return !ex || ex.version !== m.version || ex.name !== m.name; });
  const [executedKey, setExecutedKey] = useState('');
  const submit = async () => {
    const current = ++revision.current; setSelected(0); setEdited(undefined); setAdded(''); setError(''); setAnswer(undefined); setExecutedMetrics(undefined); setBuildAround(false); setExecutedKey('');
    if (!generative || !ai.available) { setAnswer({ id: current, schema, result: interpretQuestion(question, oVocabulary(draft.calculatedFields, draft.dataset)) }); return; }
    if (!ai.available || !ai.client) return;
    setPending(true);
    try {
      const result = await ai.client.generateO({ question, calculatedFields: draft.calculatedFields, ...(dashboardId ? { dashboardId } : ai.mode && draft.dataset ? { datasetId: draft.dataset.id } : {}) });
      if (current === revision.current) setAnswer({ id: current, schema, result, generated: true });
    } catch (e) { if (current === revision.current) setError(e instanceof Error ? e.message : String(e)); }
    finally { if (current === revision.current) setPending(false); void ai.refresh(); }
  };
  const bar = <form className="o-bar" onSubmit={e => e.preventDefault()} onKeyDown={e => {
      // The full-app embed sandbox intentionally omits allow-forms. Use explicit
      // handlers, as the fixed frames do (#335), so neither click nor Enter
      // depends on native form submission.
      if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') { e.preventDefault(); if (!pending) void submit(); }
    }}>
      {renderBar && <span className="o-mark" aria-hidden="true">AI</span>}
      <label htmlFor="o-question">Ask a question</label>
      <input id="o-question" type="search" maxLength={2000} value={question} placeholder={renderBar ? `Ask a question about ${draft.dataset?.name ?? 'Local sales'}` : 'Sum of revenue by region'} onChange={e => { revision.current++; setPending(false); setError(''); setQuestion(e.target.value); setAnswer(undefined); setEdited(undefined); setAdded(''); setExecutedMetrics(undefined); }} />
      <button type="button" autoFocus={!!initialQuestion} disabled={pending} onClick={() => void submit()}>Ask</button>
    </form>;
  return <>
    {renderBar?.(bar)}
    <section className={`o-entry${renderBar ? ' o-entry-toolbar' : ''}`} aria-label="Ask a question">
    {dispatch && allowed(access, 'build') && !extensionsUnavailable && (generative && ai.available || mode === 'build') && <div className="o-mode-tabs" role="group" aria-label="AI Assistant mode"><button aria-pressed={mode === 'ask'} onClick={() => setMode('ask')}>Ask a question</button><button aria-pressed={mode === 'build'} disabled={!ai.available} onClick={() => setMode('build')}>Build a dashboard</button></div>}
    {mode === 'ask' && !renderBar && bar}
    {offlineSample
      ? <span className="o-local-label">The built-in interpreter runs locally without AI or credits.</span>
      : <>
        <span className="o-local-label">{verified ? (edited ? 'Edited interpretation' : 'No AI credit used') : (result ? answer?.generated : generative && ai.available) ? 'AI interpretation · Review before use' : ai.state === 'credit-limit' ? 'Standard interpreter · No AI' : 'Local deterministic interpreter · No AI'}</span>
        <OModeNotice available={ai.available} state={ai.state} mode={ai.mode} credits={ai.credits} checked={generative} onChange={value => { revision.current++; setGenerative(value); if (!value) setMode('ask'); setAnswer(undefined); setError(''); }} />
      </>}
    {mode === 'ask' && !generative && dispatch && allowed(access, 'build') && <OMigration draft={draft} />}
    {mode === 'ask' && dispatch && allowed(access, 'build') && generative && !extensionsUnavailable && (ai.available || ai.state === 'credit-limit') && selectedVisual && <ORevision visual={selectedVisual} draft={draft} dispatch={dispatch} client={previewClient} ai={ai} onPreview={onRevisionPreview} onUnavailable={() => { setExtensionsUnavailable(true); setError('AI Assistant tile revision is not configured on this server.'); }} />}
    {mode === 'build' && dispatch && <ODashboardBuilder draft={draft} dispatch={dispatch} client={previewClient} ai={ai} onCanvasPreview={onCanvasPreview} onUnavailable={() => { setExtensionsUnavailable(true); setMode('ask'); setError('AI Assistant dashboard generation is not configured on this server.'); }} />}
    {pending && <p role="status">Asking configured provider…</p>}{error && <ErrorBanner>{error}</ErrorBanner>}
    {mode === 'ask' && result && <div className="o-answer">
      <div className="o-answer-actions"><strong>{verified && !edited ? 'Verified answer' : 'Interpreted question'}</strong><button type="button" onClick={() => { setAnswer(undefined); setBuildAround(false); }}>Close answer</button></div>
      {verified && !edited && <p className="o-grounding">Owner {verified.owner} · Last verified <time dateTime={verified.lastVerifiedAt}>{verified.lastVerifiedAt.slice(0, 10)}</time></p>}
      {result.errors.map(e => <p key={e.code} role="status" className="o-diagnostic">{offlineSample && e.code === 'AMBIGUOUS_QUESTION'
        ? 'Several interpretations fit. Change the aggregation or review the alternatives below.'
        : `${e.code}: ${e.message}`}</p>)}
      {interpretation && <>
        <p className="o-explanation">{interpretation.explanation} <span>Confidence {Math.round(interpretation.confidence * 100)}% ({edited ? 'original grammar match; steps edited' : 'grammar match'})</span></p>
        <p className="o-grounding">Grounded in: {interpretation.grounding.fieldsUsed.length ? interpretation.grounding.fieldsUsed.join(', ') : 'row count'}</p>
        {!!metricsUsed?.length && (executedMetrics !== undefined
          ? <>
            <p className="o-grounding">Governed metrics (as executed): {metricsUsed.map(m => { const ex = executedMetrics.find(x => x.id === m.id); return ex ? `${ex.name} · version ${ex.version}` : `${m.name} · not returned by the executed query`; }).join(', ')}</p>
            {executedDiverged && <p className="o-grounding">Interpreted against: {metricsUsed.map(m => `${m.name} · version ${m.version}`).join(', ')}</p>}
          </>
          : <p className="o-grounding">Governed metrics: {metricsUsed.map(m => `${m.name} · version ${m.version}`).join(', ')}</p>)}
        {interpretation.grounding.synonymsMatched.length > 0 && <p className="o-grounding">Synonyms matched: {interpretation.grounding.synonymsMatched.map(s => `‘${s.term}’ → ${s.field}`).join(', ')}</p>}
        {interpretation.grounding.unmatchedTerms.length > 0 && <p className="o-grounding">Not understood: {interpretation.grounding.unmatchedTerms.join(', ')}</p>}
        <OSteps interpretation={interpretation} draft={draft} edit={edit} />
        {prepared?.error && <ErrorBanner>{prepared.error}</ErrorBanner>}
        {prepared?.value && <OResult key={JSON.stringify([access.mode, answer?.id, selected, interpretation])} prepared={prepared.value}
          interpretation={interpretation} draft={draft} client={previewClient} metrics={executedMetrics} onMetrics={setExecutedMetrics} onExecuted={() => setExecutedKey(JSON.stringify(interpretation))} />}
        {dispatch && allowed(access, 'build') && <button type="button" className="primary-button" disabled={!prepared?.value} onClick={() => {
          if (!prepared?.value) return;
          dispatch({ type: 'o-add', ...prepared.value }); setAnswer(undefined); setAdded('Added to the active analysis sheet.');
        }}>ADD TO ANALYSIS</button>}
        {dispatch && allowed(access, 'build') && prepared?.value && !buildAround && <button type="button" disabled={!interpretation || executedKey !== JSON.stringify(interpretation)} onClick={() => setBuildAround(true)}>Build around this answer</button>}
        {dispatch && allowed(access, 'build') && buildAround && interpretation && <OBuildAround key={JSON.stringify(interpretation)} draft={draft} dispatch={dispatch} client={previewClient} base={interpretation} onCanvasPreview={onCanvasPreview}
          definitionWarning={executedDiverged ? 'A governed metric definition changed between interpretation and execution. The proposal reuses the reviewed interpretation — check the versions above before committing.' : undefined}
          onClose={() => setBuildAround(false)} onCommitted={() => { setBuildAround(false); setAnswer(undefined); setAdded('Built a dashboard around the reviewed answer.'); }} />}
        {result.interpretations.length > 1 && <div className="o-alternatives"><h3>Did you mean…?</h3><div>{result.interpretations.map((item, index) => <button type="button" key={item.explanation} aria-pressed={index === selected} onClick={() => { setSelected(index); setEdited(undefined); setExecutedMetrics(undefined); setBuildAround(false); }}>{item.explanation}<small>{Math.round(item.confidence * 100)}% grammar match</small></button>)}</div></div>}
      </>}
    </div>}
    {added && <p role="status">{added}</p>}
    </section>
  </>;
}

/** Each answer owns its executed rows, including a repeat of the same question. */
function OResult({ prepared, interpretation, draft, client, metrics, onMetrics, onExecuted }: {
  prepared: PreparedOVisual; interpretation: Interpretation; draft: AuthorDraft; client?: QueryClient;
  metrics: AuthorRows['metrics']; onMetrics: (metrics: AuthorRows['metrics']) => void; onExecuted?: () => void;
}) {
  const [execution, setExecution] = useState<{ client?: QueryClient; rows: AuthorRows['rows'] }>();
  const [attempt, setAttempt] = useState(0);
  const offlineSample = useAccess().mode === 'demo' && client?.dataset;
  const chart = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // On short screens bring the chart and View data into reach after Ask.
    if (offlineSample && execution?.rows) chart.current?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  }, [offlineSample, execution]);
  return <>
    <div className="o-result" ref={chart}><LiveAuthorVisual key={attempt} visual={prepared.visual} calculations={[...draft.calculatedFields, ...prepared.calculatedFields]}
      client={client} theme={draft.theme} onExecutedMetrics={onMetrics} onExecutedRows={rows => { setExecution({ client, rows }); if (rows) onExecuted?.(); }} /></div>
    <p className="o-source">{offlineSample ? `Offline demo · Local query on synthetic ${offlineSample.name} rows.`
      : client ? `${client.dataset?.name ?? 'Local sales'} API query.` : 'Offline demo: recomputed synthetic sales rows across all regions. No live queries run.'}</p>
    {execution && execution.client === client && execution.rows && <OFollowUp interpretation={interpretation} visual={prepared.visual}
      rows={execution.rows} metrics={metrics} draft={draft} client={client}
      onRetry={() => { setExecution(undefined); setAttempt(n => n + 1); }} />}
  </>;
}
