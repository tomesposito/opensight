import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { createSessionEmbeddingClient, EmbeddingError, type EmbedHostAction, type SessionEmbedUrl } from '@opensight/embedding-sdk';
import {
  appendLog, buildIssuanceRequest, buildNavigate, buildRefresh, buildSetFilter, defaultEmbedOrigin,
  formatLogEntry, type LogEntry, type SandboxConfig,
} from './embed-sandbox.js';
import './embed-sandbox.css';

type Handle = Awaited<ReturnType<ReturnType<typeof createSessionEmbeddingClient>['mount']>>;
type Status = 'idle' | 'issuing' | 'loading' | 'ready' | 'sessionExpired' | 'authorizationRevoked' | 'connectionRequired' | 'saved' | 'error';

function EventLog({ entries, clear }: { entries: LogEntry[]; clear: () => void }) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [entries]);
  return <section>
    <div className="bar"><h2>Event log · UTC</h2><button onClick={clear} disabled={!entries.length}>Clear</button></div>
    <div className="log" role="log" aria-label="Session events" ref={list} tabIndex={0}>
      {entries.map((entry, i) => <div key={i} data-direction={entry.direction}>{formatLogEntry(entry)}</div>)}
    </div>
  </section>;
}

function HostActions({ ready, send }: { ready: boolean; send: (action: EmbedHostAction | string) => void }) {
  const [filter, setFilter] = useState(''), [values, setValues] = useState(''), [path, setPath] = useState('/dashboards');
  return <section>
    <h2>Host actions</h2>
    <fieldset disabled={!ready} className="actions">
      <label>Filter ID<input value={filter} onChange={e => setFilter(e.target.value)} /></label>
      <label>Values, comma-separated<input value={values} onChange={e => setValues(e.target.value)} /></label>
      <button onClick={() => send(buildSetFilter(filter, values))}>Send setFilter</button>
      <label>Path<input value={path} onChange={e => setPath(e.target.value)} /></label>
      <button onClick={() => send(buildNavigate(path))}>Send navigate</button>
      <button onClick={() => send(buildRefresh())}>Send refresh</button>
    </fieldset>
    <p>Actions unlock after the ready event. The dashboard applies permitted filters and refreshes. Only full-app frames handle navigation.</p>
  </section>;
}

