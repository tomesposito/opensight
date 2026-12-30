import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { act, createElement } from 'react';
import { create } from 'react-test-renderer';
import { SignIn } from '../build/test/SignIn.js';
import { authNotice } from '../build/test/auth-errors.js';
import { ApiError, createApiClient, SHORT_SESSION_MS } from '../build/test/api-client.js';
import { SessionGate } from '../build/test/SessionGate.js';
import { AppNavigation } from '../build/test/AppNavigation.js';
import { useAccess } from '../build/test/access.js';

const identity = {id:'user', namespaceId:'namespace', tenantId:'workspace', name:'Invited user', role:'author'};
function Probe() { const access = useAccess(); return createElement('output', {'data-access':access}, createElement(AppNavigation, {navigate(){}, route:{page:'home'}})); }
async function mount(t, element) {
  const oldWindow = globalThis.window, oldAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const events = new EventTarget();
  globalThis.window = {
    setTimeout: (...args) => setTimeout(...args), clearTimeout: id => clearTimeout(id),
    setInterval: (...args) => setInterval(...args), clearInterval: id => clearInterval(id),
    addEventListener: (...args) => events.addEventListener(...args), removeEventListener: (...args) => events.removeEventListener(...args),
    localStorage: {setItem(){assert.fail('credentials must not be persisted');}},
    sessionStorage: {setItem(){assert.fail('credentials must not be persisted');}},
  };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let renderer;
  await act(async () => { renderer = create(element); });
  t.after(async () => { await act(async () => renderer.unmount()); globalThis.window=oldWindow; globalThis.IS_REACT_ACT_ENVIRONMENT=oldAct; });
  return {renderer, focus: () => act(async () => events.dispatchEvent(new Event('focus')))};
}
const field = (ui, id, value) => act(() => ui.renderer.root.findByProps({id}).props.onChange({target:{value}}));
const submit = ui => act(async () => ui.renderer.root.findByType('form').props.onSubmit({preventDefault(){}}));
const button = (ui, text) => ui.renderer.root.findAllByType('button').find(node => node.props.children === text);
async function credentials(ui) {
  const password = randomBytes(24).toString('base64');
  await field(ui, 'signin-email', 'invited@example.test');
  await field(ui, 'signin-password', password);
  assert.equal(ui.renderer.root.findAllByProps({id:'signin-workspace'}).length, 0);
  await submit(ui);
  return password;
}

test('Issue #63: credentials advance locally; only a six-digit TOTP submits, with memory-only remember choice', async t => {
  const calls=[];
  const ui=await mount(t, createElement(SignIn, {onSignIn:async (...args)=>{calls.push(args);}, onRetry(){}, onDemo(){}}));
  await act(() => ui.renderer.root.findAllByType('input').find(n=>n.props.type==='checkbox' && n.props['aria-describedby']).props.onChange({target:{checked:true}}));
  const password=await credentials(ui);
  assert.equal(calls.length,0);
  assert.equal(ui.renderer.root.findAllByProps({id:'signin-password'}).length,0);
  await field(ui,'signin-code','12a'); await submit(ui);
  assert.equal(calls.length,0);
  assert.match(JSON.stringify(ui.renderer.toJSON()), /6-digit code/);
  await field(ui,'signin-code','012345'); await submit(ui);
  assert.deepEqual(calls, [[{email:'invited@example.test',password,code:'012345'},true]]);
  assert.equal(ui.renderer.root.findByProps({id:'signin-code'}).props.value,'');
});

test('Issue #344: lifetime help says reload restores sign-in until the deadline, for both remember-me choices', async t => {
  const ui=await mount(t, createElement(SignIn, {onSignIn:async ()=>{}, onRetry(){}, onDemo(){}}));
  const help=()=>ui.renderer.root.findByProps({id:'signin-lifetime'}).props.children.join('');
  assert.match(help(), /Sign out after 15 minutes\./);
  assert.match(help(), /does not end sign-in: you are signed back in automatically until that session deadline\./);
  assert.doesNotMatch(help(), /ends sign-in\./);
  await act(() => ui.renderer.root.findAllByType('input').find(n=>n.props.type==='checkbox' && n.props['aria-describedby']).props.onChange({target:{checked:true}}));
  assert.match(help(), /up to 600 minutes\./);
  assert.match(help(), /does not end sign-in: you are signed back in automatically until that session deadline\./);
  assert.doesNotMatch(help(), /ends sign-in\./);
});

