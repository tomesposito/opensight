import { AccessProvider, type Session, type Access } from './access.js';
import { McpConsent } from './McpConsent.js';
import { mcpAuthorization } from './mcp-oauth.js';
import { SignupVerification } from './SignupVerification.js';
import { OperatorSignups } from './OperatorSignups.js';
import { OperatorTenants } from './OperatorTenants.js';
import { OperatorTenant } from './OperatorTenant.js';
import { OperatorIdeas } from './OperatorIdeas.js';
import { useEffect, useState } from 'react';
import { createApiClient } from './api-client.js';
import { SessionGate } from './SessionGate.js';
import { OperatorUsers } from './OperatorUsers.js';
import { Application } from './Application.js';
import { TourOrdersSample } from './TourOrdersSample.js';
import type { Fixture } from './model.js';
import generated from './fixtures.generated.json' with { type: 'json' };

// Generated exclusively from the pinned repository fixtures; never external JSON.
const fixtures = generated as Fixture[];
const api = createApiClient(import.meta.env?.VITE_OPENSIGHT_API_URL, globalThis.fetch, { onDemand: import.meta.env?.VITE_OPENSIGHT_SERVERLESS === 'true' });
// Hosted built-in invitations use base64url; legacy namespace invitations use hex.
export const invitationToken = (hash: string): string | undefined => /^#invite=([A-Za-z0-9_-]{43}|[a-f0-9]{64})$/.exec(hash)?.[1];

export interface EmbeddedAppProps { api: ReturnType<typeof createApiClient>; session: Session; embed: NonNullable<Access['embed']> }
export default function App({ embedded }: { embedded?: EmbeddedAppProps } = {}) {
  if (embedded) return <AccessProvider access={{ mode: 'hosted', session: embedded.session, aiClient: embedded.api, embed: embedded.embed }}><Application api={embedded.api} fixtures={[]} /></AccessProvider>;
  return <StandaloneApp />;
}
function StandaloneApp() {
  const offline = import.meta.env?.VITE_OPENSIGHT_OFFLINE_DEMO === 'true';
  const [mcp] = useState(() => mcpAuthorization(window.location.search));
  useEffect(() => { if (mcp) window.history.replaceState(null, '', window.location.pathname + window.location.hash); }, [mcp]);
  const [invite, setInvite] = useState(() => invitationToken(window.location.hash));
  const [operator, setOperator] = useState(() => window.location.hash);
  useEffect(() => {
    const changed = () => { setInvite(invitationToken(window.location.hash)); setOperator(window.location.hash); };
    window.addEventListener('hashchange', changed);
    return () => window.removeEventListener('hashchange', changed);
  }, []);
  // Keep the tour outside the author workspace and its device-local draft store.
  if (offline && operator === '#/sample/tour-orders') return <SessionGate offline client={api}><TourOrdersSample /></SessionGate>;
  const signupToken = /^#signup=([A-Za-z0-9_-]{43})$/.exec(operator)?.[1];
  if (!offline && signupToken) return <SignupVerification token={signupToken} baseUrl={import.meta.env?.VITE_OPENSIGHT_API_URL} />;
  const operatorTenant = /^#operator-tenant\/([A-Za-z0-9_-]+)$/.exec(operator);
  if (!offline && operator === '#operator-signups') return <OperatorSignups baseUrl={import.meta.env?.VITE_OPENSIGHT_API_URL} />;
  if (!offline && operator === '#operator-tenants') return <OperatorTenants baseUrl={import.meta.env?.VITE_OPENSIGHT_API_URL} />;
  if (!offline && operatorTenant) return <OperatorTenant key={operatorTenant[1]} tenantId={operatorTenant[1]!} baseUrl={import.meta.env?.VITE_OPENSIGHT_API_URL} />;
  if (!offline && operator === '#operator-ideas') return <OperatorIdeas baseUrl={import.meta.env?.VITE_OPENSIGHT_API_URL} />;
  if (!offline && operator === '#operator-users') return <OperatorUsers baseUrl={import.meta.env?.VITE_OPENSIGHT_API_URL} />;
  const invitation = invite ? { token: invite, onAccepted: () => { window.history.replaceState(null, '', window.location.pathname + window.location.search); setInvite(undefined); } } : undefined;
  return <SessionGate offline={offline} client={api} invitation={invitation}>{mcp ? <McpConsent client={api} authorization={mcp} /> : <Application api={api} fixtures={fixtures} />}</SessionGate>;
}
