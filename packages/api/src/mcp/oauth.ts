import { randomBytes, createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mcpScopes } from '@opensight/mcp-server/http';
import { digest, equal } from '../auth-crypto.js';
import { HostedAuth, type MemberDelegation } from '../hosted-auth.js';
import { MetadataError, type Database, type SqlConnection, type SqlRow } from '../metadata-db.js';
import { send, method } from '../automation-routes.js';
import { readBody } from '../query.js';
import { workspaceLabel } from '../workspace-naming.js';

/** Public metadata depends only on the configured origin and supported scopes. */
export function discoveryMetadata(path: string, origin: string) {
  const resource = `${origin}/api/mcp`;
  return path.includes('oauth-protected-resource') ? { resource, authorization_servers: [origin], scopes_supported: mcpScopes, bearer_methods_supported: ['header'] }
    : { issuer: origin, authorization_endpoint: `${origin}/?mcp_oauth=1`, token_endpoint: `${resource}/oauth/token`, registration_endpoint: `${resource}/register`, revocation_endpoint: `${resource}/oauth/revoke`,
      response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'], scopes_supported: mcpScopes };
}

const random = (prefix = '') => prefix + randomBytes(32).toString('base64url');
const hour = 3600000, lifetime = 30 * 24 * hour;
class OAuthError extends Error {
  constructor(readonly code = 'invalid_request', readonly status = 400, readonly accounted = false) { super(code); }
}
const throttled = () => new OAuthError('temporarily_unavailable', 429, true);
function invalid(): never { throw new OAuthError(); }
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k))) invalid();
  return value as Record<string, unknown>;
}
function str(value: unknown, max = 2048): string {
  if (typeof value !== 'string' || !value.length || value.length > max || /[\x00-\x1f\x7f]/.test(value)) invalid();
  return value;
}
function scopes(value: unknown): string[] {
  const values = str(value, 128).split(' ');
  if (new Set(values).size !== values.length || values.some(v => !mcpScopes.some(s => s === v))) throw new OAuthError('invalid_scope');
  return values;
}
function redirect(value: unknown): string {
  const uri = str(value);
  try {
    const url = new URL(uri);
    if (url.username || url.password || url.hash || uri.includes('#') || !(url.protocol === 'https:' || url.protocol === 'http:' && url.port && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) invalid();
    return uri;
  } catch { return invalid(); }
}
async function form(request: IncomingMessage): Promise<Record<string, string>> {
  if (request.headers.authorization || request.headers.cookie || request.headers['content-type']?.split(';')[0]?.trim() !== 'application/x-www-form-urlencoded') invalid();
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = chunk as Buffer; size += bytes.length; if (size > 16384) throw new OAuthError('invalid_request', 413); chunks.push(bytes);
  }
  const params = new URLSearchParams(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks)));
  if ([...params.keys()].some(k => params.getAll(k).length !== 1)) invalid();
  return Object.fromEntries(params);
}
import { mcpDiscoveryPaths, mcpOAuthPaths } from './paths.js';