test('Issue #63: back clears password and TOTP; rejected login clears code and keeps generic credentials error', async t => {
  const ui=await mount(t, createElement(SignIn, {onSignIn:async ()=>{throw new ApiError('private account status',401,'AUTHENTICATION_FAILED');}, onRetry(){}, onDemo(){}}));
  await credentials(ui); await field(ui,'signin-code','123456'); await submit(ui);
  assert.match(JSON.stringify(ui.renderer.toJSON()), /Invalid email or password/);
  assert.doesNotMatch(JSON.stringify(ui.renderer.toJSON()), /private account status/);
  assert.equal(ui.renderer.root.findByProps({id:'signin-code'}).props.value,'');
  await act(()=>button(ui,'Back to sign in').props.onClick());
  assert.equal(ui.renderer.root.findByProps({id:'signin-password'}).props.value,'');
  assert.equal(ui.renderer.root.findByProps({id:'signin-email'}).props.value,'invited@example.test');
});

for (const [code,text] of Object.entries({AUTH_RATE_LIMITED:'Too many sign-in attempts',AUTH_KEY_REVOKED:'no longer valid',BUILTIN_AUTH_UNAVAILABLE:'not available',HOSTED_REQUEST_INVALID:'could not accept',UNTRUSTED_ORIGIN:'not trusted',FORGED_PRINCIPAL:'rejected the request identity',EMAIL_INVALID:'valid email',PASSWORD_INVALID:'at least 15',METADATA_INVALID:'workspace details',PRINCIPAL_REQUIRED:'Sign in to access',UNKNOWN_PRINCIPAL:'cannot access',TENANT_UNAVAILABLE:'workspace is unavailable',AUTHORIZATION_REVISED:'access has changed',AUTH_RESPONSE_INVALID:'invalid sign-in response',AUTH_REQUEST_SUPERSEDED:'cancelled',SESSION_EXPIRED:'session has expired'})) {
  test(`Issue #63: ${code} has actionable, named UI guidance`, async t => {
    const ui=await mount(t,createElement(SignIn,{onSignIn:async()=>{throw new ApiError('sensitive backend text',403,code);},onRetry(){},onDemo(){}}));
    await credentials(ui); await field(ui,'signin-code','123456'); await submit(ui);
    const alert=ui.renderer.root.findByProps({role:'alert'});
    assert.match(JSON.stringify(ui.renderer.toJSON()), new RegExp(text));
    assert.match(JSON.stringify(ui.renderer.toJSON()), new RegExp(code));
    assert.doesNotMatch(JSON.stringify(ui.renderer.toJSON()), /sensitive backend text/);
  });
}

test('Issue #63: unknown codes, non-JSON failures and network outages are honest and sanitize backend messages', () => {
  assert.equal(authNotice(new ApiError('raw',500,'FUTURE_AUTH_ERROR')).code,'FUTURE_AUTH_ERROR');
  assert.equal(authNotice(new ApiError('raw',500,'<script>')).code,undefined);
  assert.match(authNotice(new TypeError('private hostname')).message,/Unable to reach/);
  assert.match(authNotice(new ApiError('raw',502)).message,/Unable to complete/);
});

test('Issue #63: duplicate submits are suppressed while login is pending', async t => {
  let finish, calls=0;
  const ui=await mount(t,createElement(SignIn,{onSignIn:()=>{calls++;return new Promise(resolve=>{finish=resolve;});},onRetry(){},onDemo(){}}));
  await credentials(ui); await field(ui,'signin-code','123456');
  let first;
  await act(()=>{first=ui.renderer.root.findByType('form').props.onSubmit({preventDefault(){}});});
  await submit(ui);
  assert.equal(calls,1);
  assert.equal(button(ui,'Signing in…').props.disabled,true);
  await act(async()=>{finish();await first;});
});

function hostedClient({lifetime=3_600_000, logoutFails=false}={}) {
  let issued=false, revoked=false;
  const calls=[];
  const client=createApiClient('/',async(url,options)=>{
    calls.push({url,options});
    if(url.endsWith('/login')) {issued=true;revoked=false;return Response.json({token:randomBytes(32).toString('base64url'),expiresAt:Date.now()+lifetime,tenantId:'workspace'});}
    if(url.endsWith('/logout')) {if(logoutFails) throw new TypeError('offline');revoked=true;return Response.json({loggedOut:true});}
    return issued&&!revoked&&options.headers.Authorization ? Response.json(identity) : Response.json({errorCode:'AUTHENTICATION_FAILED'},{status:401});
  });
  return {client,calls,revoke(){revoked=true;}};
}
async function signedIn(t, options) {
  const f=hostedClient(options);
  const ui=await mount(t,createElement(SessionGate,{client:f.client,offline:false},createElement(Probe)));
  await credentials(ui);await field(ui,'signin-code','123456');await submit(ui);
  assert.equal(ui.renderer.root.findByType('output').props['data-access'].mode,'hosted');
  return {...f,...ui};
}

