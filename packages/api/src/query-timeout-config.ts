import { mkdir } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import { method, send } from './automation-routes.js';
import { isObject } from './mapping.js';
import { MetadataError, SqliteMetadataDatabase, type SqlConnection } from './metadata-db.js';
import { appendOperatorAudit, initializeAudit } from './operator-audit.js';
import { readBody } from './query.js';
import type { Identity, SecurityService } from './security.js';

function maximum(): number {
  const raw = process.env.OPENSIGHT_QUERY_TIMEOUT_MAX_MS ?? '120000';
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new MetadataError('QUERY_TIMEOUT_MAXIMUM_INVALID', 503);
  return Number(raw);
}

function timeout(raw: unknown, maximumMs: number): number | null {
  if (!isObject(raw) || Object.keys(raw).length !== 1 || !Object.hasOwn(raw, 'queryTimeoutMs')) throw new MetadataError('QUERY_TIMEOUT_INVALID', 422);
  const value = raw.queryTimeoutMs;
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1000) throw new MetadataError('QUERY_TIMEOUT_INVALID', 422);
  if (value > maximumMs) throw new MetadataError('QUERY_TIMEOUT_EXCEEDS_MAXIMUM', 422);
  return value;
}

function expectedRevision(raw: string | undefined): number {
  if (raw === undefined) throw new MetadataError('QUERY_TIMEOUT_REVISION_REQUIRED', 428);
  const revision = Number(raw.slice(1, -1));
  if (!/^"(?:0|[1-9]\d*)"$/.test(raw) || !Number.isSafeInteger(revision)) throw new MetadataError('QUERY_TIMEOUT_INVALID', 400);
  return revision;
}

export class TenantQueryTimeouts {
  // The reference server has a single writer. A per-invocation open also
  // reloads this view. A shared long-lived fleet would need invalidation.
  private readonly values = new Map<string, number>();
  private constructor(readonly db: SqliteMetadataDatabase, private readonly security: SecurityService, readonly deploymentMaximumMs: number) {}

  static async open(security: SecurityService, storePath?: string) {
    const maximumMs = maximum();
    if (storePath) await mkdir(dirname(storePath), { recursive: true, mode: 0o700 });
    const db = new SqliteMetadataDatabase(storePath ? storePath + '.query-timeout.sqlite' : ':memory:');
    try {
      const store = new TenantQueryTimeouts(db, security, maximumMs);
      await db.transaction(async c => {
        await c.query(`CREATE TABLE IF NOT EXISTS query_timeout_config (
          tenant_id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK (revision > 0),
          query_timeout_ms INTEGER NULL, updated_by TEXT, updated_at TEXT)`);
        await initializeAudit(c);
        for (const row of await c.query('SELECT tenant_id, query_timeout_ms FROM query_timeout_config WHERE query_timeout_ms IS NOT NULL')) {
          const ms = row.query_timeout_ms;
          if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < 1000) throw new MetadataError('QUERY_TIMEOUT_INVALID', 500);
          store.values.set(String(row.tenant_id), ms);
        }
      });
      return store;
    } catch (error) { await db.close(); throw error; }
  }

  scope(namespaceId: string): string | undefined { return this.security.settingsScope(namespaceId); }
  configuredMs(tenantScopeId: string): number | undefined { return this.values.get(tenantScopeId); }

  // Local TenantContext.tenantId is the authenticated namespace ID. Only
  // the registry can translate it to the non-reusable settings key.
  effectiveMs(tenantId: string, defaultMs: number): number {
    const scope = this.scope(tenantId);
    return this.bounded(scope ? this.configuredMs(scope) : undefined, defaultMs);
  }

  private bounded(configuredMs: number | null | undefined, defaultMs: number) {
    return Math.min(configuredMs ?? defaultMs, this.deploymentMaximumMs);
  }

  private async current(c: SqlConnection, scope?: string) {
    const row = scope && (await c.query('SELECT revision, query_timeout_ms FROM query_timeout_config WHERE tenant_id = ?', [scope]))[0];
    return row ? { revision: Number(row.revision), configuredMs: row.query_timeout_ms === null ? null : Number(row.query_timeout_ms) }
      : { revision: 0, configuredMs: null };
  }

  read(identity: Identity) {
    return this.db.transaction(c => {
      this.security.admin(identity);
      return this.current(c, this.scope(identity.namespaceId));
    });
  }

  async replace(identity: Identity, raw: unknown, ifMatch: string | undefined) {
    this.security.admin(identity);
    const expected = expectedRevision(ifMatch), configuredMs = timeout(raw, this.deploymentMaximumMs);
    const scope = this.scope(identity.namespaceId);
    if (!scope && expected !== 0) throw new MetadataError('QUERY_TIMEOUT_CONFIG_REVISION_CONFLICT', 412);
    const tenantId = scope ?? await this.security.createSettingsScope(identity);
    const revision = await this.db.transaction(async c => {
      this.security.admin(identity);
      if (this.scope(identity.namespaceId) !== tenantId) throw new MetadataError('RESOURCE_NOT_FOUND', 404);
      const stored = await this.current(c, tenantId);
      if (stored.revision !== expected) throw new MetadataError('QUERY_TIMEOUT_CONFIG_REVISION_CONFLICT', 412);
      const next = expected + 1, now = Date.now();
      await c.query(`INSERT INTO query_timeout_config (tenant_id, revision, query_timeout_ms, updated_by, updated_at) VALUES (?,?,?,?,?)
        ON CONFLICT (tenant_id) DO UPDATE SET revision = excluded.revision, query_timeout_ms = excluded.query_timeout_ms,
        updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      [tenantId, next, configuredMs, identity.userId, new Date(now).toISOString()]);
      await appendOperatorAudit(c, { actor: identity.userId, tenantId, action: 'query-timeout.config.changed',
        detail: { queryTimeoutMs: configuredMs, revision: next } }, now);
      return next;
    });
    if (configuredMs === null) this.values.delete(tenantId);
    else this.values.set(tenantId, configuredMs);
    return { configuredMs, revision };
  }

  async route(request: IncomingMessage, response: ServerResponse, identity: Identity, query: string, defaultMs: number) {
    this.security.admin(identity);
    if (query) throw new MetadataError('QUERY_TIMEOUT_INVALID', 400);
    const verb = method(request, response, ['GET', 'PUT']);
    const { configuredMs, revision } = verb === 'GET' ? await this.read(identity)
      : await this.replace(identity, await readBody(request), request.headers['if-match']);
    response.setHeader('ETag', '"' + revision + '"');
    send(response, 200, { configuredMs, defaultMs, deploymentMaximumMs: this.deploymentMaximumMs,
      effectiveMs: this.bounded(configuredMs, defaultMs), revision });
  }
}
