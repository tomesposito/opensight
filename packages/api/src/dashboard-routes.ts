import { pinDefinitions, revisionMode, type DashboardRevisions, type RecipeRevision } from './dashboard-revisions.js';
import { dashboardQuestion } from './metric-consumption.js';
import { guardMetricDefinitions } from './metric-model.js';
import { validateQuery } from './query.js';
import { disabledAnalytics } from './analytics.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { analysisObject, analysisId, validateAnalysisDefinition, type AnalysisDiagnostic } from '@opensight/web/analysis';
import { MetadataError } from './metadata-db.js';
import { identifier } from './metadata-resources.js';
import { method, send } from './automation-routes.js';
import { readBody } from './query.js';
import { analysisRevisionConflict, dashboardVersion, describeDashboard, type DashboardBackend, type DashboardRecord, type DashboardChange } from './dashboard-model.js';
import { dashboardControls } from './dashboard-controls.js';
import { collectColumnNames, FIELD_NAME_PII_MESSAGE, hasFieldNamePII } from './ai-guard.js';
import { dashboardExport } from './dashboard-export.js';
import type { AnalysisProtocol } from './analysis-routes.js';
import { RetryStore, type RetryAdapter } from './retry-store.js';
import { claimedAppSession, type EmbedInteractionFeatures } from './embed-sessions.js';