test('Issue #63: full gate flow establishes session and sign-out removes the app and bearer', async t => {
  const ui=await signedIn(t);
  await act(async()=>button(ui,'Sign out').props.onClick());
  assert.equal(ui.renderer.root.findAllByType(Probe).length,0);
  assert.equal(ui.renderer.root.findByProps({role:'status'}).props['data-kind'],'info');
  assert.match(JSON.stringify(ui.renderer.toJSON()),/You have signed out/);
  await ui.client.getSession().catch(()=>{});
  assert.equal(ui.calls.at(-1).options.headers.Authorization,undefined);
});

test('Issue #63: failed sign-out removes local access without claiming server revocation', async t => {
  const ui=await signedIn(t,{logoutFails:true});
  await act(async()=>button(ui,'Sign out').props.onClick());
  assert.match(JSON.stringify(ui.renderer.toJSON()),/Sign-out could not be confirmed/);
  assert.doesNotMatch(JSON.stringify(ui.renderer.toJSON()),/You have signed out/);
  assert.equal(ui.renderer.root.findAllByType(Probe).length,0);
});

test('Issue #63: exact 15-minute expiry removes the app and shows expired-session state', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:1_800_000_000_000});
  const ui=await signedIn(t);
  await act(async()=>t.mock.timers.tick(SHORT_SESSION_MS-1));
  assert.equal(ui.renderer.root.findAllByType(Probe).length,1);
  await act(async()=>t.mock.timers.tick(1));
  assert.equal(ui.renderer.root.findAllByType(Probe).length,0);
  assert.match(JSON.stringify(ui.renderer.toJSON()),/Your session has expired/);
  await ui.focus();
  assert.match(JSON.stringify(ui.renderer.toJSON()),/Your session has expired/);
});

test('Issue #63: periodic revocation is observed in 30 seconds and never reported as known expiry', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:1_800_000_000_000});
  const ui=await signedIn(t);ui.revoke();
  await act(async()=>t.mock.timers.tick(30_000));
  assert.equal(ui.renderer.root.findAllByType(Probe).length,0);
  assert.match(JSON.stringify(ui.renderer.toJSON()),/AUTHENTICATION_FAILED/);
  assert.doesNotMatch(JSON.stringify(ui.renderer.toJSON()),/Your session has expired/);
});

test('Issue #63: remember-me keeps access past 15 minutes and expires at the server deadline', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:1_800_000_000_000});
  const f=hostedClient({lifetime:36_000_000});
  const ui=await mount(t,createElement(SessionGate,{client:f.client,offline:false},createElement(Probe)));
  await act(()=>ui.renderer.root.findAllByType('input').find(n=>n.props.type==='checkbox'&&n.props['aria-describedby']).props.onChange({target:{checked:true}}));
  await credentials(ui);await field(ui,'signin-code','123456');await submit(ui);
  await act(async()=>t.mock.timers.tick(SHORT_SESSION_MS));
  assert.equal(ui.renderer.root.findAllByType(Probe).length,1);
  await act(async()=>t.mock.timers.tick(36_000_000-SHORT_SESSION_MS));
  assert.equal(ui.renderer.root.findAllByType(Probe).length,0);
  assert.match(JSON.stringify(ui.renderer.toJSON()),/Your session has expired/);
});

test('Issue #63: a delayed revocation check cannot remount the app after sign-out', async t => {
  let delay=false, finish;
  const f=hostedClient();
  const original=f.client.getSession;
  f.client.getSession=signal=>delay?new Promise(resolve=>{finish=resolve;}):original(signal);
  const ui=await mount(t,createElement(SessionGate,{client:f.client,offline:false},createElement(Probe)));
  await credentials(ui);await field(ui,'signin-code','123456');await submit(ui);
  delay=true;await ui.focus();
  await act(async()=>button(ui,'Sign out').props.onClick());
  await act(async()=>finish(identity));
  assert.equal(ui.renderer.root.findAllByType(Probe).length,0);
  assert.match(JSON.stringify(ui.renderer.toJSON()),/You have signed out/);
});

