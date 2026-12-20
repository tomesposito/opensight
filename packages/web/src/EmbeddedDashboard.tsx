import type { BookmarkCommand, BookmarkResult, EmbedBookmark } from '@opensight/embedding-sdk/events';
import { BookmarkError, readerBookmark } from './embed-bookmarks.js';
import type { EmbedSurface } from '@opensight/embedding-sdk/surface';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { parameterValueError, type ParameterDeclaration, type ParameterValue } from '@opensight/query-engine/parameters';
import { EmbedVisualCard } from './EmbedVisualCard.js';
import type { FixtureVisual } from './model.js';
import type { EmbedTransport } from './embed-transport.js';

interface Control extends ParameterDeclaration { id: string; label: string; values: ParameterValue[] }
export interface DashboardContent {
  kind: 'dashboard' | 'visual'; title: string; visuals: (FixtureVisual & { id: string })[];
  controls: { filters: Control[]; parameters: Control[] };
}
export interface EmbedReaderState { filters?: Record<string, ParameterValue[]>; parameters?: Record<string, ParameterValue[]> }
type Drafts = Record<'filters' | 'parameters', Record<string, string[]>>;
const draftsFor = (content: DashboardContent): Drafts => ({
  filters: Object.fromEntries(content.controls.filters.map(c => [c.id, c.values.map(String)])),
  parameters: Object.fromEntries(content.controls.parameters.map(c => [c.id, c.values.map(String)])),
});

