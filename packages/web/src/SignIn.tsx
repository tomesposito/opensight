import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { StartupError } from './workspace-startup.js';
import { BrandMark } from './BrandMark.js';
import { isWorkspaceSelection, type LoginInput, type LoginResult, type WorkspaceSelection } from './api-client.js';
import { authNotice, type AuthNotice } from './auth-errors.js';

export function SignIn({ onSignIn, onSelectWorkspace, progress, notice, onRetry, onDemo, initialCredentials, onCredentialsConsumed }: {
  onSignIn(input: LoginInput, remember: boolean): Promise<LoginResult | void>;
  onSelectWorkspace(selectionToken: string, tenantId: string, remember: boolean): Promise<void>;
  progress?: ReactNode; notice?: AuthNotice; onRetry?(): void; onDemo(): void;
  initialCredentials?: Pick<LoginInput, 'email' | 'password'>; onCredentialsConsumed?(): void;
}) {
  const [step, setStep] = useState<'credentials' | 'totp' | 'picker'>('credentials');
  const [email, setEmail] = useState(initialCredentials?.email ?? ''), [password, setPassword] = useState(initialCredentials?.password ?? '');
  const [freshCodeRequired] = useState(!!initialCredentials);
  const [code, setCode] = useState(''), [remember, setRemember] = useState(false), [showPassword, setShowPassword] = useState(false);
  const [workspace, setWorkspace] = useState<string>();
  const [challenge, setChallenge] = useState<WorkspaceSelection>();
  const [error, setError] = useState<AuthNotice>(), [busy, setBusy] = useState(false);
  const active = useRef(true), submitting = useRef(false);
  const emailField = useRef<HTMLInputElement>(null), codeField = useRef<HTMLInputElement>(null), pickerList = useRef<HTMLUListElement>(null), alert = useRef<HTMLDivElement>(null);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => { onCredentialsConsumed?.(); }, [onCredentialsConsumed]);
  useEffect(() => { if (step !== 'picker') (step === 'totp' ? codeField : emailField).current?.focus(); }, [step]);
  useEffect(() => { if (step === 'picker') pickerList.current?.querySelector('button')?.focus(); }, [step]);
  useEffect(() => { if (error || notice) alert.current?.focus(); }, [error, notice]);
  const back = () => { setWorkspace(undefined); setCode(''); setPassword(''); setChallenge(undefined); setError(undefined); setStep('credentials'); };
  const backWithError = (failure: unknown) => { setCode(''); setPassword(''); setChallenge(undefined); setStep('credentials'); setError(authNotice(failure)); };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current) return;
    setError(undefined);
    if (step === 'credentials') { setShowPassword(false); setStep('totp'); return; }
    if (!/^\d{6}$/.test(code)) { setError({ message: 'Enter the 6-digit code from your authenticator app.' }); return; }
    submitting.current = true; setBusy(true);
    try {
      const result = await onSignIn({ email: email.trim(), password, code, ...(workspace ? { tenantId: workspace.trim() } : {}) }, remember);
      if (!active.current) return;
      if (result && isWorkspaceSelection(result)) { setPassword(''); setCode(''); setChallenge(result); setStep('picker'); }
      else { setPassword(''); setCode(''); }
    } catch (failure: unknown) {
      if (active.current) {
        if (!(failure instanceof StartupError)) setCode('');
        const notice = authNotice(failure);
        if (notice.code === 'DUPLICATE_SIGN_INS') setWorkspace('');
        setError(notice);
      }
    } finally { submitting.current = false; if (active.current) setBusy(false); }
  };
  const choose = async (tenantId: string) => {
    if (!challenge || submitting.current) return;
    submitting.current = true; setBusy(true); setError(undefined);
    try {
      await onSelectWorkspace(challenge.selectionToken, tenantId, remember);
      if (active.current) { setPassword(''); setCode(''); setChallenge(undefined); }
    } catch (failure: unknown) {
      // A failed or expired selection is not retried in place: the challenge
      // is single-use, so the user starts over with the error shown.
      if (active.current) {
        if (failure instanceof StartupError) setError(authNotice(failure));
        else backWithError(failure);
      }
    } finally { submitting.current = false; if (active.current) setBusy(false); }
  };
  if (progress) return progress;
  const message = error ?? (step === 'credentials' ? notice : undefined);
  const title = step === 'credentials' ? 'Sign in' : step === 'totp' ? 'Verify your identity' : 'Choose your workspace';
  return <div className="sign-in-page">
    <main className="sign-in-main">
      <section className="sign-in-card" aria-labelledby="sign-in-title">
        <div className="sign-in-brand"><span className="brand-mark" aria-hidden="true"><BrandMark size={34} /></span><span className="brand-wordmark">opensight</span></div>
        <p className="sign-in-kicker">YOUR HOSTED WORKSPACE</p>
        <h1 id="sign-in-title">{title}</h1>
        {message && <div ref={alert} className="sign-in-alert" data-kind={message.kind} role={message.kind === 'info' ? 'status' : 'alert'} tabIndex={-1}><p>{message.message}</p>{message.code && <span className="sign-in-error-code">{message.code}</span>}</div>}
        {step === 'picker' && challenge ? <>
          <p className="sign-in-identity">Signed in as {challenge.email}</p>
          <p className="sign-in-description">Only workspaces you belong to are listed here.</p>
          <ul ref={pickerList} className="sign-in-workspaces" aria-label="Workspaces">
            {challenge.workspaces.map(workspace => <li key={workspace.tenantId}>
              <button className="sign-in-workspace" type="button" disabled={busy} onClick={() => void choose(workspace.tenantId)}>
                <span className="sign-in-workspace-name">{workspace.name}</span>
                {workspace.slug && <span className="sign-in-workspace-slug">{workspace.slug}</span>}
              </button>
            </li>)}
          </ul>
          <button className="sign-in-secondary" type="button" disabled={busy} onClick={back}>Back to sign in</button>
        </> : <form onSubmit={submit} aria-busy={busy}>
          {step === 'credentials' ? <>
            <label className="sign-in-field" htmlFor="signin-email">Email address<input ref={emailField} id="signin-email" type="email" autoComplete="username" required maxLength={320} value={email} onChange={event => setEmail(event.target.value)} /></label>
            <label className="sign-in-field" htmlFor="signin-password">Password<input id="signin-password" type={showPassword ? 'text' : 'password'} autoComplete="current-password" required maxLength={1024} value={password} onChange={event => setPassword(event.target.value)} /></label>
            <label className="sign-in-check"><input type="checkbox" checked={showPassword} onChange={event => setShowPassword(event.target.checked)} />Show password</label>
            <label className="sign-in-check"><input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} aria-describedby="signin-lifetime" />Remember me for this session</label>
            <p id="signin-lifetime" className="sign-in-help">{remember ? 'Stay signed in for your workspace’s configured session, up to 600 minutes.' : 'Sign out after 15 minutes.'} Reloading or closing this page does not end sign-in: you are signed back in automatically until that session deadline. Signing out ends it right away.</p>
          </> : <>
            <p className="sign-in-identity">{email}</p>
            <p className="sign-in-description">Enter the 6-digit code from your authenticator app. Your sign-in details will be checked together.</p>
            {workspace !== undefined && <>
              <label className="sign-in-field" htmlFor="signin-workspace">Workspace ID<input id="signin-workspace" required maxLength={512} pattern="[A-Za-z0-9_\-]+" value={workspace} onChange={event => setWorkspace(event.target.value)} disabled={busy} /></label>
              <p className="sign-in-help">Ask your workspace administrator for the ID if you need it.</p>
            </>}
            {freshCodeRequired && <p className="sign-in-help">Wait for a fresh code after the one used to confirm setup. Each code can be used only once.</p>}
            <label className="sign-in-field" htmlFor="signin-code">Authenticator code<input ref={codeField} id="signin-code" className="sign-in-code" type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required value={code} disabled={busy} onChange={event => setCode(event.target.value)} /></label>
          </>}
          <button className="sign-in-primary" type="submit" disabled={busy}>{busy ? 'Signing in…' : step === 'credentials' ? 'Continue' : error?.code?.startsWith('WORKSPACE_') ? 'Retry sign-in' : 'Sign in'}</button>
          {step === 'totp' && <button className="sign-in-secondary" type="button" disabled={busy} onClick={back}>Back to sign in</button>}
        </form>}
        <p className="sign-in-assistance">Need an invitation, a password reset or help with a locked account? Contact your administrator.</p>
      </section>
      <nav className="sign-in-links" aria-label="Sign-in help">{onRetry && <button type="button" disabled={busy} onClick={onRetry}>Retry connection</button>}<button type="button" disabled={busy} onClick={onDemo}>Explore sample data</button></nav>
    </main>
    <footer className="sign-in-footer">OpenSight · Open-source business intelligence</footer>
  </div>;
}