test('Issue #63: login timeout aborts transport and never mounts a workspace', async t => {
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  let signal;
  const client=createApiClient('/',async(url,options)=>{
    if(url.endsWith('/login')){signal=options.signal;return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true}));}
    return Response.json({errorCode:'AUTHENTICATION_FAILED'},{status:401});
  });
  const ui=await mount(t,createElement(SessionGate,{client,offline:false},createElement(Probe)));
  await credentials(ui);await field(ui,'signin-code','123456');
  let pending;await act(()=>{pending=ui.renderer.root.findByType('form').props.onSubmit({preventDefault(){}});});
  await act(async()=>{t.mock.timers.tick(10_000);await pending;});
  assert.equal(signal.aborted,true);
  assert.equal(ui.renderer.root.findAllByType(Probe).length,0);
  assert.match(JSON.stringify(ui.renderer.toJSON()),/Unable to reach your workspace/);
});

function pickerClient(failure=false) {
  const selectionToken=randomBytes(32).toString('base64url'),calls=[];
  const client=createApiClient('/',async(url,options)=>{
    calls.push({url,options});
    if(url.endsWith('/login')) return Response.json({selectionRequired:true,email:'invited@example.test',selectionToken,selectionExpiresAt:Date.now()+300000,
      workspaces:[{tenantId:'workspace',name:'Sales team',slug:'sales-team'},{tenantId:'legacy',name:'legacy',slug:null}]});
    if(url.endsWith('/select')) return failure?Response.json({errorCode:'AUTHENTICATION_FAILED'},{status:401}):Response.json({token:randomBytes(32).toString('base64url'),tenantId:'workspace',expiresAt:Date.now()+900000});
    return options.headers.Authorization?Response.json({...identity,workspaceName:'Sales team',workspaceSlug:'sales-team'}):Response.json({errorCode:'AUTHENTICATION_FAILED'},{status:401});
  });
  return {client,calls,selectionToken};
}

test('Issue #146: no workspace input; challenge renders email, names and slugs; choosing completes sign-in and labels the header', async t => {
  const f=pickerClient(),ui=await mount(t,createElement(SessionGate,{client:f.client,offline:false},createElement(Probe)));
  assert.doesNotMatch(JSON.stringify(ui.renderer.toJSON()),/Workspace ID|signin-workspace-help/);
  await credentials(ui);await field(ui,'signin-code','123456');await submit(ui);
  const text=JSON.stringify(ui.renderer.toJSON());assert.match(text,/Choose your workspace/);assert.match(text,/Signed in as/);assert.match(text,/invited@example.test/);assert.match(text,/Sales team/);assert.match(text,/sales-team/);assert.match(text,/legacy/);
  assert.equal(ui.renderer.root.findAllByType(Probe).length,0);
  const list=ui.renderer.root.findByProps({'aria-label':'Workspaces'});assert.equal(list.type,'ul');assert.equal(list.findAllByType('li').length,2);
  await act(async()=>list.findAllByType('button')[0].props.onClick());
  assert.equal(ui.renderer.root.findByType('output').props['data-access'].mode,'hosted');
  assert.equal(ui.renderer.root.findByProps({className:'account-workspace'}).props.children,'Sales team');
  const call=f.calls.find(c=>c.url.endsWith('/select'));assert.deepEqual(JSON.parse(call.options.body),{selectionToken:f.selectionToken,tenantId:'workspace',remember:false});
});

for(const back of [false,true]) test(`Issue #146: picker ${back?'back button':'expired/failed selection'} returns to cleared credentials`,async t=>{
  const f=pickerClient(true),ui=await mount(t,createElement(SessionGate,{client:f.client,offline:false},createElement(Probe)));
  await credentials(ui);await field(ui,'signin-code','123456');await submit(ui);
  await act(async()=>back?button(ui,'Back to sign in').props.onClick():ui.renderer.root.findByProps({'aria-label':'Workspaces'}).findAllByType('button')[0].props.onClick());
  assert.equal(ui.renderer.root.findByProps({id:'signin-password'}).props.value,'');
  assert.equal(ui.renderer.root.findAllByProps({'aria-label':'Workspaces'}).length,0);
  if(!back) assert.match(JSON.stringify(ui.renderer.toJSON()),/AUTHENTICATION_FAILED/);
});

test('Issue #146: single-membership sign-in never renders a picker and old-server header falls back to tenant ID',async t=>{
  const ui=await signedIn(t);
  assert.equal(ui.renderer.root.findAllByProps({'aria-label':'Workspaces'}).length,0);
  assert.equal(ui.renderer.root.findByProps({className:'account-workspace'}).props.children,'workspace');
  assert.equal(ui.calls.some(c=>c.url.endsWith('/select')),false);
});

