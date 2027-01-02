import { ErrorBanner } from './ErrorBanner.js';
import { useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode } from 'react';
import { activeSheet, authorReducer, type AuthorAction, type AuthorDraft } from './authoring.js';
import type { QueryClient } from './author-query.js';
import type { Interpretation } from '@opensight/o-interpreter';
import { LiveAuthorVisual } from './LiveAuthorVisual.js';
import { OSteps } from './OSteps.js';
import { editOInterpretation, prepareOPlan, oPlanItems, type StagedPlan } from './o-dashboard.js';
import { buildAroundPlan } from './o-build-around.js';

/** #485: build a dashboard around the AI Assistant answer the analyst already checked.
 * The reviewed chart is tile 0 — reused exactly, never regenerated or charged.
 * Complementary views are derived locally from its edited interpretation, so
 * the maximum additional credit cost is 0 and is stated before anything is
 * committed. Discard/cancel touches nothing outside this component, so the
 * original answer survives. Commit is the single #196 o-add-many action
 * (one Undo). */
export function OBuildAround({ draft, dispatch, client, base, definitionWarning, onCanvasPreview, onClose, onCommitted }: {
  draft: AuthorDraft; dispatch: Dispatch<AuthorAction>; client?: QueryClient; base: Interpretation; definitionWarning?: string;
  onCanvasPreview?: (node: ReactNode) => void; onClose: () => void; onCommitted: () => void;
}) {
  const proposal = useMemo(() => buildAroundPlan(base, draft), [base, draft]);
  const [plan, setPlan] = useState<StagedPlan>(proposal.plan);
  const [selected, setSelected] = useState(0);
  const [commitError, setCommitError] = useState('');
  const epoch = useRef(0);
  useEffect(() => () => { epoch.current++; onCanvasPreview?.(null); }, [onCanvasPreview]);
  const update = (next: StagedPlan) => { epoch.current++; setPlan(prepareOPlan(next, draft)); };
  const toggle = (index: number) => { if (index > 0) update({ ...plan, tiles: plan.tiles.map((t, i) => i === index ? { ...t, kept: !t.kept } : t) }); };
  // The reviewed chart is the anchor of this proposal: if a hand edit breaks
  // its preparation, nothing commits — never a dashboard without it.
  const reviewedReady = !!plan.tiles[0]?.kept && plan.tiles[0]?.status === 'ok';
  const commit = (newSheet: boolean) => {
    if (!reviewedReady) return;
    const sheet = activeSheet(draft), items = oPlanItems(plan, draft, newSheet ? 0 : Math.max(0, ...sheet.layout.map(p => p.y + p.h)), true);
    if (!items.length) return;
    const action: AuthorAction = { type: 'o-add-many', target: newSheet ? { kind: 'new-sheet', name: plan.sheetTitle } : { kind: 'sheet', sheetId: sheet.id }, items };
    // o-add-many fails closed (returns the draft unchanged) on an invalid
    // batch. Verify the outcome before reporting success or dropping the
    // answer: a rejected commit keeps the proposal and the answer intact.
    const next = authorReducer(draft, action);
    const gained = newSheet ? next.sheets.length === draft.sheets.length + 1
      : (next.sheets.find(s => s.id === sheet.id)?.visuals.length ?? 0) === sheet.visuals.length + items.length;
    if (next === draft || !gained) { setCommitError('The proposal could not be added — the draft was unchanged, so nothing was committed.'); return; }
    dispatch(action);
    onCanvasPreview?.(null); onCommitted();
  };
  useEffect(() => {
    const items = oPlanItems(plan, draft, 0, true), calculations = [...draft.calculatedFields, ...items.flatMap(p => p.calculatedFields)];
    onCanvasPreview?.(<section className="o-staging" aria-label="Proposed sheet">
      <div className="o-staging-banner"><strong>Proposed sheet — "{plan.sheetTitle}" · Not saved yet</strong><div>
        <button className="primary-button" disabled={!items.length || !reviewedReady} onClick={() => commit(true)}>Add as new sheet</button>
        <button disabled={!items.length || !reviewedReady} onClick={() => commit(false)}>Add to current sheet</button><button onClick={onClose}>Discard proposed sheet</button></div></div>
      <div className="o-staging-grid">{items.map(p => { const index = Number(p.visual.id.slice(7)); return <article key={p.visual.id} style={{ gridColumn: `${p.placement.x + 1} / span ${p.placement.w}`, gridRow: `${p.placement.y + 1} / span ${p.placement.h}` }}><header><strong>{p.visual.title}</strong>{index > 0 && <button onClick={() => toggle(index)}>Remove</button>}</header><LiveAuthorVisual visual={p.visual} calculations={calculations} client={client} theme={draft.theme} /></article>; })}</div>
      {plan.tiles.map((t, i) => (!t.kept || t.status !== 'ok') && <div className="o-plan-placeholder" key={i}><strong>{t.question}</strong><p>{i === 0 ? `${t.code}: ${t.message}` : !t.kept ? 'Removed from this proposal.' : `${t.code}: ${t.message}`}</p>{i > 0 && <button onClick={() => toggle(i)}>{t.kept ? 'Remove' : 'Keep'}</button>}</div>)}
    </section>);
  }, [plan, draft, client, onCanvasPreview]);
  const tile = plan.tiles[selected];
  return <section aria-label="Build around this answer">
    <p>{`Proposed scope — review before adding. The reviewed chart is included once, exactly as checked. Maximum additional credit cost: ${proposal.maxAdditionalCredits} credits. Reusing the reviewed chart needs no generation or charge, and these views are derived locally from its definitions, so no AI credits are used.`}</p>
    {definitionWarning && <p role="status">{definitionWarning}</p>}
    {proposal.warnings.map(w => <p key={w} role="status">{w}</p>)}
    {!reviewedReady && <ErrorBanner>The reviewed chart no longer prepares, so this proposal cannot be committed. Fix it by hand or discard the proposal — the original answer is unchanged.</ErrorBanner>}
    {commitError && <ErrorBanner>{commitError}</ErrorBanner>}
    <ol className="o-plan-list">{plan.tiles.map((t, i) => <li key={i}><button aria-pressed={selected === i} onClick={() => setSelected(i)}>{i === 0 ? `Reviewed chart: ${t.interpretation?.explanation ?? t.question}` : t.interpretation?.explanation ?? t.question}</button>
      {i === 0 ? <span> · Included, no charge</span> : <button aria-label={`${t.kept ? 'Remove' : 'Keep'} tile ${i + 1}`} onClick={() => toggle(i)}>{t.kept ? 'Remove' : 'Keep'}</button>}
      {t.status !== 'ok' && <p role="status">{t.code}: {t.message}</p>}</li>)}</ol>
    {proposal.omissions.map(o => <p key={o.kind} role="status">Not proposed: {o.kind} — {o.reason}</p>)}
    {tile && tile.interpretation && <><h3>Fix by hand</h3><OSteps interpretation={tile.interpretation} draft={draft} edit={patch => update({ ...plan, tiles: plan.tiles.map((t, i) => i === selected ? { ...t, interpretation: editOInterpretation(tile.interpretation!, patch) } : t) })} /></>}
    <div><button disabled={!oPlanItems(plan, draft, 0, true).length || !reviewedReady} onClick={() => commit(true)}>Add as new sheet</button><button onClick={onClose}>Discard proposed sheet</button></div>
  </section>;
}
