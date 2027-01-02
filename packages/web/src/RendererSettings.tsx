import { ErrorBanner } from './ErrorBanner.js';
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
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(''), [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setSaved(undefined);
    void client.getRendererSettings(controller.signal).then(current => {
      if (!controller.signal.aborted) { setSaved(current); setChoice(current.config.renderer); }
    }).catch((e: unknown) => { if (!controller.signal.aborted) setError(String(e)); });
    return () => controller.abort();
  }, [client, reload]);
  const canSave = saved && !busy && choice !== saved.config.renderer;
  async function save() {
    if (!canSave) return;
    setBusy(true); setError(''); setMessage('');
    try {
      const current = await client.saveRendererSettings(choice === 'external'
        ? { renderer: choice, acknowledgedNotice: RENDERER_LICENSE_NOTICE }
        : { renderer: choice }, saved.revision);
      setSaved(current); setChoice(current.config.renderer); setMessage('Renderer preference saved.');
    } catch (e) {
      if (e instanceof ApiError && e.status === 412) {
        setError('Another administrator changed the renderer. Review the current setting before saving.');
        setReload(n => n + 1);
      } else setError(String(e));
    } finally { setBusy(false); }
  }
  return <section aria-labelledby="renderer-settings-title">
    <h2 id="renderer-settings-title">Chart renderer</h2>
    <p>This setting applies to workspace charts and embeds.</p>
    {saved ? <form onSubmit={e => { e.preventDefault(); void save(); }}>
      <label>Renderer<select value={choice} disabled={busy} onChange={e => {
        const { value } = e.target;
        setChoice(value === 'native' || value === 'external' ? value : 'echarts'); setMessage(''); setError('');
      }}>
        <option value="echarts">ECharts (built in)</option>
        <option value="native">Native SVG (built in)</option>
        {saved.config.renderer === 'external' && <option value="external">External renderer</option>}
      </select></label>
      {choice === 'external' && saved.config.renderer === 'external' && <p>{RENDERER_LICENSE_NOTICE}</p>}
      {saved.config.attestation && <p>Attested by {saved.config.attestation.attestedBy} on <time dateTime={saved.config.attestation.attestedAt}>{saved.config.attestation.attestedAt}</time>.</p>}
      <button type="submit" disabled={!canSave}>{busy ? 'Saving…' : 'Save renderer'}</button>
    </form> : !error && <p role="status">Loading renderer settings…</p>}
    {error && <ErrorBanner>{error}</ErrorBanner>}{message && <p role="status">{message}</p>}
  </section>;
}
