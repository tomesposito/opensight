import { BillingPanel, TrialBanner } from './TrialBilling.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AccessProvider, demoAccess, type Session, type Access } from './access.js';
import { ApiError, type createApiClient, type LoginInput, type LoginResult, type SignInLink, type SignInReset, type SignedIn } from './api-client.js';
import { FirstRun, type StartupIssue } from './FirstRun.js';
import { WorkspaceLoading, type WorkspaceStage } from './WorkspaceLoading.js';
import { SignIn } from './SignIn.js';
import { authNotice, type AuthNotice } from './auth-errors.js';
import { StartupError } from './workspace-startup.js';
import { InvitationEnrollment, type EnrollmentCredentials } from './InvitationEnrollment.js';
import { AcceptInvitation } from './UserManagement.js';

type Client = Pick<ReturnType<typeof createApiClient>, 'getSession'> & Partial<Pick<ReturnType<typeof createApiClient>, 'checkout' | 'requestPaidPlan' | 'withdrawPaidRequest' | 'exportWorkspace' | 'closeWorkspace' | 'getLocalData' | 'enroll' | 'acceptEnrollment' | 'completeReset' | 'acceptInvitation' | 'login' | 'selectWorkspace' | 'restoreSession' | 'linkIdentity' | 'listOwnMerges' | 'logout' | 'clearSession' | 'onDemand' | 'connect' | 'subscribeAvailability'>> & Access['aiClient'];
export const SESSION_TIMEOUT_MS = 10_000;

function startupIssue(error: unknown): StartupIssue {
  if (error instanceof ApiError) {
    if (error.errorCode === 'SECURITY_NOT_CONFIGURED') return 'not-configured';
    if (error.status === 401 || error.status === 403) return 'sign-in';
  }
  return 'unavailable';
}

function canRestore(client: Client): boolean {
  if (!client.restoreSession) return false;
  if (!client.onDemand) return true;
  try {
    return window.document.cookie.split(';').some(cookie => cookie.trim() === 'opensight-session-hint=1');
  } catch {
    // Cookie access can be blocked by the browser. Wait for a sign-in submit.
    return false;
  }
}

type Recovery = { action: 'restore' | 'reconnect'; error: StartupError };