test('#514 only duplicate guidance offers a direct sign-in, without listing other workspaces or echoing backend details', async t => {
  const calls = [];
  const client = createApiClient('/', async (url, options) => {
    if (url.endsWith('/login')) {
      calls.push(JSON.parse(options.body));
      if (calls.length === 1) return Response.json({ errorCode: 'AUTHENTICATION_FAILED', Message: 'Duplicate sign-ins exist. Private text.' }, { status: 401 });
      return Response.json({ token: randomBytes(32).toString('base64url'), tenantId: 'workspace', expiresAt: Date.now() + SHORT_SESSION_MS });
    }
    return options.headers.Authorization ? Response.json(identity) : Response.json({ errorCode: 'AUTHENTICATION_FAILED' }, { status: 401 });
  });
  const ui = await mount(t, createElement(SessionGate, { client, offline: false }, createElement(Probe)));
  await credentials(ui); await field(ui, 'signin-code', '123456'); await submit(ui);
  const text = JSON.stringify(ui.renderer.toJSON());
  assert.match(text, /duplicate sign-ins.*Link another sign-in/);
  assert.doesNotMatch(text, /Private text|Choose your workspace/);
  await field(ui, 'signin-workspace', 'workspace'); await field(ui, 'signin-code', '111111'); await submit(ui);
  assert.deepEqual(calls.map(c => c.tenantId), [undefined, 'workspace']);
  assert.equal(ui.renderer.root.findByType('output').props['data-access'].session.tenantId, 'workspace');
});

for (const success of [true, false]) test(`#514 a forced reset gates the app behind a different password and new authenticator (success=${success})`, async t => {
  const secret = 'A'.repeat(32), resetToken = randomBytes(32).toString('base64url'), changes = [];
  const uri = 'otpauth://totp/OpenSight%3Ainvited%40example.test?secret=' + secret + '&issuer=OpenSight&algorithm=SHA1&digits=6&period=30';
  let complete = false;
  const client = createApiClient('/', async (url, options) => {
    assert.ok(!url.includes(resetToken));
    if (url.endsWith('/login/reset')) {
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      assert.equal(new Headers(options.headers).has('authorization'), false);
      changes.push(JSON.parse(options.body)); complete = success;
      return success ? Response.json({ reset: true }) : Response.json({ errorCode: 'AUTHENTICATION_FAILED', Message: 'private detail' }, { status: 401 });
    }
    if (url.endsWith('/login')) {
      if (!complete) return Response.json({ resetRequired: true, resetToken, secret, uri });
      assert.equal(JSON.parse(options.body).password, changes[0].password);
      return Response.json({ token: 'fresh', tenantId: 'workspace', expiresAt: Date.now() + SHORT_SESSION_MS });
    }
    return options.headers.Authorization ? Response.json(identity) : Response.json({ errorCode: 'AUTHENTICATION_FAILED' }, { status: 401 });
  });
  const ui = await mount(t, createElement(SessionGate, { client, offline: false }, createElement(Probe)));
  const screen = () => JSON.stringify(ui.renderer.toJSON());
  const old = await credentials(ui); await field(ui, 'signin-code', '123456'); await submit(ui);
  assert.match(screen(), /Reset your sign-in/);
  assert.ok(!screen().includes(resetToken) && !screen().includes(old));
  const password = randomBytes(24).toString('base64');
  await field(ui, 'enrollment-password', password); await field(ui, 'enrollment-confirmation', password); await submit(ui);
  assert.equal(ui.renderer.root.findByProps({ id: 'enrollment-secret' }).props.value, secret);
  assert.match(screen(), /Authenticator setup QR code/);
  assert.equal(changes.length, 0);
  await field(ui, 'enrollment-code', '987654'); await submit(ui);
  assert.deepEqual(changes, [{ resetToken, password, code: '987654' }]);
  assert.equal(ui.renderer.root.findAllByType(Probe).length, 0);
  assert.ok(!screen().includes(secret) && !screen().includes(resetToken));
  if (success) {
    assert.match(screen(), /fresh code from your new authenticator/);
    await submit(ui); await field(ui, 'signin-code', '555555'); await submit(ui);
    assert.equal(ui.renderer.root.findAllByType(Probe).length, 1);
  } else {
    assert.match(screen(), /Reset could not be verified/);
    assert.doesNotMatch(screen(), /private detail|invitation may be used/);
    await act(() => button(ui, 'Back to sign in').props.onClick());
    assert.equal(ui.renderer.root.findByProps({ id: 'signin-password' }).props.value, '');
  }
});