export class McpOAuth {
  readonly resource: string;
  constructor(private readonly db: Database, private readonly auth: HostedAuth, private readonly origin: string, private readonly clock = Date.now) { this.resource = `${origin}/api/mcp`; }
  /** Separate durable OAuth budgets. Public client IDs alone never prove a principal. */
  private async reserve(c: SqlConnection, endpoint: string, peer: string, principal?: string): Promise<boolean> {
    const now = this.clock();
    await c.query('DELETE FROM h2_attempts WHERE window_start <= ?', [now - 900000]);
    const buckets: [string, number][] = principal
      ? [[`bound:${principal}`, ['token', 'revoke'].includes(endpoint) ? 10 : 50]]
      : [['unknown:global', 200], [`unknown:peer:${peer}`, 50]];
    for (const [name, maximum] of buckets) {
      const row = (await c.query(`INSERT INTO h2_attempts VALUES (?,?,1)
        ON CONFLICT (bucket) DO UPDATE SET attempts = h2_attempts.attempts + 1 RETURNING attempts`, [digest(`mcp:${endpoint}:${name}`), now]))[0]!;
      // Once a bucket is exhausted, later buckets are neither created nor
      // grown: an exhausted global budget must not mint fresh peer buckets (#374).
      if (Number(row.attempts) > maximum) return false;
    }
    return true;
  }
  private async limit(endpoint: string, peer: string, principal?: string): Promise<void> {
    if (!await this.db.transaction(c => this.reserve(c, endpoint, peer, principal))) throw throttled();
  }
  private async client(c: SqlConnection, id: unknown): Promise<SqlRow> {
    const row = (await c.query('SELECT * FROM h2_mcp_clients WHERE client_id = ?', [str(id, 128)]))[0];
    if (!row) throw new OAuthError('invalid_client'); return row;
  }
  private resourceCheck(value: unknown): void { if (value !== undefined && value !== this.resource) throw new OAuthError('invalid_target'); }
  /** Bounded reclamation of expired OAuth state (#378). Expired families go
   * first: once a grant is past its lifetime its tokens are no longer replay
   * evidence, because the family can never mint again. Within a live family,
   * only tokens with no replay role are dropped — expired access tokens and
   * expired unconsumed codes; consumed codes and refresh tokens are retained
   * for the family's whole life (#373). A registration is abandoned when no
   * grant remains and it is at least one grant lifetime old; a client with a
   * live grant is never disturbed, and neither is a client with a live
   * consent interaction — deleting it mid-consent would fail the approval
   * after the consent screen has opened (#431). Every delete runs in
   * bounded batches over the expiry/client indexes (schema.ts), so no
   * single statement scans or removes an unbounded set. */
  private async reclaimBatch(c: SqlConnection, table: string, pk: string, condition: string, values: readonly (string | number)[]): Promise<void> {
    const batch = 500;
    for (;;) {
      // The condition is checked twice: once in the bounded selection and
      // again on the target row itself, so a row whose state changed after
      // selection (a code consumed by a concurrent exchange, a client that
      // gained a live interaction) is re-evaluated, not deleted on the
      // stale read (#431).
      const rows = await c.query(`DELETE FROM ${table} WHERE ${pk} IN (SELECT ${pk} FROM ${table} WHERE ${condition} LIMIT ${batch}) AND ${condition} RETURNING ${pk}`, [...values, ...values]);
      if (rows.length < batch) return;
    }
  }
  private async reclaim(c: SqlConnection): Promise<void> {
    const now = this.clock();
    // Expired interactions first: a lapsed interaction can never complete,
    // and its row would otherwise keep its client alive through the
    // client_id foreign key long after the consent window closed (#431).
    await this.reclaimBatch(c, 'h2_mcp_interactions', 'interaction_id', 'expires_at <= ?', [now]);
    await this.reclaimBatch(c, 'h2_mcp_tokens', 'token_hash', 'grant_id IN (SELECT grant_id FROM h2_mcp_grants WHERE expires_at <= ?)', [now]);
    await this.reclaimBatch(c, 'h2_mcp_grants', 'grant_id', 'expires_at <= ?', [now]);
    await this.reclaimBatch(c, 'h2_mcp_tokens', 'token_hash', "expires_at <= ? AND (kind = 'access' OR (kind = 'code' AND consumed = 0))", [now]);
    await this.reclaimBatch(c, 'h2_mcp_clients', 'client_id',
      'created_at <= ? AND NOT EXISTS (SELECT 1 FROM h2_mcp_grants g WHERE g.client_id = h2_mcp_clients.client_id)'
      + ' AND NOT EXISTS (SELECT 1 FROM h2_mcp_interactions i WHERE i.client_id = h2_mcp_clients.client_id AND i.expires_at > ?)',
      [now - lifetime, now]);
  }
  private async register(input: unknown): Promise<unknown> {
    const p = object(input, ['client_name', 'redirect_uris', 'token_endpoint_auth_method', 'grant_types', 'response_types', 'scope', 'client_uri', 'logo_uri']);
    const name = str(p.client_name ?? 'MCP client', 120);
    if (p.token_endpoint_auth_method !== undefined && p.token_endpoint_auth_method !== 'none') invalid();
    if (p.grant_types !== undefined && (!Array.isArray(p.grant_types) || p.grant_types.length !== 2 || !p.grant_types.includes('authorization_code') || !p.grant_types.includes('refresh_token'))) invalid();
    if (p.response_types !== undefined && (!Array.isArray(p.response_types) || p.response_types.length !== 1 || p.response_types[0] !== 'code')) invalid();
    if (!Array.isArray(p.redirect_uris) || !p.redirect_uris.length || p.redirect_uris.length > 10) invalid();
    const redirects = [...new Set(p.redirect_uris.map(redirect))], allowed = scopes(p.scope ?? mcpScopes.join(' ')), id = random('mcp_client_');
    // Reclamation commits in its own transaction first: if the cap still
    // refuses this registration, the cleanup must not roll back with it.
    await this.db.transaction(c => this.reclaim(c));
    await this.db.transaction(async c => {
      await c.query('UPDATE h2_control SET id = id WHERE id = 1');
      if (Number((await c.query('SELECT COUNT(*) AS count FROM h2_mcp_clients'))[0]?.count) >= 10000) throw new OAuthError('temporarily_unavailable', 429);
      await c.query('INSERT INTO h2_mcp_clients VALUES (?,?,?,?,?)', [id, name, JSON.stringify(redirects), allowed.join(' '), this.clock()]);
    });
    return { client_id: id, client_name: name, redirect_uris: redirects, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: allowed.join(' '), client_id_issued_at: Math.floor(this.clock() / 1000) };
  }
  private async interaction(input: unknown, token: string): Promise<unknown> {
    const p = object(input, ['client_id', 'redirect_uri', 'response_type', 'state', 'scope', 'resource', 'code_challenge', 'code_challenge_method']);
    this.resourceCheck(p.resource);
    if (p.response_type !== 'code' || p.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(str(p.code_challenge))) invalid();
    if (p.state !== undefined) str(p.state);
    const requested = scopes(p.scope ?? mcpScopes[0]);
    return this.db.transaction(async c => {
      const binding = await this.auth.delegate(c, token), client = await this.client(c, p.client_id);
      if (!(JSON.parse(String(client.redirects)) as string[]).includes(str(p.redirect_uri))) invalid();
      if (requested.some(s => !String(client.scopes).split(' ').includes(s))) throw new OAuthError('invalid_scope');
      const params = { ...p, scope: requested.join(' ') }, id = random();
      await c.query('DELETE FROM h2_mcp_interactions WHERE expires_at <= ?', [this.clock()]);
      await c.query('INSERT INTO h2_mcp_interactions (interaction_id, session_hash, params, expires_at, client_id) VALUES (?,?,?,?,?)', [digest(id), digest(token), JSON.stringify(params), this.clock() + 600000, String(client.client_id)]);
      const tenant = (await c.query('SELECT display_name FROM h1_tenants WHERE tenant_id = ?', [binding.tenantId]))[0];
      return { id, clientName: client.name, redirectUri: p.redirect_uri, scopes: requested, workspaceName: workspaceLabel(tenant?.display_name, binding.tenantId) };
    });
  }
  private async authorize(input: unknown, token: string): Promise<unknown> {
    const p = object(input, ['id', 'action', 'scope']), id = str(p.id, 128);
    if (!['approve', 'deny'].includes(String(p.action))) invalid();
    return this.db.transaction(async c => {
      const binding = await this.auth.delegate(c, token);
      const interaction = (await c.query('DELETE FROM h2_mcp_interactions WHERE interaction_id = ? AND session_hash = ? AND expires_at > ? RETURNING *', [digest(id), digest(token), this.clock()]))[0];
      if (!interaction) invalid();
      const params = JSON.parse(String(interaction.params)) as Record<string, string>;
      const client = await this.client(c, params.client_id);
      const url = new URL(params.redirect_uri!);
      if (params.state !== undefined) url.searchParams.set('state', params.state);
      if (p.action === 'deny') { url.searchParams.set('error', 'access_denied'); return { redirect: url.href }; }
      const chosen = scopes(p.scope);
      if (chosen.some(s => !params.scope!.split(' ').includes(s) || !String(client.scopes).split(' ').includes(s))) throw new OAuthError('invalid_scope');
      const grant = random('mcp_grant_'), code = random('mcp_c_');
      await c.query('INSERT INTO h2_mcp_grants VALUES (?,?,?,?,?,?,?,?,0)', [grant, binding.tenantId, binding.subject, String(client.client_id), JSON.stringify(binding), chosen.join(' '), this.clock(), this.clock() + lifetime]);
      await c.query("INSERT INTO h2_mcp_tokens VALUES (?,?,?,'code',?,?,0)", [digest(code), binding.tenantId, grant, JSON.stringify({ redirect: params.redirect_uri, challenge: params.code_challenge }), this.clock() + 60000]);
      url.searchParams.set('code', code); return { redirect: url.href };
    });
  }
  private async active(c: SqlConnection, id: string): Promise<SqlRow> {
    const grant = (await c.query('SELECT * FROM h2_mcp_grants WHERE grant_id = ?', [id]))[0];
    if (!grant || Number(grant.revoked) || Number(grant.expires_at) <= this.clock()) throw new OAuthError('invalid_grant');
    try { await this.auth.checkDelegation(c, JSON.parse(String(grant.binding)) as MemberDelegation); }
    catch { throw new OAuthError('invalid_grant'); }
    const current = (await c.query('UPDATE h2_mcp_grants SET revoked = revoked WHERE grant_id = ? AND revoked = 0 RETURNING *', [id]))[0];
    if (!current) throw new OAuthError('invalid_grant');
    return current;
  }
  private async exchange(p: Record<string, string>, peer: string): Promise<unknown> {
    object(p, ['grant_type', 'client_id', 'code', 'redirect_uri', 'code_verifier', 'refresh_token', 'scope', 'resource']); this.resourceCheck(p.resource);
    const kind = p.grant_type === 'authorization_code' ? 'code' : p.grant_type === 'refresh_token' ? 'refresh' : undefined;
    if (!kind) throw new OAuthError('unsupported_grant_type');
    const credential = str(kind === 'code' ? p.code : p.refresh_token, 128);
    // Establish binding with bounded lookups and charge the appropriate
    // budget BEFORE any shared authentication lock is taken (#374). This
    // phase only reads: unbound traffic that is over its limit is refused
    // here and never acquires a signing-key, tenant, or grant lock. Its
    // reads are hints — the locked phase below re-reads and decides
    // authoritatively, including enforcing a bound denial.
    const pre = await this.db.transaction(async c => {
      let client: SqlRow | undefined, failure: string | undefined;
      try { client = await this.client(c, p.client_id); } catch (error) { failure = error instanceof OAuthError ? error.code : 'invalid_request'; }
      const row = client ? (await c.query('SELECT * FROM h2_mcp_tokens WHERE token_hash = ? AND kind = ?', [digest(credential), kind]))[0] : undefined;
      const grantRow = row ? (await c.query('SELECT client_id, revoked, expires_at FROM h2_mcp_grants WHERE grant_id = ?', [String(row.grant_id)]))[0] : undefined;
      let binding = false;
      if (client && row && grantRow && String(grantRow.client_id) === String(client.client_id)) {
        if (kind === 'refresh') binding = true;
        else {
          try {
            const data = JSON.parse(String(row.data)) as { redirect: string; challenge: string };
            binding = p.redirect_uri === data.redirect && /^[A-Za-z0-9._~-]{43,128}$/.test(p.code_verifier ?? '')
              && equal(data.challenge, createHash('sha256').update(p.code_verifier!).digest('base64url'));
          } catch { binding = false; }
        }
      }
      if (!binding) {
        // Unbound traffic is budgeted here, before it can fail inside the
        // locked phase, so an over-limit request never reaches the locks.
        const allowed = await this.reserve(c, 'token', peer);
        return { binding, allowed, failure: failure ?? 'invalid_grant' };
      }
      const allowed = await this.reserve(c, 'token', peer, `${client!.client_id}:${row!.grant_id}`);
      return { binding, allowed, failure: 'invalid_grant' };
    });
    if (!pre.binding) {
      if (!pre.allowed) throw throttled();
      // Already counted against the unbound budget above; do not let the
      // route-level failure limiter count the same attempt twice.
      throw new OAuthError(pre.failure, 400, true);
    }
    // Bound traffic proceeds to the locked phase even over budget: the
    // denial is enforced there, after the under-lock consumption re-read,
    // so a concurrent duplicate still reads as replay and revokes the
    // family instead of being waved off by an unlocked hint read (#374
    // review). Only unbound traffic is kept off the locks entirely.
    const allowed = pre.allowed;
    let result: unknown;
    try {
      result = await this.db.transaction(async c => {
      const client = await this.client(c, p.client_id);
      const row = (await c.query('SELECT * FROM h2_mcp_tokens WHERE token_hash = ? AND kind = ?', [digest(credential), kind]))[0];
      if (!row) throw new OAuthError('invalid_grant');
      // Neither expiry nor consumption is decided on this first read: both are
      // re-read under the grant lock below, so a replay that races the winning
      // exchange cannot slip past on a stale consumed = 0 (#373 review).
      const verifyBinding = () => {
        const data = JSON.parse(String(row.data)) as { redirect: string; challenge: string };
        if (p.redirect_uri !== data.redirect || !/^[A-Za-z0-9._~-]{43,128}$/.test(p.code_verifier ?? '')
          || !equal(data.challenge, createHash('sha256').update(p.code_verifier!).digest('base64url'))) throw new OAuthError('invalid_grant');
      };
      let grant: SqlRow;
      try { grant = await this.active(c, String(row.grant_id)); }
      catch (error) {
        // The grant is not active — revoked, expired, or its binding currently
        // fails delegation (suspended tenant, removed member). Minting stays
        // banned, but a verified code replay must still retire the family:
        // suspension can end, and the family would otherwise revive with the
        // replay undetected (#373 review). Revoke only on full evidence —
        // consumed code, matching client, verified redirect + PKCE binding —
        // and commit it by returning the error instead of throwing.
        if (kind !== 'code') throw error;
        const raw = (await c.query('SELECT client_id FROM h2_mcp_grants WHERE grant_id = ?', [String(row.grant_id)]))[0];
        const fresh = (await c.query('SELECT consumed FROM h2_mcp_tokens WHERE token_hash = ?', [digest(credential)]))[0];
        if (!raw || !Number(fresh?.consumed) || String(raw.client_id) !== String(client.client_id)) throw error;
        try { verifyBinding(); } catch { throw error; }
        await c.query('UPDATE h2_mcp_grants SET revoked = 1 WHERE grant_id = ?', [String(row.grant_id)]);
        // The revocation commits either way; over budget, the response is
        // the throttle, matching the active-grant replay path (#374 review).
        return allowed ? new OAuthError('invalid_grant', 400, true) : throttled();
      }
      if (grant.client_id !== client.client_id) throw new OAuthError('invalid_grant');
      if (kind === 'code') verifyBinding();
      // Re-read after active() takes the grant lock: a concurrent rotation may
      // have consumed the credential since our initial lookup.
      const current = (await c.query('SELECT consumed, expires_at FROM h2_mcp_tokens WHERE token_hash = ?', [digest(credential)]))[0]!;
      if (Number(current.consumed)) {
        // Binding is verified above. Commit replay revocation before scope validation
        // or throttling can exit, including after an earlier scope narrowing. A
        // consumed code is replay evidence for the whole life of its grant family
        // (up to 30 days), long past the code's own 60-second deadline (#373).
        await c.query('UPDATE h2_mcp_grants SET revoked = 1 WHERE grant_id = ?', [String(grant.grant_id)]);
        return allowed ? new OAuthError('invalid_grant', 400, true) : throttled();
      }
      if (!allowed) return throttled();
      // The first-exchange deadline is decided here, under the grant lock with
      // the current clock: a fresh credential that waited on the lock past its
      // deadline does not mint, and an expired one is never consumed (#373).
      if (Number(current.expires_at) <= this.clock()) return new OAuthError('invalid_grant', 400, true);
      let selected: string[];
      try {
        selected = p.scope === undefined ? String(grant.scopes).split(' ') : scopes(p.scope);
        if (selected.some(s => !String(grant.scopes).split(' ').includes(s))) throw new OAuthError('invalid_scope');
      } catch (error) {
        if (!(error instanceof OAuthError)) throw error;
        // Commit the attempt, but leave a fresh credential usable after bad scope.
        return new OAuthError(error.code, error.status, true);
      }
      if (!(await c.query('UPDATE h2_mcp_tokens SET consumed = 1 WHERE token_hash = ? AND consumed = 0 RETURNING token_hash', [digest(credential)])).length) {
        await c.query('UPDATE h2_mcp_grants SET revoked = 1 WHERE grant_id = ?', [String(grant.grant_id)]);
        return new OAuthError('invalid_grant', 400, true);
      }
      // Scope narrowing applies to the whole connection, including older access tokens.
      await c.query('UPDATE h2_mcp_grants SET scopes = ? WHERE grant_id = ?', [selected.join(' '), String(grant.grant_id)]);
      const access = random('mcp_a_'), refresh = random('mcp_r_'), expiry = Math.min(this.clock() + hour, Number(grant.expires_at));
      for (const [token, tokenKind, expires] of [[access, 'access', expiry], [refresh, 'refresh', Number(grant.expires_at)]] as const) {
        await c.query('INSERT INTO h2_mcp_tokens VALUES (?,?,?,?,?,?,0)', [digest(token), String(grant.tenant_id), String(grant.grant_id), tokenKind, '{}', expires]);
      }
      return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: Math.floor((expiry - this.clock()) / 1000), scope: selected.join(' ') };
      });
    } catch (error) {
      // The bound attempt was already charged in the pre-lock phase; the
      // route-level failure limiter must not charge it again as unbound.
      if (error instanceof OAuthError && !error.accounted) throw new OAuthError(error.code, error.status, true);
      throw error;
    }
    if (result instanceof OAuthError) throw result; return result;
  }
  private async revoke(p: Record<string, string>, peer: string): Promise<boolean> {
    object(p, ['client_id', 'token', 'token_type_hint']); const token = str(p.token, 128);
    const result = await this.db.transaction(async c => {
      const client = await this.client(c, p.client_id);
      // Only access and refresh credentials may revoke (RFC 7009): an authorization
      // code is not a revocation credential — presenting one must behave like an
      // unknown token and leave the connection intact (#372).
      const row = (await c.query("SELECT g.* FROM h2_mcp_tokens t JOIN h2_mcp_grants g ON g.grant_id = t.grant_id WHERE t.token_hash = ? AND g.client_id = ? AND t.kind IN ('access', 'refresh')", [digest(token), String(client.client_id)]))[0];
      if (!row) return false;
      // Tenant before grant, matching access/refresh lock order. Revocation still works after removal.
      // The budget stays after these locks: reserve() deletes expired
      // attempt rows, and taking it first would invert the tenant-before-
      // attempts lock order other paths (e.g. ideas) rely on (#374 review).
      await c.query('UPDATE h1_tenants SET version = version WHERE tenant_id = ?', [String(row.tenant_id)]);
      await c.query('UPDATE h2_mcp_grants SET revoked = revoked WHERE grant_id = ?', [String(row.grant_id)]);
      if (!await this.reserve(c, 'revoke', peer, `${client.client_id}:${row.grant_id}`)) return throttled();
      await c.query('UPDATE h2_mcp_grants SET revoked = 1 WHERE grant_id = ?', [String(row.grant_id)]);
      return true;
    });
    if (result instanceof OAuthError) throw result; return result;
  }
  private async connections(request: IncomingMessage, input?: unknown): Promise<unknown> {
    return this.db.transaction(async c => {
      const binding = await this.auth.delegate(c, this.auth.bearer(request));
      if (input !== undefined) {
        const p = object(input, ['id']);
        const rows = await c.query('UPDATE h2_mcp_grants SET revoked = 1 WHERE grant_id = ? AND tenant_id = ? AND subject = ? RETURNING grant_id', [str(p.id, 128), binding.tenantId, binding.subject]);
        if (!rows.length) throw new MetadataError('RESOURCE_NOT_FOUND', 404);
        return { revoked: true };
      }
      // The list is paged (#378): a member's grant history is unbounded, so a
      // single read must not return it all. Paging follows the hosted v1
      // convention — `limit`/`cursor` request headers, `nextCursor` in the
      // body — because the hosted plane rejects query strings. The cursor is
      // the last row's (created_at, grant_id) in the stable order below.
      let limit = 50, cursor: [number, string] | undefined;
      const rawLimit = request.headers.limit, rawCursor = request.headers.cursor;
      if (rawLimit !== undefined) {
        if (typeof rawLimit !== 'string') invalid();
        const parsed = Number(rawLimit);
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) invalid();
        limit = parsed;
      }
      if (rawCursor !== undefined) {
        if (typeof rawCursor !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(rawCursor)) invalid();
        try {
          const value = JSON.parse(Buffer.from(rawCursor, 'base64url').toString('utf8')) as { createdAt?: unknown; grantId?: unknown };
          if (!Number.isSafeInteger(value.createdAt) || typeof value.grantId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value.grantId)) invalid();
          cursor = [value.createdAt as number, value.grantId];
        } catch (error) { if (error instanceof OAuthError) throw error; invalid(); }
      }
      const rows = await c.query(`SELECT g.grant_id, c.name, g.scopes, g.created_at, g.expires_at, g.revoked FROM h2_mcp_grants g
        JOIN h2_mcp_clients c ON c.client_id = g.client_id WHERE g.tenant_id = ? AND g.subject = ?
        ${cursor ? 'AND (g.created_at < ? OR (g.created_at = ? AND g.grant_id < ?))' : ''} ORDER BY g.created_at DESC, g.grant_id DESC LIMIT ?`,
        cursor ? [binding.tenantId, binding.subject, cursor[0], cursor[0], cursor[1], limit + 1] : [binding.tenantId, binding.subject, limit + 1]);
      const page = rows.slice(0, limit), last = page.at(-1);
      return { connections: page.map(r => ({ id: r.grant_id, clientName: r.name, scopes: String(r.scopes).split(' '), createdAt: Number(r.created_at), expiresAt: Number(r.expires_at), revoked: !!Number(r.revoked) })),
        nextCursor: rows.length > limit && last ? Buffer.from(JSON.stringify({ createdAt: Number(last.created_at), grantId: String(last.grant_id) })).toString('base64url') : null };
    });
  }
  async route(request: IncomingMessage, response: ServerResponse, path: string): Promise<boolean> {
    if (!mcpDiscoveryPaths.includes(path) && !mcpOAuthPaths.includes(path)) return false;
    response.setHeader('Cache-Control', 'no-store'); response.setHeader('Pragma', 'no-cache'); response.setHeader('Referrer-Policy', 'no-referrer');
    const endpoint = path.split('/').at(-1)!, peer = request.socket.remoteAddress ?? 'unknown';
    let accounted = false;
    try {
      if (mcpDiscoveryPaths.includes(path)) {
        method(request, response, ['GET']);
        send(response, 200, discoveryMetadata(path, this.origin)); return true;
      }
      method(request, response, path === '/api/mcp/connections' ? ['GET', 'POST'] : ['POST']);
      const browser = path.endsWith('/interaction') || path.endsWith('/authorize') || path.endsWith('/connections');
      if (browser) {
        if (request.method !== 'GET' && request.headers.origin !== this.origin) throw new MetadataError('UNTRUSTED_ORIGIN', 403);
        // This also refuses using an MCP token to approve another connection.
        const identity = await this.db.transaction(c => this.auth.delegate(c, this.auth.bearer(request)));
        if (!path.endsWith('/connections')) {
          await this.limit(endpoint, peer, JSON.stringify([identity.tenantId, identity.namespaceId, identity.userId])); accounted = true;
        }
      }
      if (path.endsWith('/register')) {
        await this.limit(endpoint, peer); accounted = true;
        if (request.headers.authorization || request.headers.cookie) invalid();
        send(response, 201, await this.register(await readBody(request, 16384)));
      } else if (path.endsWith('/interaction')) send(response, 200, await this.interaction(await readBody(request, 16384), this.auth.bearer(request)));
      else if (path.endsWith('/authorize')) send(response, 200, await this.authorize(await readBody(request, 16384), this.auth.bearer(request)));
      else if (path.endsWith('/token')) send(response, 200, await this.exchange(await form(request), peer));
      else if (path.endsWith('/revoke')) { if (!await this.revoke(await form(request), peer)) await this.limit(endpoint, peer); send(response, 200, {}); }
      else send(response, 200, await this.connections(request, request.method === 'POST' ? await readBody(request, 16384) : undefined));
    } catch (error) {
      request.resume();
      // Unbound/invalid credentials cannot escape abuse limits by rotating client IDs.
      if (!accounted && !(error instanceof OAuthError && error.accounted) && mcpOAuthPaths.includes(path) && !path.endsWith('/connections')) {
        try { await this.limit(endpoint, peer); } catch (limited) { error = limited; }
      }
      if (error instanceof OAuthError && error.status === 429) response.setHeader('Retry-After', '900');
      if (error instanceof MetadataError) throw error;
      send(response, error instanceof OAuthError ? error.status : 400, { error: error instanceof OAuthError ? error.code : 'invalid_request' });
    }
    return true;
  }
}