interface Reply { status: number; body: unknown; version?: number; bytes?: Buffer; contentType?: string; filename?: string }
interface Replay { fingerprint: string; reply: Omit<Reply, 'bytes'> & { bytes?: string }; id: string; sourceId?: string; removed?: boolean; access?: unknown; dataVersion?: number; dataStamp?: unknown; computeOperationId?: string }
interface DashboardProtocol extends Pick<AnalysisProtocol, 'paging'> {
  ifMatch?: AnalysisProtocol['ifMatch'];
  publishData?(request: IncomingMessage, response: ServerResponse, status: number, body: unknown, recheck: () => Promise<void>): Promise<void>;
}
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}
function fail(code: string, status = 422): never { throw new MetadataError(code, status); }
function keys(body: Record<string, unknown>, allowed: string[]) { if (Object.keys(body).some(k => !allowed.includes(k))) fail('DASHBOARD_INVALID_INPUT'); }
function version(raw: unknown): number { if (!Number.isSafeInteger(raw) || Number(raw) < 1) fail('DASHBOARD_VERSION_INVALID'); return Number(raw); }
export class DashboardRoutes {
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly cap?: number;
  constructor(private readonly protocol: DashboardProtocol, private readonly env: NodeJS.ProcessEnv, private readonly analytics = disabledAnalytics,
    private readonly replay: RetryAdapter = new RetryStore({ env, periodicPrune: false })) {
    const raw = env.OPENSIGHT_DASHBOARD_VERSION_CAP;
    if (raw !== undefined) { if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error('OPENSIGHT_DASHBOARD_VERSION_CAP must be a positive integer'); this.cap = Number(raw); }
  }
  private async serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(key) ?? Promise.resolve()).then(work), tail = result.catch(() => {}); this.tails.set(key, tail);
    try { return await result; } finally { if (this.tails.get(key) === tail) this.tails.delete(key); }
  }
  private page<T>(request: IncomingMessage, all: T[]) {
    const { offset, limit } = this.protocol.paging(request), items = all.slice(offset, offset + limit);
    return { items, nextCursor: offset + items.length < all.length ? Buffer.from(JSON.stringify({ offset: offset + items.length })).toString('base64') : null };
  }
  private send(response: ServerResponse, reply: Reply) {
    if (reply.version !== undefined) response.setHeader('ETag', `"${reply.version}"`);
    if (reply.bytes) {
      response.writeHead(reply.status, { 'Content-Type': reply.contentType!, 'Content-Disposition': `attachment; filename="${reply.filename}"`, 'Content-Length': reply.bytes.length, 'Cache-Control': 'no-store' }); response.end(reply.bytes);
    } else send(response, reply.status, reply.body);
  }
  async route(request: IncomingMessage, response: ServerResponse, path: string, backend: DashboardBackend, features?: EmbedInteractionFeatures): Promise<void> {
    // A verified embed/full-app session passes its interaction features (#391);
    // they gate control overrides in dashboardControls on execution and replay.
    // No boolean form: a bare `true` here would silently skip both gates.
    const isEmbedded = features !== undefined;
    const question = /^\/api\/v1\/dashboards\/([A-Za-z0-9_-]{1,512})\/question$/.exec(path);
    if (question) {
      method(request, response, ['POST']);
      if (!backend.authorizeQuestion) fail('SECURITY_AI_REQUIRED', 403);
      await backend.authorizeQuestion(question[1]!);
      const stamp = await backend.analyses.stamp(), body = analysisObject(await readBody(request), '$'); keys(body, ['query']);
      const query = validateQuery(body.query);
      // Field-name egress guard (#328): dashboard questions reach AI through
      // the v1/MCP surface, so the generative routes' AI_FIELD_NAME_PII stop
      // applies to the query's field names before any backend work.
      const questionFieldNames = [...collectColumnNames(query), ...(query.calculatedFields ?? []).map(f => f.name)];
      if (hasFieldNamePII(questionFieldNames.map(name => ({ name })))) throw new MetadataError('AI_FIELD_NAME_PII', 400, FIELD_NAME_PII_MESSAGE);
      const v = dashboardVersion(await backend.get(question[1]!));
      if (v.definition.dataSetIdentifierDeclarations.length !== 1) fail('DASHBOARD_DATASET_UNSUPPORTED');
      const { bindings: _bindings, ...result } = await backend.query(v, dashboardQuestion(query, v), 'query');
      // Governed metrics resolved during execution carry their published
      // name, synonyms and expression into the response (#381): the same
      // stop applies to them before anything is published to the caller.
      if (result.metrics) guardMetricDefinitions(result.metrics);
      const check = async () => { await backend.authorizeQuestion!(question[1]!); await backend.analyses.check(stamp); };
      await check();
      if (this.protocol.publishData) await this.protocol.publishData(request, response, 200, result, check); else send(response, 200, result);
      return;
    }
    const publish = /^\/api\/v1\/analyses\/([A-Za-z0-9_-]{1,512})\/publish$/.exec(path);
    const match = /^\/api\/v1\/dashboards(?:\/([A-Za-z0-9_-]{1,512})(?:\/(versions)(?:\/([1-9]\d*)(?:\/visuals\/([A-Za-z0-9_-]{1,512})\/query)?)?|\/(exports)|\/shares\/(user|group)\/([A-Za-z0-9_-]{1,512}))?)?$/.exec(path);
    if (!publish && !match) fail('RESOURCE_NOT_FOUND', 404);
    const [, pathId, versions, rawVersion, visualId, exports, principalType, principalId] = match ?? [];
    const pinned = rawVersion === undefined ? undefined : version(Number(rawVersion));
    const verb = method(request, response, publish || visualId || exports ? ['POST'] : principalId ? ['GET', 'PUT', 'DELETE'] : !pathId || versions && !pinned ? ['GET'] : ['GET', 'DELETE']);
    if (verb === 'GET') {
      await backend.authorize(pathId, principalId ? 'admin' : 'read'); const stamp = await backend.analyses.stamp();
      let body: unknown, etag: number | undefined;
      if (!pathId) body = this.page(request, (await backend.list()).sort((a, b) => a.id.localeCompare(b.id)).map(d => {
        const v = dashboardVersion(d); return { kind: 'dashboard', id: d.id, name: v.name, version: v.version, revisionMode: revisionMode(v), publishedAt: v.publishedAt, sourceAnalysisId: v.sourceAnalysisId };
      }));
      else {
        const record = await backend.get(pathId);
        if (principalId) {
          body = (await backend.grants(pathId))?.find(g => g.principal.type === principalType && g.principal.id === principalId);
          if (!body) fail('RESOURCE_NOT_FOUND', 404);
        } else if (versions && !pinned) body = this.page(request, record.versions.map(v => ({ version: v.version, revisionMode: revisionMode(v), publishedAt: v.publishedAt, publishedBy: v.publishedBy })));
        else {
          const metrics = await backend.metricVocabulary?.(dashboardVersion(record, pinned));
          if (metrics) guardMetricDefinitions(metrics);
          body = { ...describeDashboard(record, pinned), ...(metrics?.length ? { Metrics: metrics } : {}) };
          etag = pinned ?? await backend.revision(pathId);
        }
      }
      await backend.authorize(pathId, principalId ? 'admin' : 'read'); await backend.analyses.check(stamp);
      if (pathId && !principalId && (!versions || pinned)) this.analytics.track(backend.analyses.scope, { name: 'dashboard_viewed' });
      this.send(response, { status: 200, body, version: etag }); return;
    }
    let expected: number | undefined;
    if (publish) expected = this.protocol.ifMatch?.(request) ?? fail('V1_IF_MATCH_REQUIRED', 428);
    const raw: unknown = verb === 'DELETE' ? undefined : await readBody(request);
    if (verb === 'DELETE' && (request.headers['transfer-encoding'] || request.headers['content-length'] && request.headers['content-length'] !== '0')) fail('DASHBOARD_INVALID_INPUT');
    const body = verb === 'DELETE' ? {} : analysisObject(raw, '$');
    if (publish) {
      keys(body, ['dashboardId', 'revisionMode']);
      if (body.revisionMode !== undefined && body.revisionMode !== 'pinned' && body.revisionMode !== 'latest') fail('DASHBOARD_INVALID_INPUT');
    }
    if (exports) { keys(body, ['version', 'format', 'controlValues', 'exportKind']); if (body.format !== 'csv' && body.format !== 'pdf') fail('DASHBOARD_EXPORT_FORMAT_INVALID'); }
    if (principalId) { keys(body, ['role']); if (verb === 'PUT' && body.role !== 'viewer' && body.role !== 'co-owner') fail('DASHBOARD_INVALID_INPUT'); }
    const id = pathId ?? (body.dashboardId === undefined ? randomUUID() : analysisId(body.dashboardId, '$.dashboardId'));
    if (verb === 'DELETE' && !principalId) {
      const raw = request.headers['if-match'];
      if (typeof raw !== 'string' || !/^"[1-9]\d*"$/.test(raw) || !Number.isSafeInteger(Number(raw.slice(1, -1)))) fail('DASHBOARD_PRECONDITION_FAILED', 412);
      expected = Number(raw.slice(1, -1));
    }
    const keyHeader = request.headers['idempotency-key']; if (Array.isArray(keyHeader)) fail('INVALID_HEADER', 400);
    const scope = backend.analyses.scope, session = claimedAppSession(scope);
    const key = keyHeader === undefined ? undefined : canonical([scope.tenantId, scope.namespaceId, scope.userId, verb, path, identifier(keyHeader), ...(session ? [session.id] : [])]);
    const fingerprint = createHash('sha256').update(canonical([raw, expected])).digest('hex');
    const execute = () => this.serial(canonical([scope.tenantId, scope.namespaceId, publish ? `source:${publish[1]}` : id]), async () => {
      const receiptKey = key === undefined ? undefined : `dashboard:${key}`;
      const seen = receiptKey === undefined ? undefined : await this.replay.get<Replay>(receiptKey);
      const authorize = async (dashboardId: string, removed = false, access?: unknown) => {
        if (publish) await backend.analyses.authorize(publish[1], true);
        if (removed) { if ((await backend.list()).some(d => d.id === dashboardId)) fail('IDEMPOTENCY_CONFLICT', 409); await backend.authorizeRemoved(access); }
        else if (!publish || body.dashboardId !== undefined || seen) await backend.authorize(dashboardId, principalId ? 'admin' : verb === 'DELETE' ? 'write' : 'read');
      };
      if (seen) {
        await authorize(seen.id, seen.removed, seen.access); const stamp = await backend.analyses.stamp();
        if (seen.fingerprint !== fingerprint) fail('IDEMPOTENCY_CONFLICT', 409);
        if (publish) { const source = await backend.analyses.get(publish[1]!); await backend.analyses.resolve(source.datasetBindings); }
        if (seen.dataVersion) {
          // Authorization re-runs the governed query before releasing cached bytes.
          if (seen.computeOperationId) backend.bindComputeOperation?.(seen.computeOperationId);
          const record = await backend.get(seen.id), v = dashboardVersion(record, seen.dataVersion);
          const definition = dashboardControls(v, visualId ? body : {}, features);
          if (visualId) await backend.query(v, definition, visualId, isEmbedded);
          else await dashboardExport(backend, record, v.version, String(body.format), this.env, true, { controls: { controlValues: body.controlValues }, exportKind: body.exportKind as string | undefined, features });
        }
        if (seen.dataVersion && canonical(seen.dataStamp) !== canonical(stamp)) fail('DASHBOARD_REPLAY_REVISED', 409);
        await authorize(seen.id, seen.removed, seen.access); await backend.analyses.check(stamp);
        const { bytes, ...reply } = seen.reply;
        // Receipts from before pinning also describe a legacy publication.
        if (publish) reply.body = { RevisionMode: 'legacy-unpinned', ...analysisObject(reply.body, '$') };
        response.setHeader('Idempotent-Replayed', 'true');
        if (seen.dataVersion && bytes === undefined && this.protocol.publishData) {
          if (reply.version !== undefined) response.setHeader('ETag', `"${reply.version}"`);
          await this.protocol.publishData(request, response, reply.status, reply.body, () => backend.analyses.check(stamp));
        } else this.send(response, { ...reply, ...(bytes === undefined ? {} : { bytes: Buffer.from(bytes, 'base64') }) });
        return;
      }
      const reservation = receiptKey === undefined ? undefined : await this.replay.reserve<Replay>(scope.tenantId, receiptKey);
      try {
      await authorize(id); const stamp = await backend.analyses.stamp();
      const computeOperationId = receiptKey && (visualId || exports) && backend.bindComputeOperation ? randomUUID() : undefined;
      if (computeOperationId) backend.bindComputeOperation!(computeOperationId);
      let record: DashboardRecord | undefined, change: DashboardChange | undefined, reply: Reply, access: unknown, dataVersion: number | undefined;
      const prepare = () => {
        const { bytes, ...json } = reply;
        reservation?.prepare({ fingerprint, reply: { ...json, ...(bytes === undefined ? {} : { bytes: bytes.toString('base64') }) }, id,
          removed: change?.kind === 'delete', access, dataVersion, ...(dataVersion ? { dataStamp: stamp } : {}), ...(computeOperationId ? { computeOperationId } : {}) });
        return reservation ?? {};
      };
      if (publish) {
        const source = await backend.analyses.get(publish[1]!);
        if (source.version !== expected) analysisRevisionConflict();
        let diagnostics: AnalysisDiagnostic[], revisions: DashboardRevisions;
        try {
          // D-49: drafts publish with their diagnostics attached; only unvalidatable definitions fail.
          const recipes = body.revisionMode === 'latest' ? undefined : new Map<string, RecipeRevision>();
          const schemas = await backend.analyses.resolve(source.datasetBindings, recipes);
          diagnostics = validateAnalysisDefinition(source.definition, schemas).Errors;
          revisions = recipes ? pinDefinitions(source, schemas, recipes) : { mode: 'latest' };
        } catch (e) {
          if (e instanceof Error && !('diagnostics' in e) && 'code' in e) Object.assign(e, { diagnostics: [{ errorCode: e.code, message: e.message, path: 'path' in e ? e.path : '$.datasetBindings' }] });
          throw e;
        }
        if (body.dashboardId !== undefined) record = await backend.get(id);
        change = { kind: 'publish', dashboardId: id, create: body.dashboardId === undefined, source, expectedSourceVersion: expected, revisions, publishedAt: new Date().toISOString(), cap: this.cap, errors: diagnostics };
        // Workspace-first is measured before this publish commits (#179).
        const workspaceDashboards = backend.workspaceDashboardCount ? await backend.workspaceDashboardCount() : (await backend.list()).length;
        try { await backend.analyses.check(stamp); }
        catch (error) {
          // Authenticated local storage includes the analysis itself in the admission stamp.
          // Distinguish a concurrent save from unrelated permission or data changes.
          if (error instanceof MetadataError && error.code === 'METADATA_REVISED') {
            await backend.analyses.authorize(source.id, true);
            if ((await backend.analyses.get(source.id)).version !== expected) analysisRevisionConflict();
          }
          throw error;
        }
        const publishReply = (next: DashboardRecord) => {
          const v = dashboardVersion(next); reply = { status: 201, body: { DashboardId: id, Version: v.version, RevisionMode: revisionMode(v), PublishedAt: v.publishedAt, Errors: diagnostics }, version: v.version };
          return prepare();
        };
        record = (await backend.change(id, change, stamp, next => publishReply(next!)))!;
        publishReply(record);
        this.analytics.track(scope, { name: 'dashboard_saved', props: { first: workspaceDashboards === 0 } });
        if (!change.create) this.analytics.track(scope, { name: 'dashboard_edited' });
      } else {
        record = await backend.get(id);
        if (principalId) {
          change = { kind: 'share', principal: { type: principalType as 'user' | 'group', id: principalId }, ...(verb === 'PUT' ? { role: body.role as 'viewer' | 'co-owner' } : {}) };
          reply = { status: 200, body: verb === 'PUT' ? { principal: change.principal, role: change.role } : { deleted: true } };
        } else if (verb === 'DELETE') {
          access = await backend.accessSnapshot(id);
          change = pinned ? { kind: 'prune', version: pinned, expected: expected! } : { kind: 'delete', expected: expected! };
          reply = { status: 200, body: { id, ...(pinned ? { version: pinned } : {}), removed: true } };
        } else if (visualId) {
          const v = dashboardVersion(record, pinned), definition = dashboardControls(v, body, features); dataVersion = v.version;
          const { bindings: _bindings, ...result } = await backend.query(v, definition, visualId, isEmbedded); reply = { status: 200, body: result, version: v.version };
        } else {
          const selected = body.version === undefined ? record.latest : version(body.version); dataVersion = selected;
          const artifact = await dashboardExport(backend, record, selected, String(body.format), this.env, false, { controls: { controlValues: body.controlValues }, exportKind: body.exportKind as string | undefined, features });
          reply = { status: 200, body: null, version: selected, ...artifact };
        }
        await backend.analyses.check(stamp);
        if (change) await backend.change(id, change, stamp, prepare);
        if (change?.kind === 'share' && change.role) this.analytics.track(scope, { name: 'dashboard_shared' });
      }
      prepare(); await reservation?.commit();
      if (dataVersion) dashboardVersion(await backend.get(id), dataVersion);
      await authorize(id, change?.kind === 'delete', access);
      if (dataVersion && !reply!.bytes && this.protocol.publishData) {
        if (reply!.version !== undefined) response.setHeader('ETag', `"${reply!.version}"`);
        await this.protocol.publishData(request, response, reply!.status, reply!.body, () => backend.analyses.check(stamp));
      } else {
        // Access to the definition can survive an input revocation during
        // receipt commit or the last dashboard lookup. Check before sending bytes.
        if (dataVersion) await backend.analyses.check(stamp);
        this.send(response, reply!);
      }
      } finally { await reservation?.release(); }
    });
    if (key === undefined) await execute(); else await this.serial(`retry:${key}`, execute);
  }
}