/** Samples are an explicit UI choice, never a credential or auth fallback. */
export function SessionGate({ client, offline, children, invitation }: { client: Client; offline: boolean; children: ReactNode; invitation?: { token: string; onAccepted(): void } }) {
  const [invitationSignIn, setInvitationSignIn] = useState<string>();
  const [reset, setReset] = useState<SignInReset>();
  useEffect(() => { setReset(undefined); }, [client]);
  const [enrolledCredentials, setEnrolledCredentials] = useState<EnrollmentCredentials>();
  const [demo, setDemo] = useState(false);
  const [session, setSession] = useState<Session>();
  const [local, setLocal] = useState(false);
  const [issue, setIssue] = useState<StartupIssue>();
  const [restoring, setRestoring] = useState(() => !offline && canRestore(client));
  const restoredClient = useRef<Client | undefined>(undefined);
  const skipRestoredCheck = useRef(false);
  const [stage, setStage] = useState<WorkspaceStage>();
  const [recovery, setRecovery] = useState<Recovery>();
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const [checking, setChecking] = useState(!client.onDemand);
  const [attempt, setAttempt] = useState(0);
  const [expiresAt, setExpiresAt] = useState<number>();
  const [notice, setNotice] = useState<AuthNotice>();
  const [linkOpen, setLinkOpen] = useState(false);
  useEffect(() => { setLinkOpen(false); }, [client, session?.id, session?.namespaceId]);
  const [signingOut, setSigningOut] = useState(false);
  const currentSession = useRef(session); currentSession.current = session;
  const currentExpiry = useRef(expiresAt); currentExpiry.current = expiresAt;
  const refreshRequest = useRef<AbortController | undefined>(undefined);
  const authRequest = useRef<AbortController | undefined>(undefined);
  const revision = useRef(0), requireSignIn = useRef(false);
  function cancelRefresh() { revision.current++; refreshRequest.current?.abort(); refreshRequest.current = undefined; }
  function expire() {
    cancelRefresh(); authRequest.current?.abort(); setRecovery(undefined); client.clearSession?.(); requireSignIn.current = true;
    setSession(undefined); setExpiresAt(undefined); setLocal(false); setChecking(false); setIssue('sign-in');
    setNotice(authNotice(new ApiError('Expired', 401, 'SESSION_EXPIRED')));
  }
  useEffect(() => () => { authRequest.current?.abort(); client.clearSession?.(); }, [client]);

  // Startup owns its 120s budget. Only once ready does the single, non-retried
  // auth/session request start its own deadline.
  async function sessionRequest<T>(controller: AbortController, next: WorkspaceStage | undefined,
    request: (signal: AbortSignal, onAuthenticated: () => void) => Promise<T>): Promise<T> {
    const { signal } = controller;
    authRequest.current = controller;
    let deadline: number | undefined;
    try {
      if (client.onDemand) {
        setStage('waking');
        try {
          if (!client.connect) throw new StartupError('WORKSPACE_UNAVAILABLE');
          await client.connect(signal);
          signal.throwIfAborted();
        } catch (error) {
          if (signal.aborted) throw new StartupError('WORKSPACE_CONNECT_CANCELLED');
          throw error instanceof StartupError ? error : new StartupError('WORKSPACE_UNAVAILABLE');
        }
        setStage(next);
      }
      deadline = window.setTimeout(() => controller.abort(new DOMException('Session request timed out.', 'TimeoutError')), SESSION_TIMEOUT_MS);
      const result = await request(signal, () => { if (client.onDemand && !signal.aborted) setStage('loading-session'); });
      signal.throwIfAborted();
      return result;
    } finally {
      window.clearTimeout(deadline);
      if (authRequest.current === controller) { authRequest.current = undefined; setStage(undefined); }
    }
  }

  function admit(value: SignedIn) {
    requireSignIn.current = false;
    setSession(value.session); setExpiresAt(value.expiresAt); setLocal(false);
    setIssue(undefined); setNotice(undefined); setChecking(false); setRecovery(undefined);
  }

  useEffect(() => {
    if (offline || demo || !canRestore(client) || restoredClient.current === client) { setRestoring(false); return; }
    let active = true;
    const controller = new AbortController();
    setRestoring(true);
    void (async () => {
      // Let StrictMode's effect cleanup cancel before starting a rotating POST.
      await Promise.resolve();
      if (!active) return;
      try {
        const value = await sessionRequest(controller, 'restoring', (signal, verified) => client.restoreSession!(signal, verified));
        if (active) { skipRestoredCheck.current = true; admit(value); }
      } catch (error) {
        if (!active || !client.onDemand) return;
        if (error instanceof StartupError) setRecovery({ action: 'restore', error });
        else if (!(error instanceof ApiError && error.errorCode === 'AUTHENTICATION_FAILED')) setNotice(authNotice(error));
      } finally {
        if (active) { restoredClient.current = client; setRestoring(false); }
      }
    })();
    return () => { active = false; controller.abort(); };
  }, [client, offline, demo, restoreAttempt]);
  useEffect(() => {
    if (!client.onDemand || offline || demo) return;
    const resumed = () => { if (currentExpiry.current !== undefined && Date.now() >= currentExpiry.current) expire(); };
    window.addEventListener('focus', resumed); window.document?.addEventListener('visibilitychange', resumed);
    const unsubscribe = client.subscribeAvailability?.(event => {
      cancelRefresh(); authRequest.current?.abort();
      setSession(undefined); setLocal(false); setChecking(false);
      if (event.kind === 'authentication-required') {
        setRecovery(undefined); requireSignIn.current = true; setExpiresAt(undefined); setIssue('sign-in');
        setNotice(authNotice(new ApiError('Sign in again.', 401, event.errorCode)));
      } else {
        setIssue(undefined);
        if (currentSession.current || currentExpiry.current !== undefined) {
          setRecovery({ action: 'reconnect', error: new StartupError(event.errorCode ?? 'WORKSPACE_UNAVAILABLE') });
        }
      }
    });
    return () => { unsubscribe?.(); window.removeEventListener('focus', resumed); window.document?.removeEventListener('visibilitychange', resumed); };
  }, [client, offline, demo]);
  useEffect(() => {
    if (expiresAt === undefined || offline || demo) return;
    const timer = window.setTimeout(expire, Math.max(0, expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expiresAt, client, offline, demo]);
  useEffect(() => {
    if (offline || demo || restoring || client.onDemand) return;
    let active = true;
    let deadline: number | undefined;
    const refresh = async () => {
      if (authRequest.current || requireSignIn.current) return;
      if (currentExpiry.current !== undefined && Date.now() >= currentExpiry.current) { expire(); return; }
      if (refreshRequest.current) return;
      const controller = new AbortController(), version = revision.current;
      refreshRequest.current = controller;
      setChecking(true);
      const requestDeadline = window.setTimeout(() => controller.abort(), SESSION_TIMEOUT_MS);
      deadline = requestDeadline;
      try {
        const value = await client.getSession(controller.signal);
        if (active && version === revision.current && !controller.signal.aborted) { setSession(value); setLocal(false); setIssue(undefined); setNotice(undefined); }
      } catch (error: unknown) {
        let localData = false;
        if (error instanceof ApiError && error.errorCode === 'SECURITY_NOT_CONFIGURED' && client.getLocalData) {
          try { localData = await client.getLocalData(controller.signal); } catch { /* A failed probe never enables local access. */ }
        }
        if (active && version === revision.current) {
          const nextIssue = startupIssue(error);
          if (nextIssue === 'sign-in') {
            if (currentSession.current || error instanceof ApiError && !['AUTHENTICATION_FAILED', 'PRINCIPAL_REQUIRED', undefined].includes(error.errorCode)) {
              setNotice(currentSession.current && error instanceof ApiError && error.errorCode === 'AUTHENTICATION_FAILED'
                ? { code: error.errorCode, message: 'Your session is no longer valid. Sign in again to continue.' } : authNotice(error));
            }
            if (currentSession.current) { client.clearSession?.(); requireSignIn.current = true; }
            setExpiresAt(undefined);
          }
          setSession(undefined); setLocal(localData); setIssue(nextIssue);
        }
      } finally {
        window.clearTimeout(requestDeadline);
        if (refreshRequest.current === controller) refreshRequest.current = undefined;
        if (active && version === revision.current) setChecking(false);
      }
    };
    if (skipRestoredCheck.current) skipRestoredCheck.current = false;
    else void refresh();
    const timer = window.setInterval(() => void refresh(), 30_000);
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      cancelRefresh();
      window.clearTimeout(deadline);
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [client, offline, demo, attempt, restoring]);

  async function retryConnection() {
    if (!recovery || authRequest.current) return;
    if (recovery.action === 'restore') {
      restoredClient.current = undefined;
      setRestoring(canRestore(client)); setRecovery(undefined); setRestoreAttempt(n => n + 1);
      return;
    }
    const controller = new AbortController();
    try {
      const value = await sessionRequest(controller, 'loading-session', signal => client.getSession(signal));
      setSession(value); setIssue(undefined); setNotice(undefined); setRecovery(undefined);
    } catch (error) {
      // Navigation, expiry and availability events already chose the next screen.
      const { aborted, reason } = controller.signal;
      if (aborted && !(reason instanceof StartupError) && reason?.name !== 'TimeoutError') return;
      if (startupIssue(error) === 'sign-in') {
        client.clearSession?.(); requireSignIn.current = true; setExpiresAt(undefined);
        setRecovery(undefined); setIssue('sign-in'); setNotice(authNotice(error));
      } else {
        setRecovery({ action: 'reconnect', error: error instanceof StartupError ? error : new StartupError('WORKSPACE_UNAVAILABLE') });
      }
    }
  }

  async function signIn(input: LoginInput, remember: boolean): Promise<LoginResult | void> {
    if (!client.login) throw new ApiError('Unavailable', 503, 'BUILTIN_AUTH_UNAVAILABLE');
    cancelRefresh();
    const value = await sessionRequest(new AbortController(), undefined, (signal, verified) => client.login!(input, remember, signal, verified));
    if ('kind' in value && value.kind === 'reset') { setReset(value); return; }
    if (!('session' in value)) return value;
    admit(value);
  }

  async function selectWorkspace(selectionToken: string, tenantId: string, remember: boolean) {
    if (!client.selectWorkspace) throw new ApiError('Unavailable', 503, 'BUILTIN_AUTH_UNAVAILABLE');
    cancelRefresh();
    const value = await sessionRequest(new AbortController(), undefined, (signal, verified) => client.selectWorkspace!(selectionToken, tenantId, remember, signal, verified));
    admit(value);
  }
  async function signOut() {
    if (authRequest.current) return;
    cancelRefresh(); requireSignIn.current = true;
    setSession(undefined); setExpiresAt(undefined); setIssue('sign-in'); setSigningOut(true);
    const controller = new AbortController(); authRequest.current = controller;
    const deadline = window.setTimeout(() => controller.abort(), SESSION_TIMEOUT_MS);
    try {
      if (!client.logout) throw new ApiError('Unavailable', 503, 'BUILTIN_AUTH_UNAVAILABLE');
      await client.logout(controller.signal);
      if (!controller.signal.aborted) setNotice({ message: 'You have signed out.', kind: 'info' });
    } catch (error: unknown) {
      setNotice({ ...authNotice(error), message: `Sign-out could not be confirmed by the server. This page has cleared your sign-in. ${authNotice(error).message}` });
    } finally {
      window.clearTimeout(deadline);
      if (authRequest.current === controller) authRequest.current = undefined;
      setSigningOut(false); setChecking(false);
    }
  }
  const retry = () => { requireSignIn.current = false; setAttempt(n => n + 1); };
  const explore = () => {
    authRequest.current?.abort(); client.clearSession?.(); setSession(undefined); setExpiresAt(undefined);
    setRecovery(undefined); setStage(undefined); setDemo(true);
    if (client.onDemand) restoredClient.current = client;
  };
  const progress = client.onDemand && (stage || restoring) ? <WorkspaceLoading stage={stage ?? 'waking'}
    cancel={() => authRequest.current?.abort(new StartupError('WORKSPACE_CONNECT_CANCELLED'))} explore={explore} /> : undefined;
  if (offline) return <AccessProvider access={demoAccess}>{children}</AccessProvider>;
  if (demo) return <>
    <aside className="fixture-demo-banner" aria-label="Fixture demo">
      <span><strong>Fixture demo</strong> · Public samples only · No hosted session</span>
      <button type="button" onClick={() => { setSession(undefined); requireSignIn.current = false; setDemo(false); }}>Return to setup</button>
    </aside>
    <AccessProvider access={demoAccess}>{children}</AccessProvider>
  </>;
  if (progress && (restoring || recovery)) return progress;
  if (recovery) return <div className="sign-in-page"><main className="sign-in-main">
    <section className="sign-in-card" aria-labelledby="connection-title">
      <h1 id="connection-title">Workspace connection</h1>
      <p role="alert" className="sign-in-alert">{recovery.error.message}</p>
      <button className="sign-in-primary" type="button" onClick={() => void retryConnection()}>Retry connection</button>
      <button className="sign-in-secondary" type="button" onClick={() => { client.clearSession?.(); setExpiresAt(undefined); setRecovery(undefined); }}>Sign in</button>
    </section>
    <nav className="sign-in-links" aria-label="Startup options"><button type="button" onClick={explore}>Explore sample data</button></nav>
  </main></div>;
  if (local) return <AccessProvider access={{ mode: 'local' }}>{children}</AccessProvider>;
  if (signingOut) return <div className="sign-in-page"><main className="sign-in-main"><p className="sign-in-status" role="status">Signing out…</p></main></div>;
  if (!session && (issue === 'sign-in' || client.onDemand)) {
    if (reset) return <InvitationEnrollment token={reset.resetToken} reset={reset} client={client}
      onEnrolled={credentials => {
        setReset(undefined); setEnrolledCredentials(credentials); requireSignIn.current = true;
        setNotice({ kind: 'info', message: 'Password and authenticator updated. Sign in with a fresh code from your new authenticator.' });
      }}
      onSignIn={() => { setReset(undefined); setNotice(undefined); }} />;
    if (invitation && invitationSignIn !== invitation.token) return <InvitationEnrollment key={invitation.token} token={invitation.token} client={client}
      onEnrolled={credentials => {
        setEnrolledCredentials(credentials); requireSignIn.current = true;
        setNotice({ kind: 'info', message: 'Your account is ready. Sign in with the password you just set and a fresh authenticator code. Wait for the code to change after confirming setup.' });
        invitation.onAccepted();
      }} onSignIn={() => {
        setInvitationSignIn(invitation.token);
        setNotice({ kind: 'info', message: 'Already enrolled? Sign in with your existing credentials, then accept this invitation.' });
      }} />;
    return <SignIn progress={progress} notice={notice} initialCredentials={enrolledCredentials} onCredentialsConsumed={() => setEnrolledCredentials(undefined)} onSignIn={signIn} onSelectWorkspace={selectWorkspace} onRetry={client.onDemand ? undefined : retry} onDemo={explore} />;
  }
  // While the first session check is in flight we know nothing yet — render a minimal
  // loading state in the sign-in shell so the landing page never flashes before auth.
  // The sample-data escape hatch stays available for slow checks.
  if (restoring || (!session && checking && !issue)) return <div className="sign-in-page"><main className="sign-in-main">
    <p className="sign-in-status" role="status">Checking your workspace…</p>
    <nav className="sign-in-links" aria-label="Startup options"><button type="button" onClick={explore}>Explore sample data</button></nav>
  </main></div>;
  if (!session) return <FirstRun issue={issue} checking={checking} onRetry={retry} onDemo={explore} />;
  const paused = session.billingPaused === true || session.trial?.daysRemaining === 0;
  if (paused) return <div className="trial-page"><header className="trial-appbar">{session.workspaceName ?? 'OpenSight'}</header><BillingPanel session={session} client={client} paused /></div>;
  const links = expiresAt !== undefined && client.linkIdentity && client.listOwnMerges
    ? { linkIdentity: client.linkIdentity, listOwnMerges: client.listOwnMerges } : undefined;
  return <AccessProvider access={{ mode: 'hosted', session, aiClient: client, ...(client.logout ? { signOut } : {}),
    ...(links ? { linkSignIn: () => setLinkOpen(true) } : {}) }}>
    {links && linkOpen && <LinkSignIn {...links} close={() => setLinkOpen(false)} />}
    {client.onDemand && <span className="sr-only" role="status">Workspace session ready.</span>}
    {invitation && client.acceptInvitation
    ? <AcceptInvitation key={invitation.token} token={invitation.token} client={{ acceptInvitation: client.acceptInvitation }} onAccepted={invitation.onAccepted} /> : <><TrialBanner key={session.tenantId} session={session} />{children}</>}</AccessProvider>;
}

function LinkSignIn({ linkIdentity, listOwnMerges, close }: Required<Pick<Client, 'linkIdentity' | 'listOwnMerges'>> & { close(): void }) {
  const dialog = useRef<HTMLDialogElement>(null), request = useRef<AbortController | undefined>(undefined);
  const [email, setEmail] = useState(''), [password, setPassword] = useState(''), [code, setCode] = useState('');
  const [busy, setBusy] = useState(false), [linked, setLinked] = useState(false), [error, setError] = useState('');
  const [history, setHistory] = useState<SignInLink[]>([]), [historyError, setHistoryError] = useState(false);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { request.current?.abort(); element?.close(); };
  }, []);
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller;
    setHistoryError(false);
    void listOwnMerges(signal).then(rows => { if (!signal.aborted) setHistory(rows); })
      .catch(() => { if (!signal.aborted) setHistoryError(true); });
    return () => controller.abort();
  }, [listOwnMerges, linked]);
  async function submit() {
    if (request.current || linked) return;
    const controller = new AbortController();
    request.current = controller; setBusy(true); setError('');
    try {
      await linkIdentity({ email: email.trim(), password, code }, controller.signal);
      if (!controller.signal.aborted) { setLinked(true); setEmail(''); setHistory([]); }
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof ApiError && failure.status === 429
        ? 'Please wait a few minutes before trying again.' : 'We couldn’t link these sign-ins. Check the details and try again.');
    } finally {
      request.current = undefined;
      if (!controller.signal.aborted) { setBusy(false); setPassword(''); setCode(''); }
    }
  }
  return <dialog ref={dialog} className="sign-in-card link-sign-in" aria-labelledby="link-title"
    onCancel={event => { event.preventDefault(); close(); }}>
    <h2 id="link-title">Link another sign-in</h2>
    {linked ? <p role="status" className="sign-in-alert" data-kind="info">Sign-ins linked. Use your current password and authenticator with either email address.</p>
      : <form onSubmit={event => { event.preventDefault(); void submit(); }} aria-busy={busy}>
        <p>Keep your current sign-in and the work from both accounts. The other password and authenticator will stop working.</p>
        <label className="sign-in-field">Other email address<input type="email" autoComplete="username" required maxLength={320} disabled={busy} value={email} onChange={event => setEmail(event.target.value)} /></label>
        <label className="sign-in-field">Other password<input type="password" autoComplete="current-password" required maxLength={1024} disabled={busy} value={password} onChange={event => setPassword(event.target.value)} /></label>
        <label className="sign-in-field">Verification code<input autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} disabled={busy} value={code} onChange={event => setCode(event.target.value)} aria-describedby="link-code-help" /></label>
        <p className="sign-in-help" id="link-code-help">Use a fresh code if the other sign-in has an authenticator.</p>
        {error && <p role="alert" className="sign-in-alert">{error}</p>}
        <button type="submit" className="sign-in-primary" disabled={busy}>{busy ? 'Linking…' : 'Link sign-ins'}</button>
      </form>}
    {historyError && <p role="alert">We couldn’t load your past links.</p>}
    {history.length > 0 && <ul aria-label="Past links">{history.map(row => <li key={row.mergeId}>
      {new Date(row.createdAt).toLocaleDateString()} · {row.actor === 'deployment-operator' ? 'Support linked your sign-ins' : 'You linked another sign-in'}
    </li>)}</ul>}
    <button type="button" className="sign-in-secondary" onClick={close}>Close</button>
  </dialog>;
}
