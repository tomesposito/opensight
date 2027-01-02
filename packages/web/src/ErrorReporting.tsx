import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { allowed, useAccess } from './access.js';
import type { createApiClient } from './api-client.js';
import type { PublicReport, ReportDetails, ReportResult } from './error-report.js';
import { browserReport, listenForExceptions } from './error-capture.js';
import { ReportingContext } from './ErrorBanner.js';
import { useToast } from './Toasts.js';

type Client = Pick<ReturnType<typeof createApiClient>, 'subscribeErrors' | 'previewErrorReport' | 'sendErrorReport' | 'saveErrorReporting'>;

export function ErrorReporting({ api, children }: { api: Client; children: ReactNode }) {
  const { mode, session, embed } = useAccess();
  if (mode !== 'hosted' || embed || !session?.tenantId || !session.errorReporting) return children;
  return <HostedReporting key={JSON.stringify([session.tenantId, session.namespaceId, session.id])}
    api={api} enabled={session.errorReporting.automatic}>{children}</HostedReporting>;
}

function confirmation(result: ReportResult) {
  if ('issueNumber' in result) return `Problem reported · Issue #${result.issueNumber}`;
  return result.status === 'stored' ? 'Report saved. No public issue was filed.' : 'Automatic reporting is off.';
}

function HostedReporting({ api, enabled, children }: { api: Client; enabled: boolean; children: ReactNode }) {
  const [automatic, setAutomatic] = useState(enabled);
  const [preview, setPreview] = useState<ReportDetails>();
  const toast = useToast();
  const latest = useRef<{ details: ReportDetails; at: number } | undefined>(undefined);
  const capture = useCallback((details: ReportDetails) => {
    if (!automatic) return;
    latest.current = { details, at: Date.now() };
    void api.sendErrorReport(details, true).then(result => {
      if (result.status === 'disabled') setAutomatic(false);
      else if ('issueNumber' in result) toast(confirmation(result));
    }).catch(() => { /* A failed background report must not obscure the original error. */ });
  }, [api, automatic, toast]);
  useLayoutEffect(() => {
    if (!automatic) return;
    const unsubscribe = api.subscribeErrors(code => capture(browserReport(code)));
    const remove = typeof window !== 'undefined' ? listenForExceptions(window, capture) : undefined;
    return () => { unsubscribe(); remove?.(); };
  }, [api, automatic, capture]);

  const context = useMemo(() => ({
    automatic,
    async configure(value: boolean) { setAutomatic(await api.saveErrorReporting(value)); },
    open(code: string) { setPreview(browserReport(code)); },
    banner(code: string) {
      // A single failed request often mounts several alerts. Report once,
      // including React's development-only double mount.
      const details = browserReport(code);
      const previous = latest.current;
      if (previous && previous.details.route === details.route && Date.now() - previous.at < 1500) return;
      capture(details);
    },
  }), [api, automatic, capture]);
  return <ReportingContext.Provider value={context}>
    {children}
    {preview && <ReportPreview api={api} details={preview} close={() => setPreview(undefined)} />}
  </ReportingContext.Provider>;
}

function ReportPreview({ api, details, close }: { api: Client; details: ReportDetails; close(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [report, setReport] = useState<PublicReport>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const toast = useToast();
  useEffect(() => {
    const dialog = ref.current, controller = new AbortController();
    dialog?.showModal();
    void api.previewErrorReport(controller.signal).then(stamp => {
      if (!controller.signal.aborted) setReport({ ...details, ...stamp });
    }).catch(() => { if (!controller.signal.aborted) setError('Could not prepare the preview. Close it and try again.'); });
    return () => { controller.abort(); dialog?.close(); };
  }, [api, details]);
  async function send() {
    if (sending || !report) return;
    setSending(true);
    try {
      const result = await api.sendErrorReport(report, false);
      toast(confirmation(result)); close();
    } catch {
      setError('Could not confirm delivery. Close this preview and try again later.');
      setSending(false);
    }
  }
  return <dialog className="report-dialog" ref={ref} aria-labelledby="report-title" onCancel={event => { event.preventDefault(); if (!sending) close(); }}>
    <h2 id="report-title">Report a problem</h2>
    <p>OpenSight files reports publicly on GitHub. Review the details below before you send.</p>
    {report ? <dl>
      <dt>Page</dt><dd>{report.route}</dd>
      <dt>Message</dt><dd>{report.messageTemplate}</dd>
      <dt>Error code</dt><dd>{report.errorCode}</dd>
      <dt>App version</dt><dd>{report.appVersion}</dd>
      <dt>Browser</dt><dd>{report.browserFamily}</dd>
      <dt>Time</dt><dd>{report.timestamp}</dd>
      <dt>Report ID</dt><dd>{report.reportId}</dd>
    </dl> : !error && <p role="status">Preparing preview…</p>}
    {error && <p role="alert">{error}</p>}
    <footer>
      <button type="button" disabled={sending} onClick={close}>Cancel</button>
      <button type="button" disabled={!report || sending || !!error} onClick={() => void send()}>{sending ? 'Sending…' : 'Send report'}</button>
    </footer>
  </dialog>;
}

export function ErrorReportingSettings() {
  const access = useAccess(), reporting = useContext(ReportingContext);
  const [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  if (!reporting || !allowed(access, 'admin')) return null;
  async function save(value: boolean) {
    setBusy(true); setMessage('');
    try { await reporting!.configure(value); setMessage('Error reporting settings saved.'); }
    catch { setMessage('Could not change error reporting. Try again.'); }
    finally { setBusy(false); }
  }
  return <section aria-labelledby="error-report-settings">
    <h2 id="error-report-settings">Error reports</h2>
    <label className="analytics-toggle"><input type="checkbox" checked={reporting.automatic} disabled={busy}
      onChange={event => void save(event.target.checked)} />Report errors automatically for this workspace</label>
    <p>OpenSight files technical details publicly on GitHub without names, queries or data. Members can always review and send a report themselves.</p>
    {message && <p role="status">{message}</p>}
  </section>;
}
