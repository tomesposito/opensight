import { unresolvedVisualFieldDiagnostics, unresolvedFieldMessage } from './unresolved-fields.js';
import type { AnalysisTheme } from './themes.js';
import type { VisualInteraction } from './visual-selection.js';
import type { AuthorParameter } from './parameters.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { VisualCard, type RowGroupToggle } from './VisualCard.js';
import { buildAuthorVisual, executeFixturePreview } from './author-preview.js';
import { buildAuthorQuery, loadAuthorRows } from './author-query.js';
import type { AuthorRows, QueryClient } from './author-query.js';
import { kpiTrendAggregationProblem, type AuthorVisual, type CalculatedField } from './authoring.js';
import type { QueryRequest } from './api-client.js';
import type { Row } from './model.js';
import { clearVisualRows } from './visual-export.js';
import { registerDisplayedVisualTable } from './compiled-export.js';

export const PARAMETER_DEBOUNCE_MS = 250;

export function LiveAuthorVisual({ visual, theme, client, calculations, parameters = [], interaction, interactive = false, onRowGroupToggle, onExecutedMetrics, onExecutedRows }: {
  theme?: AnalysisTheme; interaction?: VisualInteraction; interactive?: boolean; parameters?: readonly AuthorParameter[];
  visual: AuthorVisual; client?: QueryClient; calculations: readonly CalculatedField[]; onRowGroupToggle?: RowGroupToggle;
  onExecutedMetrics?: (metrics: AuthorRows['metrics']) => void;
  onExecutedRows?: (rows: Row[] | null) => void;
}) {
  const fieldProblem = unresolvedFieldMessage(unresolvedVisualFieldDiagnostics(visual, calculations, client?.dataset, parameters)) ?? kpiTrendAggregationProblem(visual, client?.dataset);
  const queryKey = JSON.stringify(buildAuthorQuery(visual, calculations, parameters, client?.dataset));
  const request: QueryRequest | null = useMemo(() => JSON.parse(queryKey) as QueryRequest | null, [queryKey]);
  const [state, setState] = useState<{ request: QueryRequest; client: QueryClient; result: AuthorRows }>();
  useEffect(() => {
    if (!request || !client) return;
    const controller = new AbortController();
    const run = () => { void loadAuthorRows(client, request, controller.signal).then(result => {
      if (!controller.signal.aborted) setState({ request, client, result });
    }).catch(() => { /* Only cancellation rejects loadAuthorRows. */ }); };
    const timer = (interactive || request.parameterDeclarations?.length) ? setTimeout(run, PARAMETER_DEBOUNCE_MS) : undefined;
    if (timer === undefined) run();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [request, client, interactive]);
  const fixture = useMemo(() => !client && request ? executeFixturePreview(request) : undefined, [client, request]);
  const current = client ? state?.request === request && state.client === client ? state.result : undefined : fixture;
  // Report the governed-metric versions bound to the result actually displayed, so callers
  // (AI Assistant grounding) name the version that executed, not the one known at interpretation time.
  const executedMetricsCallback = useRef(onExecutedMetrics); executedMetricsCallback.current = onExecutedMetrics;
  const lastExecutedMetrics = useRef<{ seen: boolean; metrics: AuthorRows['metrics'] }>({ seen: false, metrics: undefined });
  useEffect(() => {
    const callback = executedMetricsCallback.current; if (!callback) return;
    const metrics = current?.metrics;
    if (lastExecutedMetrics.current.seen && lastExecutedMetrics.current.metrics === metrics) return;
    lastExecutedMetrics.current = { seen: true, metrics }; callback(metrics);
  }, [current]);
  const executedRowsCallback = useRef(onExecutedRows); executedRowsCallback.current = onExecutedRows;
  const lastExecutedRows = useRef<Row[] | null>(undefined);
  useEffect(() => {
    const callback = executedRowsCallback.current; if (!callback) return;
    // Distinguish the first pending request from a completed error. On a
    // subsequent request, immediately clear any rows reported previously.
    if (request && !current && lastExecutedRows.current === undefined) return;
    const rows = fieldProblem || current?.message ? null : current?.rows ?? null;
    if (lastExecutedRows.current === rows) return;
    lastExecutedRows.current = rows; callback(rows);
  }, [current, request, fieldProblem]);
  const preview = useMemo(() => ({
    ...buildAuthorVisual(visual, calculations, client?.dataset && current?.metrics ? { ...client.dataset, metrics: current.metrics } : client?.dataset),
    theme, rows: current?.rows ?? null, elapsedMs: current?.elapsedMs, queueMs: current?.queueMs,
  }), [visual, current, calculations, theme, client?.dataset]);
  // Exports must match what the visual shows (issues #314, #363): register the
  // displayed preview's compiled data-view table. If the preview cannot compile
  // (the card shows the error), exportability is cleared — never fall back to
  // raw rows that omit the visual's transformations.
  useEffect(() => {
    registerDisplayedVisualTable(visual.id, preview);
    return () => { clearVisualRows(visual.id); };
  }, [visual.id, preview]);
  // Clear previous results immediately when assignments change, even before the effect runs.
  return <VisualCard interaction={interaction} onRowGroupToggle={onRowGroupToggle} visual={preview} loading={!!request && !current} dataMessage={fieldProblem ?? current?.message} provenance={current?.provenance} />;
}
