import { ErrorBanner } from './ErrorBanner.js';
import { useEffect, useState } from 'react';
import { allowed, useAccess } from './access.js';
import { ApiError, type createApiClient, type QueryTimeoutConfig } from './api-client.js';

type Client = Pick<ReturnType<typeof createApiClient>, 'getQueryTimeoutSettings' | 'saveQueryTimeoutSettings'>;

export function QueryTimeoutSettings({ client }: { client: Client }) {
  const access = useAccess();
  if (access.mode !== 'hosted' || !allowed(access, 'admin') || access.embed || !access.session) return null;
  const { namespaceId, tenantId, id } = access.session;
  return <TimeoutForm key={JSON.stringify([tenantId, namespaceId, id])} client={client} />;
}

function duration(ms: number) {
  return ms === 1000 ? '1 second' : `${ms / 1000} seconds`;
}

function TimeoutForm({ client }: { client: Client }) {
  const [saved, setSaved] = useState<QueryTimeoutConfig>();
  const [seconds, setSeconds] = useState('');
  const [busy, setBusy] = useState(false), [unavailable, setUnavailable] = useState(false);
  const [message, setMessage] = useState(''), [error, setError] = useState('');
  const [reload, setReload] = useState(0);

  function display(current: QueryTimeoutConfig) {
    setSaved(current);
    // The API also accepts millisecond values. Never round one into a proposed change.
    const value = current.configuredMs ?? current.effectiveMs;
    setSeconds(value % 1000 === 0 ? String(value / 1000) : '');
  }

  useEffect(() => {
    const controller = new AbortController();
    setSaved(undefined); setUnavailable(false);
    void client.getQueryTimeoutSettings(controller.signal).then(current => {
      if (!controller.signal.aborted) display(current);
    }).catch((e: unknown) => {
      if (controller.signal.aborted) return;
      if (e instanceof ApiError && e.status === 409) setUnavailable(true);
      else setError('Could not load the query timeout. Try again.');
    });
    return () => controller.abort();
  }, [client, reload]);

  const ms = Number(seconds) * 1000;
  const valid = /^\d+$/.test(seconds) && ms >= 1000 && Number.isSafeInteger(ms);
  const over = saved && ms > saved.deploymentMaximumMs;
  const canSave = saved && !busy && valid && !over && ms !== saved.configuredMs;
  async function save(queryTimeoutMs: number | null) {
    if (!saved || busy || (queryTimeoutMs === null ? saved.configuredMs === null : !canSave)) return;
    setBusy(true); setMessage(''); setError('');
    try {
      display(await client.saveQueryTimeoutSettings({ queryTimeoutMs }, saved.revision));
      setMessage(queryTimeoutMs === null ? 'Default timeout restored.' : 'Query timeout saved.');
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setUnavailable(true);
      else if (e instanceof ApiError && e.status === 412) {
        setError('Another administrator changed the timeout. Review the latest setting before saving.');
        setReload(n => n + 1);
      } else if (e instanceof ApiError && e.errorCode === 'QUERY_TIMEOUT_EXCEEDS_MAXIMUM') {
        setError('That timeout is above the deployment maximum. Choose a shorter time.');
      } else setError('Could not save the query timeout. Try again.');
    } finally { setBusy(false); }
  }

  return <section aria-labelledby="query-timeout-title">
    <h2 id="query-timeout-title">Query timeout</h2>
    {unavailable ? <p>The deployment manages your query timeout.</p> : <>
      {saved ? <>
        <p>{`Your queries stop after ${duration(saved.effectiveMs)}. `}
          {saved.configuredMs === null ? 'Your workspace uses the deployment default.'
            : saved.configuredMs === saved.effectiveMs ? 'Your workspace administrator set this timeout.'
            : `Your workspace administrator set the timeout to ${duration(saved.configuredMs)}.`}
          {(saved.configuredMs ?? saved.defaultMs) > saved.deploymentMaximumMs && ' The deployment maximum takes precedence.'}</p>
        <p id="query-timeout-range">{`The default is ${duration(saved.defaultMs)}. The maximum is ${duration(saved.deploymentMaximumMs)}.`}</p>
        <form onSubmit={e => { e.preventDefault(); void save(ms); }}>
          <label>Timeout in whole seconds
            <input type="number" min={1} max={Math.floor(saved.deploymentMaximumMs / 1000)} step={1} required
              aria-describedby="query-timeout-range" value={seconds} disabled={busy || saved.deploymentMaximumMs < 1000}
              onChange={e => { setSeconds(e.target.value); setError(''); setMessage(''); }} />
          </label>
          <button type="submit" disabled={!canSave}>Save</button>
          <button type="button" disabled={busy || saved.configuredMs === null} onClick={() => void save(null)}>Use default</button>
        </form>
        {saved.deploymentMaximumMs < 1000 ? <p>The maximum is below the one-second minimum for a custom timeout.</p>
          : over ? <p role="alert">Choose a timeout at or below the maximum of {duration(saved.deploymentMaximumMs)}.</p>
          : seconds && !valid && <p role="alert">Enter a whole number of seconds, starting at 1.</p>}
      </> : !error && <p role="status">Loading query timeout…</p>}
      {error && <ErrorBanner>{error}</ErrorBanner>}{message && <p role="status">{message}</p>}
    </>}
  </section>;
}
