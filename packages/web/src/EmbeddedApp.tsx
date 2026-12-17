import { flushSync } from 'react-dom';
import { useEffect, useRef, useState } from 'react';
import App, { type EmbeddedAppProps } from './App.js';
import { startEmbedTransport, type EmbedShell, type EmbedTransport, type SessionState } from './embed-transport.js';
import { embedAppClient } from './embed-app-client.js';
import { observeEmbedHeight } from './embed-height.js';

export function EmbeddedApp({ shell, bootstrap }: { shell: EmbedShell; bootstrap: string }) {
  const [state, setState] = useState<SessionState>('loading');
  const [application, setApplication] = useState<EmbeddedAppProps>();
  const transportRef = useRef<EmbedTransport | null>(null);
  const appRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let client: ReturnType<typeof embedAppClient> | undefined;
    let initialized = false, superseded = false;
    const transport = startEmbedTransport(shell, bootstrap, state => {
      // On-demand hides must land before the next paint, like the fixed-surface renderer: a queued update could flash protected content on resume.
      if (state === 'ready' || shell.idleReconnect) flushSync(() => setState(state)); else setState(state);
      if (['expired', 'revoked', 'error', 'saved'].includes(state)) { superseded = true; initialized = false; client?.clear(); setApplication(undefined); }
    }, async transport => {
      // Reconnect after idle must not re-initialize: the mounted application holds unsaved drafts, and hiding protected content must not discard them.
      if (initialized) { transport.ready(); return; }
      client = embedAppClient(transport, { onDemand: shell.idleReconnect === true });
      const session = await client.session();
      // A terminal state during the session read wins: never remount protected content the session no longer authorizes.
      if (superseded) return;
      window.history.replaceState(null, '', `#${shell.fullApp!.landingRoute}`);
      setApplication({ api: client.api, session, embed: { events: transport.events, surface: shell.surface, loadAnalysis: client.loadAnalysis, authorizeRoute: client.authorizeRoute, storage: client.storage } });
      initialized = true;
      transport.ready();
    });
    transportRef.current = transport;
    return () => { superseded = true; transport.destroy(); client?.clear(); };
  }, [shell, bootstrap]);
  useEffect(() => {
    if (state === 'ready' && appRef.current && transportRef.current) {
      return observeEmbedHeight([appRef.current], transportRef.current.events.height);
    }
  }, [state, application]);
  // A modal dialog left open inside the hidden application would make the sibling Connect button inert; close dialogs whenever the app is not shown.
  useEffect(() => {
    if (state !== 'ready') appRef.current?.querySelectorAll<HTMLDialogElement>('dialog[open]').forEach(dialog => dialog.close());
  }, [state]);
  const connectable = state === 'idle' || state === 'unavailable';
  return <>
    {state !== 'ready' && <section role="status"><h1>{state === 'expired' ? 'Session expired' : state === 'revoked' ? 'Access revoked' : state === 'error' ? 'Embedded application unavailable' : state === 'idle' ? 'Connect to view' : state === 'connecting' ? 'Connecting…' : state === 'unavailable' ? 'Connection unavailable' : 'Checking access…'}</h1>
      {connectable && <><p>{state === 'idle' ? 'Connect to check access and load current data. Idle views hide their data after 45 seconds.' : 'The workspace could not be reached. Choose Connect to try again.'}</p>
        <button type="button" onClick={() => { void transportRef.current?.connect?.().catch(() => {}); }}>Connect</button></>}
      {state === 'connecting' && <p>The workspace may take a moment to wake up.</p>}
    </section>}
    {application && <div ref={appRef} hidden={state !== 'ready'}><App embedded={application} /></div>}
  </>;
}
