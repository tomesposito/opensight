import { ErrorBanner } from './ErrorBanner.js';
import { useAccess } from './access.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { interpretMigration, type MigrationSetup, type MigrationGuidance } from '@opensight/o-interpreter';
import { serializeImportReport } from '@opensight/bundle-parser/browser';
import type { AuthorDraft } from './authoring.js';

/** The existing AI Assistant interpreter produces advice only. Every change is made and
 * confirmed in the normal source/dataset/analysis authoring surface. */
export function OMigration({ draft }: { draft: AuthorDraft }) {
  const access = useAccess(), readStored = access.aiClient?.migrationGuidance;
  const scope = JSON.stringify([access.mode, access.session?.tenantId, access.session?.namespaceId, access.session?.id]);
  const epoch = useRef(0);
  const [importId, setImportId] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [stored, setStored] = useState<{ scope: string; importId: string; guidance: MigrationGuidance }>();
  useEffect(() => { epoch.current++; setStored(undefined); setBusy(false); setError(''); return () => { epoch.current++; }; }, [scope, readStored]);
  const loadStored = async () => {
    if (!readStored || access.mode !== 'hosted') return;
    const revision = ++epoch.current; setBusy(true); setError(''); setStored(undefined);
    try {
      const answer = await readStored(importId);
      if (epoch.current === revision) setStored({ scope, importId, guidance: answer.migration });
    } catch (e) { if (epoch.current === revision) setError(e instanceof Error ? e.message : 'Unable to read the import report.'); }
    finally { if (epoch.current === revision) setBusy(false); }
  };
  const [os, setOs] = useState<MigrationSetup['os']>('posix');
  const [auth, setAuth] = useState<MigrationSetup['auth']>('sso');
  const before = useMemo(() => { try { return interpretMigration({ phase: 'before-import', setup: { os, auth } }); } catch { return undefined; } }, [os, auth]);
  // Guidance is advisory: any interpreter failure — before-import settings or
  // a report that cannot be serialized — must fail inside this guide, never
  // in the editor render (#402). Drafts loaded through the draft store have
  // legacy reports rebuilt first; this contains any shape that still slips through.
  const local = useMemo(() => {
    if (!draft.bundle) return {};
    try { return { guidance: interpretMigration({ phase: 'after-import', report: serializeImportReport(draft.bundle.report) }) }; }
    catch { return { failed: true as const }; }
  }, [draft.bundle]);
  const after = stored?.scope === scope && stored.importId === importId ? stored.guidance : local.guidance;
  return <details className="o-migration"><summary>QuickSight migration guide</summary>
    <p>Standard interpreter · No AI credits. Guidance proposes changes; review and confirm each fix in normal authoring before saving.</p>
    <label>Command shell <select value={os} onChange={e => setOs(e.target.value as MigrationSetup['os'])}><option value="posix">macOS / Linux</option><option value="powershell">Windows PowerShell</option></select></label>{' '}
    <label>AWS sign-in <select value={auth} onChange={e => setAuth(e.target.value as MigrationSetup['auth'])}><option value="sso">SSO profile</option><option value="profile">Existing profile</option><option value="environment">Temporary environment credentials</option></select></label>
    <p>Run these commands from the repository root after npm install. Set your account ID and region locally; replace the example profile and choose a new output directory. Never paste AWS credentials into the AI Assistant.</p>
    {before ? <>
      <pre aria-label="Extractor commands">{before.commands.join('\n')}</pre>
      <p>{before.policyExplanation}</p>
      <ul>{before.knownLimits.map(limit => <li key={limit.code}>{limit.message}</li>)}</ul>
    </> : <ErrorBanner>Migration guidance could not be built for these settings. Your analysis is unchanged.</ErrorBanner>}
    {access.mode === 'hosted' && readStored && <form onSubmit={e => { e.preventDefault(); void loadStored(); }}>
      <label>Stored import ID <input aria-label="Stored import ID" maxLength={128} value={importId} onChange={e => { epoch.current++; setImportId(e.target.value); setStored(undefined); setBusy(false); setError(''); }} /></label>
      <button type="submit" disabled={busy || !/^[A-Za-z0-9_-]{1,128}$/.test(importId)}>Review stored import</button>
      <p>Continue an import started through CLI, SDK or MCP. Only your own stored report can be read.</p>
      {error && <ErrorBanner>{error}</ErrorBanner>}
    </form>}
    {local.failed && !after && <ErrorBanner>Migration guidance could not be built from this draft's import report. Your analysis is unchanged. Re-import the bundle to refresh the report.</ErrorBanner>}
    {after && <section aria-label="Migration remediation checklist"><h3>Review import findings</h3>
      <p>Coverage counts constructs, not numerical or visual parity. Asset numbers are zero-based positions in the imported bundle.</p>
      <ul>{after.coverage?.map(a => <li key={a.asset}>Asset {a.asset}: {a.coverage.clean.count} clean, {a.coverage.convertedDifferently.count} converted differently, {a.coverage.failedClosed.count} failed closed.</li>)}</ul>
      {after.checklist.length ? <ul>{after.checklist.map(item => <li key={item.kind}><details><summary>{item.newKind ? 'New kind · ' : ''}{item.kind} · {item.count} findings · assets {item.assets.join(', ')}</summary>
        <p>{item.proposedFix}</p><p>Confirmation required in {item.authoringPath === 'data-sources' ? 'Data sources, then dataset and analysis authoring' : 'the analysis editor'}. This proposal has not applied any changes.</p>
      </details></li>)}</ul> : <p>No remediation findings in this report. Validate the numbers against QuickSight before moving readers.</p>}
    </section>}
    {before && <p>{before.cutover}</p>}
  </details>;
}
