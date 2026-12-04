import { useEffect, useState } from 'react';
import { RENDERER_LICENSE_NOTICE, type RendererId, type RendererSettings as Settings } from '@opensight/embedding-sdk/renderer';
import { allowed, useAccess } from './access.js';
import { ApiError, type createApiClient } from './api-client.js';

type Client = Pick<ReturnType<typeof createApiClient>, 'getRendererSettings' | 'saveRendererSettings'>;

export function RendererSettings({ client }: { client: Client }) {
  const access = useAccess();
  if (access.mode !== 'hosted' || !allowed(access, 'admin') || access.embed) return null;
  if (access.session?.tenantId) return <section><h2>Chart renderer</h2><p>Renderer selection is available in self-hosted workspaces only.</p></section>;
  if (!access.session?.renderer) return null;
  return <RendererForm key={JSON.stringify([access.session.namespaceId, access.session.id])} client={client} />;
}

function RendererForm({ client }: { client: Client }) {
  const [saved, setSaved] = useState<Settings>();
  const [choice, setChoice] = useState<RendererId>('echarts');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(''), [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setSaved(undefined); setConfirmed(false);
    void client.getRendererSettings(controller.signal).then(current => {
      if (!controller.signal.aborted) { setSaved(current); setChoice(current.config.renderer); }
    }).catch((e: unknown) => { if (!controller.signal.aborted) setError(String(e)); });
    return () => controller.abort();
  }, [client, reload]);
  const canSave = saved && !busy && choice !== saved.config.renderer && (choice === 'echarts' || confirmed);
  async function save() {
    if (!canSave) return;
    setBusy(true); setError(''); setMessage('');
    try {
      const current = await client.saveRendererSettings(choice === 'echarts' ? { renderer: choice } : { renderer: choice, acknowledgedNotice: RENDERER_LICENSE_NOTICE }, saved.revision);
      setSaved(current); setChoice(current.config.renderer); setConfirmed(false); setMessage('Renderer preference saved.');
    } catch (e) {
      if (e instanceof ApiError && e.status === 412) {
        setError('Another administrator changed the renderer. Review the current setting before saving.');
        setReload(n => n + 1);
      } else setError(String(e));
    } finally { setBusy(false); }
  }
  return <section aria-labelledby="renderer-settings-title">
    <h2 id="renderer-settings-title">Chart renderer</h2>
    <p>This setting applies to workspace charts and embeds. ECharts renders all charts until an external renderer is configured.</p>
    {saved ? <form onSubmit={e => { e.preventDefault(); void save(); }}>
      <label>Renderer<select value={choice} disabled={busy} onChange={e => {
        setChoice(e.target.value === 'external' ? 'external' : 'echarts'); setConfirmed(false); setMessage(''); setError('');
      }}><option value="echarts">ECharts (built in)</option><option value="external">External renderer</option></select></label>
      {choice === 'external' && (saved.config.renderer === 'external' ? <p>{RENDERER_LICENSE_NOTICE}</p>
        : <label className="analytics-toggle"><input type="checkbox" checked={confirmed} disabled={busy}
          onChange={e => setConfirmed(e.target.checked)} />{RENDERER_LICENSE_NOTICE}</label>)}
      {saved.config.attestation && <p>Attested by {saved.config.attestation.attestedBy} on <time dateTime={saved.config.attestation.attestedAt}>{saved.config.attestation.attestedAt}</time>.</p>}
      <button type="submit" disabled={!canSave}>{busy ? 'Saving…' : 'Save renderer'}</button>
    </form> : !error && <p role="status">Loading renderer settings…</p>}
    {error && <p role="alert">{error}</p>}{message && <p role="status">{message}</p>}
  </section>;
}
