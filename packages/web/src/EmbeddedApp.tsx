import { flushSync } from 'react-dom';
import { useEffect, useRef, useState } from 'react';
import App, { type EmbeddedAppProps } from './App.js';
import { startEmbedTransport, type EmbedShell, type EmbedTransport, type SessionState } from './embed-transport.js';
import { embedAppClient } from './embed-app-client.js';

export function EmbeddedApp({ shell, bootstrap }: { shell: EmbedShell; bootstrap: string }) {
  const [state, setState] = useState<SessionState>('loading');
  const [application, setApplication] = useState<EmbeddedAppProps>();
  const transportRef = useRef<EmbedTransport | null>(null);
  useEffect(() => {
    let client: ReturnType<typeof embedAppClient> | undefined;
    let initialized = false;
    const transport = startEmbedTransport(shell, bootstrap, state => {
      if (state === 'ready') flushSync(() => setState(state)); else setState(state);
      if (['expired', 'revoked', 'error', 'saved'].includes(state)) { initialized = false; client?.clear(); setApplication(undefined); }
    }, async transport => {
      // Reconnect after idle must not re-initialize: the mounted application holds unsaved drafts, and hiding protected content must not discard them.
      if (initialized) { transport.ready(); return; }
      initialized = true;
      client = embedAppClient(transport);
      const session = await client.session();
      window.history.replaceState(null, '', `#${shell.fullApp!.landingRoute}`);
      setApplication({ api: client.api, session, embed: { events: transport.events, surface: shell.surface, loadAnalysis: client.loadAnalysis, authorizeRoute: client.authorizeRoute, storage: client.storage } });
      transport.ready();
    });
    transportRef.current = transport;
    return () => { transport.destroy(); client?.clear(); };
  }, [shell, bootstrap]);
  const connectable = state === 'idle' || state === 'unavailable';
  return <>
    {state !== 'ready' && <section role="status"><h1>{state === 'expired' ? 'Session expired' : state === 'revoked' ? 'Access revoked' : state === 'error' ? 'Embedded application unavailable' : state === 'idle' ? 'Connect to view' : state === 'connecting' ? 'Connecting…' : state === 'unavailable' ? 'Connection unavailable' : 'Checking access…'}</h1>
      {connectable && <><p>{state === 'idle' ? 'Connect to check access and load current data. Idle views hide their data after 45 seconds.' : 'The workspace could not be reached. Choose Connect to try again.'}</p>
        <button type="button" onClick={() => { void transportRef.current?.connect?.().catch(() => {}); }}>Connect</button></>}
      {state === 'connecting' && <p>The workspace may take a moment to wake up.</p>}
    </section>}
    {application && <div hidden={state !== 'ready'}><App embedded={application} /></div>}
  </>;
}