function Sandbox() {
  const [apiBase, setApiBase] = useState(location.origin), [origin, setOrigin] = useState<string>();
  const [token, setToken] = useState(''), [anonymous, setAnonymous] = useState(false);
  const [status, setStatus] = useState<Status>('idle'), [error, setError] = useState('');
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const container = useRef<HTMLDivElement>(null), handle = useRef<Handle | null>(null);
  const lifetime = useRef<AbortController | null>(null);
  const embedOrigin = origin ?? defaultEmbedOrigin(apiBase);
  const log = (direction: LogEntry['direction'], name: string, detail = '') => {
    const entry = { at: Date.now(), direction, name, detail };
    setEntries(previous => appendLog(previous, entry));
  };
  const report = (message: string, direction: LogEntry['direction'] = 'local') => {
    setError(message);
    log(direction, 'error', message);
  };
  const release = () => {
    lifetime.current?.abort();
    handle.current?.destroy();
    handle.current = null;
  };
  useEffect(() => release, []);
  const destroy = () => {
    release();
    setStatus('idle');
    setError('');
    log('local', 'destroy');
  };
  const lifecycle = (event: Exclude<Status, 'idle' | 'issuing' | 'loading' | 'error'>) => {
    setError('');
    setStatus(event);
    log('in', event);
  };

  async function issue(controller: AbortController, start: () => Promise<void>) {
    setStatus('issuing');
    setError('');
    try {
      await start();
      if (!controller.signal.aborted) setStatus('loading');
    } catch (cause) {
      if (controller.signal.aborted) return;
      release();
      setStatus('idle');
      report(cause instanceof EmbeddingError ? cause.code : 'ISSUANCE_FAILED — Check the dev API, token and embedding configuration.');
    }
  }

  function mount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const field = (key: string) => String(data.get(key) ?? '').trim();
    const config: SandboxConfig = {
      apiBase, embedOrigin, dashboardId: field('dashboardId'),
      sessionLifetimeInMinutes: field('minutes') ? Number(field('minutes')) : undefined,
      appearancePreset: field('preset') || undefined,
      ...(anonymous
        ? { mode: 'anonymous', namespace: field('namespace'), authorizedResourceArns: field('resources').split(/[,\n]/).map(arn => arn.trim()).filter(Boolean) }
        : { mode: 'registered', userArn: field('userArn') }),
    };
    const request = buildIssuanceRequest(config, token);
    if (typeof request === 'string') return report(request);
    if (embedOrigin === location.origin) return report('PARENT_ORIGIN_MISMATCH — Set the allowed embed origin to the separate dev API origin.');
    const controller = new AbortController();
    lifetime.current = controller;
    log('local', 'mount');
    void issue(controller, async () => {
      const client = createSessionEmbeddingClient({
        allowedEmbedOrigins: [embedOrigin], title: 'Sandbox dashboard',
        async getEmbedUrl(signal) {
          log('out', 'issuance', config.mode);
          const response = await fetch(request.url, { ...request.init, signal: AbortSignal.any([signal, controller.signal]) });
          log('in', 'issuance', `HTTP ${response.status}`);
          if (!response.ok) throw new EmbeddingError(`HTTP_${response.status}`, 'Issuance failed');
          const result: SessionEmbedUrl = await response.json();
          // Only the SDK receives the URL. Never echo a response body or event payload.
          if (typeof result?.sessionId !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(result.sessionId)) {
            throw new EmbeddingError('INVALID_RESPONSE', 'Missing session ID');
          }
          log('in', 'sessionId', result.sessionId === token ? '[redacted]' : result.sessionId);
          return result;
        },
      });
      const mounted = await client.mount(container.current!, {
        appearancePreset: config.appearancePreset,
        onReady: () => lifecycle('ready'),
        onSessionExpired: () => lifecycle('sessionExpired'),
        onAuthorizationRevoked: () => lifecycle('authorizationRevoked'),
        onConnectionRequired: () => lifecycle('connectionRequired'),
        onSaved: () => lifecycle('saved'),
        onError: e => { setStatus('error'); report(e.code, 'in'); },
        onDataEvent: event => log('in', event.type),
        onHeight: height => log('in', 'height', `${height}px`),
      });
      if (controller.signal.aborted) mounted.destroy();
      else handle.current = mounted;
    });
  }

  const refresh = () => {
    const current = handle.current;
    if (!current || !lifetime.current) return;
    log('local', 're-issue + refresh');
    void issue(lifetime.current, () => current.refresh());
  };
  const send = (action: EmbedHostAction | string) => {
    if (typeof action === 'string') return report(action);
    if (!handle.current || status !== 'ready') return report('FRAME_NOT_READY');
    try {
      handle.current.sendAction(action);
      setError('');
      log('out', action.type);
    } catch (cause) { report(cause instanceof EmbeddingError ? cause.code : 'ACTION_FAILED'); }
  };

  return <>
    <header>
      <h1>OpenSight · Embed sandbox</h1>
      <p>Local development only. This tool is excluded from shipped builds. Your API token stays in page memory and is sent only for issuance.</p>
    </header>
    <main>
      <form onSubmit={mount} autoComplete="off" noValidate>
        <h2>Session setup</h2>
        <fieldset disabled={status !== 'idle'}>
          <label>API base URL<input type="url" value={apiBase} onChange={e => setApiBase(e.target.value)} /></label>
          <label>Allowed embed origin<input type="url" value={embedOrigin} onChange={e => setOrigin(e.target.value)}
            onBlur={() => { if (!origin) setOrigin(undefined); }} /></label>
          <p>Keep the API base at the page origin for Vite. Set the separate frame origin to <code>http://127.0.0.1:3000</code> for local sessions.</p>
          <label>API token<input type="password" autoComplete="off" value={token} onChange={e => setToken(e.target.value)} /></label>
          <label>Mode<select aria-label="Mode" value={anonymous ? 'anonymous' : 'registered'} onChange={e => setAnonymous(e.target.value === 'anonymous')}>
            <option value="registered">Registered</option><option value="anonymous">Anonymous</option>
          </select></label>
          <label>Dashboard ID<input name="dashboardId" /></label>
          {anonymous ? <>
            <label>Namespace<input name="namespace" /></label>
            <label>Authorized resource ARNs<textarea name="resources" rows={3} placeholder="One dashboard ARN per line" /></label>
          </> : <label>User ARN<input name="userArn" placeholder="urn:opensight:namespace:user/id" /></label>}
          <label>Session minutes (optional)<input name="minutes" type="number" min="15" max="600" placeholder="15–600" /></label>
          <label>Appearance preset (optional)<input name="preset" /></label>
        </fieldset>
        <div className="buttons">
          <button type="submit" className="primary" disabled={status !== 'idle'}>Mount</button>
          <button type="button" disabled={status === 'idle' || status === 'issuing'} onClick={refresh}>Re-issue + refresh</button>
          <button type="button" disabled={status === 'idle'} onClick={destroy}>Destroy</button>
        </div>
      </form>
      <div className="workspace">
        {error && <div role="alert">{error}</div>}
        <section className="dashboard">
          <div className="bar"><h2>Embedded dashboard</h2><span role="status">{status}</span></div>
          <div className="frame" ref={container} />
        </section>
        <HostActions ready={status === 'ready'} send={send} />
        <EventLog entries={entries} clear={() => setEntries([])} />
      </div>
    </main>
  </>;
}

createRoot(document.getElementById('root')!).render(<Sandbox />);