/** Reader state stays in the frame. Only the server plans and executes changes. */
export function EmbeddedDashboard({ initial, transport, onState, onContent, actions }: {
  actions?: EmbedSurface['actions'];
  initial: DashboardContent; transport: EmbedTransport; onState: (state: EmbedReaderState) => void; onContent?: (content: DashboardContent) => void;
}) {
  const [content, setContent] = useState(initial), [drafts, setDrafts] = useState(() => draftsFor(initial));
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [failed, setFailed] = useState(false);
  const [bookmarks, setBookmarks] = useState<EmbedBookmark[]>(), [name, setName] = useState(''), [selected, setSelected] = useState('');
  const [pending, setPending] = useState(false), [notice, setNotice] = useState(''), [confirmDelete, setConfirmDelete] = useState(false);
  const flight = useRef(false), generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  const change = (kind: keyof Drafts, id: string, values: string[]) => {
    setDrafts(current => ({ ...current, [kind]: { ...current[kind], [id]: values } })); setError('');
  };
  const updateView = async (state: EmbedReaderState) => {
    const current = generation.current;
    setBusy(true); setError(''); setNotice(''); setFailed(false); onState(state);
    try {
      const result = await transport.request<DashboardContent>('content', state);
      if (current !== generation.current) return;
      const filters = (value: DashboardContent) => Object.fromEntries(value.controls.filters.map(c => [c.id, c.values]));
      if (actions?.filtering !== 'hidden' && JSON.stringify(filters(content)) !== JSON.stringify(filters(result))) {
        transport.events.emit({ type: 'filterState', filters: filters(result) });
      }
      setContent(result); setDrafts(draftsFor(result)); onContent?.(result);
    } catch {
      if (current === generation.current) { setFailed(true); setError('Unable to update this view. Reconnect to check access and try again.'); }
      throw new Error('EMBED_UNAVAILABLE');
    } finally { if (current === generation.current) setBusy(false); }
  };
  const refresh = async (state: EmbedReaderState) => {
    if (flight.current) return;
    flight.current = true;
    try { await updateView(state); } catch { /* updateView displays the failure. */ }
    finally { flight.current = false; }
  };
  const groups = { filters: actions?.filtering ?? 'visible', parameters: actions?.parameterControls ?? 'visible' };
  const hasControls = (kind: keyof Drafts) => groups[kind] !== 'hidden' && content.controls[kind].length > 0;
  const editable = (kind: keyof Drafts) => groups[kind] === 'visible' && hasControls(kind);
  const canApply = editable('filters') || editable('parameters');
  const appliedState = () => {
    const state: EmbedReaderState = {};
    for (const kind of ['filters', 'parameters'] as const) {
      if (editable(kind)) state[kind] = Object.fromEntries(content.controls[kind].map(c => [c.id, c.values]));
    }
    return state;
  };
  const bookmark = async (command: BookmarkCommand, fromHost = false): Promise<BookmarkResult> => {
    if (flight.current) return { action: 'error', code: 'EMBED_BUSY' };
    if (!canApply && (command.action === 'save' || command.action === 'apply')) return { action: 'error', code: 'EMBED_FEATURE_DISABLED' };
    const current = generation.current;
    flight.current = true; setPending(true); setError(''); setNotice(''); setConfirmDelete(false);
    try {
      const result = await readerBookmark(transport, command, appliedState(), async state => {
        if (current !== generation.current) throw new Error('EMBED_UNAVAILABLE');
        await updateView(state);
      });
      if (current !== generation.current) return { action: 'error', code: 'EMBED_UNAVAILABLE' };
      if (result.action === 'list') {
        if (!fromHost || bookmarks) {
          setBookmarks(result.bookmarks); setSelected(result.bookmarks[0]?.id ?? '');
        }
      } else if (result.action === 'save') {
        setBookmarks(list => list && [...list, result.bookmark]); setSelected(result.bookmark.id);
        if (!fromHost) setName('');
        setNotice('Bookmark saved.');
      } else if (command.action === 'delete') {
        setBookmarks(list => list?.filter(item => item.id !== command.id)); setSelected(''); setNotice('Bookmark deleted.');
      } else if (command.action === 'apply') {
        setSelected(command.id); setNotice('Bookmark applied.');
      }
      return result;
    } catch (error) {
      if (current === generation.current) setError(error instanceof BookmarkError ? error.message : 'Unable to use this bookmark.');
      return { action: 'error', code: error instanceof BookmarkError ? error.code : 'EMBED_UNAVAILABLE' };
    } finally {
      flight.current = false;
      if (current === generation.current) setPending(false);
    }
  };
  useLayoutEffect(() => transport.events?.onBookmark?.(command => bookmark(command, true)));
  useLayoutEffect(() => transport.events?.onAction(action => {
    if (action.type === 'navigate' || flight.current) return;
    const state = appliedState();
    if (action.type === 'setFilter') {
      const control = content.controls.filters.find(c => c.id === action.filterId);
      if (!state.filters || !control || parameterValueError(control, action.values)) return;
      state.filters = { ...state.filters, [control.id]: action.values };
    }
    void refresh(state);
  }));

  const apply = () => {
    if (!canApply) return;
    const state: EmbedReaderState = {};
    for (const kind of ['filters', 'parameters'] as const) {
      if (!editable(kind)) continue;
      const entries: [string, ParameterValue[]][] = [];
      for (const control of content.controls[kind]) {
        const raw = drafts[kind][control.id] ?? [];
        const values = raw.map(value => control.type === 'number' ? value.trim() ? Number(value) : NaN : value);
        const problem = parameterValueError(control, values);
        if (problem) { setError(`${control.label}: ${problem}`); return; }
        entries.push([control.id, values]);
      }
      state[kind] = Object.fromEntries(entries);
    }
    void refresh(state);
  };
  const showControls = hasControls('filters') || hasControls('parameters');
  return <section className={`embed-dashboard${showControls ? ' embed-dashboard-controls' : ''}`} aria-busy={busy || pending}>
    {showControls && <form className="embed-reader-controls" onSubmit={event => event.preventDefault()} onKeyDown={event => {
      // The embed sandbox intentionally omits allow-forms. Use explicit handlers,
      // as Q does, so neither click nor Enter depends on native form submission.
      if (event.key === 'Enter' && (event.target as HTMLElement).tagName === 'INPUT') { event.preventDefault(); apply(); }
    }}>
      <fieldset disabled={busy || pending || !canApply}>
        <legend>View controls</legend>
        {(['filters', 'parameters'] as const).map(kind => hasControls(kind) && <section key={kind} aria-disabled={!editable(kind) || undefined} aria-label={kind === 'filters' ? 'Filters' : 'Parameters'}>
          <h2>{kind === 'filters' ? 'Filters' : 'Parameters'}</h2>
          {content.controls[kind].map(control => {
            const values = drafts[kind][control.id] ?? [];
            return <div className="embed-reader-control" key={control.id}>
              {(control.multiple || !values.length) && <span>{control.label}</span>}
              {values.map((value, index) => <div className="embed-reader-value" key={index}>
                <label>{control.multiple ? `${control.label} ${index + 1}` : control.label}
                  <input disabled={!editable(kind)} aria-label={control.multiple ? `${control.label} ${index + 1}` : control.label} type={control.type === 'number' ? 'number' : 'text'}
                    step={control.integer ? 1 : 'any'} value={value} maxLength={10000} placeholder={control.type === 'datetime' ? 'YYYY-MM-DD or UTC datetime' : undefined}
                    onChange={event => change(kind, control.id, values.map((v, i) => i === index ? event.target.value : v))} />
                </label>
                <button type="button" disabled={!editable(kind)} aria-label={`Remove ${control.label} ${index + 1}`} onClick={() => change(kind, control.id, values.filter((_, i) => i !== index))}>Remove</button>
              </div>)}
              {!values.length && <p>No values selected</p>}
              {(control.multiple || !values.length) && <button type="button" disabled={!editable(kind) || values.length >= 1000} onClick={() => change(kind, control.id, [...values, ''])}>Add {control.label}</button>}
            </div>;
          })}
        </section>)}
        <p className="embed-control-help">Apply to update the view with your current selections.</p>
        <button type="button" onClick={apply}>Apply</button><button type="button" onClick={() => { void refresh({}); }}>Reset all</button>
        {canApply && <section className="embed-bookmarks" aria-label="Bookmarks">
          <button type="button" aria-expanded={!!bookmarks} onClick={() => {
            if (bookmarks) { setBookmarks(undefined); setNotice(''); setError(''); }
            else void bookmark({ action: 'list' });
          }}>Bookmarks</button>
          {bookmarks && <>
            <label>Bookmark name
              <input value={name} onChange={e => setName(e.target.value)} onKeyDown={e => {
                if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); if (name.trim()) void bookmark({ action: 'save', name }); }
              }} />
            </label>
            <button type="button" disabled={!name.trim()} onClick={() => void bookmark({ action: 'save', name })}>Save current view</button>
            <p>Only applied selections are saved.</p>
            {bookmarks.length > 0 ? <>
              <label>Saved bookmarks
                <select value={selected} onChange={e => { setSelected(e.target.value); setConfirmDelete(false); setNotice(''); }}>
                  <option value="">Choose a bookmark</option>
                  {bookmarks.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </label>
              <button type="button" disabled={!selected} onClick={() => void bookmark({ action: 'apply', id: selected })}>Apply bookmark</button>
              <button type="button" disabled={!selected} onClick={() => {
                if (confirmDelete) void bookmark({ action: 'delete', id: selected }); else setConfirmDelete(true);
              }}>{confirmDelete ? 'Confirm delete' : 'Delete'}</button>
            </> : <p>No saved bookmarks.</p>}
            {notice && <p role="status">{notice}</p>}
          </>}
        </section>}
      </fieldset>
      {error && <p role="alert">{error}</p>}
    </form>}
    <div className="embed-dashboard-results">
      {busy ? <p role="status">Updating view…</p> : !failed && <div className="dashboard-grid">{content.visuals.map(v => <EmbedVisualCard key={v.id} visual={v} events={transport.events} />)}</div>}
    </div>
  </section>;
}
