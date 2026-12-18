import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { RENDERER_LICENSE_NOTICE, type RendererAttestation, type RendererId, type RendererSettings, type TenantRendererConfig } from '@opensight/embedding-sdk/renderer';
import { method, send } from './automation-routes.js';
import { MetadataError, SqliteMetadataDatabase, type SqlConnection } from './metadata-db.js';
import { appendOperatorAudit, initializeAudit } from './operator-audit.js';
import { object } from './metadata-resources.js';
import { readBody } from './query.js';
import type { Identity, SecurityService } from './security.js';

function choice(raw: unknown): RendererId {
  const input = object(raw);
  if (Object.keys(input).some(key => key !== 'renderer' && key !== 'acknowledgedNotice')) throw new MetadataError('RENDERER_CONFIG_INVALID', 422);
  if (input.renderer === 'external') {
    if (input.acknowledgedNotice !== RENDERER_LICENSE_NOTICE) throw new MetadataError('RENDERER_ATTESTATION_REQUIRED', 422);
    return 'external';
  }
  if ((input.renderer !== 'echarts' && input.renderer !== 'native') || Object.hasOwn(input, 'acknowledgedNotice')) {
    throw new MetadataError('RENDERER_CONFIG_INVALID', 422);
  }
  return input.renderer;
}

function expectedRevision(raw: string | undefined): number {
  if (raw === undefined) throw new MetadataError('RENDERER_REVISION_REQUIRED', 428);
  const revision = Number(raw.slice(1, -1));
  if (!/^"(?:0|[1-9]\d*)"$/.test(raw) || !Number.isSafeInteger(revision)) throw new MetadataError('RENDERER_CONFIG_INVALID', 400);
  return revision;
}

export class TenantRenderers {
  private constructor(readonly db: SqliteMetadataDatabase, private readonly security: SecurityService) {}

  static async open(security: SecurityService, storePath?: string) {
    if (storePath) await mkdir(dirname(storePath), { recursive: true, mode: 0o700 });
    const db = new SqliteMetadataDatabase(storePath ? storePath + '.renderer.sqlite' : ':memory:');
    try {
      // IF NOT EXISTS preserves older CHECK constraints. Operators must update
      // both constraints on existing databases before saving a native choice.
      await db.transaction(c => c.query(`CREATE TABLE IF NOT EXISTS renderer_config (
        tenant_id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK (revision > 0),
        renderer TEXT NOT NULL CHECK (renderer IN ('echarts', 'native', 'external')), attested_by TEXT, attested_at TEXT, notice TEXT,
        CHECK ((renderer IN ('echarts', 'native') AND attested_by IS NULL AND attested_at IS NULL AND notice IS NULL)
          OR (renderer = 'external' AND attested_by IS NOT NULL AND attested_at IS NOT NULL AND notice IS NOT NULL)))`));
      await db.transaction(initializeAudit);
      return new TenantRenderers(db, security);
    } catch (error) { await db.close(); throw error; }
  }

  // A recreated namespace gets a fresh tenant key even when its display ID is reused.
  scope(namespaceId: string): string | undefined {
    return this.security.store.project(s => s.rendererScopes?.find(s => s.namespaceId === namespaceId)?.tenantId);
  }

  /**
   * The one validation of a stored external attestation, shared by both
   * projections (#439): the stored notice must be the current notice and the
   * server-attributed actor/timestamp must be present. A stale or restored
   * record whose attestation no longer validates needs renewal, so no
   * projection may select the external renderer from it.
   */
  private attestation(row: { notice?: unknown; attested_by?: unknown; attested_at?: unknown }): RendererAttestation | null {
    if (row.notice !== RENDERER_LICENSE_NOTICE || typeof row.attested_by !== 'string' || !row.attested_by || typeof row.attested_at !== 'string' || !row.attested_at) return null;
    return { attestedBy: row.attested_by, attestedAt: row.attested_at, notice: RENDERER_LICENSE_NOTICE };
  }

  /** Viewer projection for the app and embed bootstrap; never exposes the admin record. */
  async preference(namespaceId: string): Promise<RendererId> {
    const scope = this.scope(namespaceId);
    if (!scope) return 'echarts';
    return this.db.transaction(async c => {
      const [row] = await c.query('SELECT * FROM renderer_config WHERE tenant_id = ?', [scope]);
      if (row?.renderer === 'native') return 'native';
      return row?.renderer === 'external' && this.attestation(row) ? 'external' : 'echarts';
    });
  }

