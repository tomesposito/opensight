import { ErrorBanner } from './ErrorBanner.js';
import { useEffect, useRef, useState } from 'react';
import type { BundleDefinition } from '@opensight/bundle-parser';
import { importBundle } from './bundle-authoring.js';
import { useAccess } from './access.js';
import { browserDraftStorage, createDraftStore, draftStorageKey, type DraftStorage } from './local-drafts.js';
import type { Navigate } from './AppNavigation.js';
import type { AuthorDataset } from './authoring.js';
import type { createApiClient } from './api-client.js';

export interface EmbeddedAnalysisRecord {
  id: string; name: string; version: number; definition: BundleDefinition;
  datasetBindings: Record<string, { kind: 'dataset' | 'prepared-dataset'; id: string }>;
  schemas: Record<string, { columns: AuthorDataset['columns'] }>;
}
function preparedBinding(record: EmbeddedAnalysisRecord) {
  const bindings = Object.entries(record.datasetBindings);
  if (bindings.length !== 1 || bindings[0]![1].kind !== 'prepared-dataset') return;
  const [identifier, binding] = bindings[0]!;
  const columns = record.schemas[identifier]?.columns;
  const declarations = record.definition.dataSetIdentifierDeclarations;
  if (!columns || declarations.length !== 1 || declarations[0]!.identifier !== identifier) throw new Error('UNRESOLVED_BINDING');
  // Migrated analyses retain their source ARN. A native ARN must agree with
  // the server-resolved dataset before import decides which fields are local.
  const { dataSetArn } = declarations[0]!;
  if (dataSetArn.startsWith('opensight:dataset:') && dataSetArn !== `opensight:dataset:${binding.id}`) throw new Error('UNRESOLVED_BINDING');
  return { hostedBinding: { identifier, dataSetArn, datasetId: binding.id }, dataset: { id: binding.id, name: binding.id, columns } };
}
export function embeddedAnalysisDraft(record: EmbeddedAnalysisRecord) {
  const resource = { resourceType: 'analysis' as const, analysisId: record.id, name: record.name, definition: record.definition };
  const prepared = preparedBinding(record);
  const draft = importBundle({ members: [{ path: `analysis/${record.id}.json`, resource }] }, prepared?.hostedBinding, prepared?.dataset);
  if (prepared && draft.bundle) draft.bundle.hostedBinding = prepared.hostedBinding;
  // Only migrated definitions still need their source ARN linked after import.
  if (prepared && !draft.dataset) {
    const { identifier, datasetId } = prepared.hostedBinding;
    draft.dataset = prepared.dataset;
    for (const sheet of draft.sheets) for (const visual of sheet.visuals) {
      if (visual.imported?.dataSets.length === 1 && visual.imported.dataSets[0]!.identifier === identifier) {
        visual.imported.local = true;
        // The server resolved this visual's dataset; it is not a user remap.
        // Point the import metadata at the resolved dataset so export keeps
        // the original field wells (aggregation, field IDs) until edited.
        // The source ARN survives in the bundle's original declaration.
        visual.imported.dataSets[0]!.arn = `opensight:dataset:${datasetId}`;
      }
    }
  }
  return draft;
}
/** Opens a hosted analysis in the editor: through the embed loader inside an
 * embed, or through the normal hosted session's reopen endpoint (#471) —
 * either way the draft is saved locally and linked to the saved revision, so
 * the editor's hosted save continues from the revision that was opened. */
export function EmbeddedAnalysis({ id, navigate, client }: { id: string; navigate: Navigate; client?: Pick<ReturnType<typeof createApiClient>, 'getHostedAnalysis'> }) {
  const access = useAccess(), navigation = useRef(navigate);
  navigation.current = navigate;
  const [error, setError] = useState<string>();
  useEffect(() => {
    let active = true;
    const embed = access.embed;
    const load: (() => Promise<EmbeddedAnalysisRecord>) | undefined = embed ? () => embed.loadAnalysis(id)
      : client && access.mode === 'hosted' ? () => client.getHostedAnalysis(id) : undefined;
    const storage: DraftStorage | undefined = embed ? embed.storage : load ? browserDraftStorage : undefined;
    if (!load || !storage) { setError('HOSTED_API_REQUIRED'); return; }
    void load().then(record => {
      if (!active) return;
      const draft = embeddedAnalysisDraft(record), draftId = createDraftStore(storage, access).save(draft);
      storage().setItem(`${draftStorageKey(access)}:hosted:${draftId}`, JSON.stringify({ analysisId: record.id, revision: record.version }));
      navigation.current({ page: 'author', draftId }, true);
    }).catch((error: unknown) => { if (active) setError(error instanceof Error ? error.message : 'EMBED_UNAVAILABLE'); });
    return () => { active = false; };
  }, [id, access.embed, client, access.mode]);
  return error ? <ErrorBanner>{error}</ErrorBanner> : <p role="status">Opening analysis…</p>;
}