  private async current(c: SqlConnection, scope?: string): Promise<RendererSettings> {
    const row = scope && (await c.query('SELECT * FROM renderer_config WHERE tenant_id = ?', [scope]))[0];
    if (!row) return { config: { renderer: 'echarts', attestation: null }, revision: 0 };
    let config: TenantRendererConfig = { renderer: row.renderer === 'native' ? 'native' : 'echarts', attestation: null };
    if (row.renderer === 'external') {
      const attestation = this.attestation(row);
      if (!attestation) throw new MetadataError('RENDERER_CONFIG_INVALID', 500);
      config = { renderer: 'external', attestation };
    }
    return { config, revision: Number(row.revision) };
  }

  /**
   * The stored revision, read tolerantly for a replacement: a record whose
   * attestation no longer validates still has a revision to conflict-check
   * against, so an administrator can renew it (or switch back to ECharts)
   * instead of being blocked by the strict admin read (#439).
   */
  private async storedRevision(c: SqlConnection, scope: string): Promise<number> {
    const [row] = await c.query('SELECT revision FROM renderer_config WHERE tenant_id = ?', [scope]);
    return row ? Number(row.revision) : 0;
  }

  private async replace(identity: Identity, raw: unknown, expected: number): Promise<RendererSettings> {
    const renderer = choice(raw);
    let scope = this.scope(identity.namespaceId);
    if (!scope) {
      if (expected !== 0) throw new MetadataError('RENDERER_CONFIG_REVISION_CONFLICT', 412);
      scope = await this.security.store.change(state => {
        this.security.admin(identity, state);
        const scopes = state.rendererScopes ??= [];
        const existing = scopes.find(s => s.namespaceId === identity.namespaceId);
        if (existing) return existing.tenantId;
        const tenantId = randomUUID();
        scopes.push({ namespaceId: identity.namespaceId, tenantId });
        return tenantId;
      });
    }
    const tenantId = scope;
    return this.db.transaction(async c => {
      this.security.admin(identity);
      if (this.scope(identity.namespaceId) !== tenantId) throw new MetadataError('RESOURCE_NOT_FOUND', 404);
      const stored = await this.storedRevision(c, tenantId);
      if (stored !== expected) throw new MetadataError('RENDERER_CONFIG_REVISION_CONFLICT', 412);
      const revision = stored + 1;
      const now = Date.now();
      const config: TenantRendererConfig = renderer === 'external'
        ? { renderer, attestation: { attestedBy: identity.userId, attestedAt: new Date(now).toISOString(), notice: RENDERER_LICENSE_NOTICE } }
        : { renderer, attestation: null };
      await c.query(`INSERT INTO renderer_config (tenant_id, revision, renderer, attested_by, attested_at, notice) VALUES (?,?,?,?,?,?)
        ON CONFLICT (tenant_id) DO UPDATE SET revision = excluded.revision, renderer = excluded.renderer,
        attested_by = excluded.attested_by, attested_at = excluded.attested_at, notice = excluded.notice`,
      [tenantId, revision, renderer, config.attestation?.attestedBy ?? null, config.attestation?.attestedAt ?? null, config.attestation?.notice ?? null]);
      await appendOperatorAudit(c, {
        actor: identity.userId, tenantId, action: renderer === 'external' ? 'renderer.license.attested' : 'renderer.config.changed',
        detail: { renderer, revision, ...(config.attestation ? { notice: config.attestation.notice } : {}) },
      }, now);
      return { config, revision };
    });
  }

  async route(request: IncomingMessage, response: ServerResponse, identity: Identity, query: string) {
    this.security.admin(identity);
    if (query) throw new MetadataError('RENDERER_CONFIG_INVALID', 400);
    const verb = method(request, response, ['GET', 'PUT']);
    const result = verb === 'GET' ? await this.db.transaction(c => {
      this.security.admin(identity);
      return this.current(c, this.scope(identity.namespaceId));
    }) : await this.replace(identity, await readBody(request), expectedRevision(request.headers['if-match']));
    response.setHeader('ETag', '"' + result.revision + '"');
    send(response, 200, result);
  }
}
