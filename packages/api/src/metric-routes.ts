import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { MetricDataset } from '@opensight/query-engine';
import { expressionFieldNames, hasFieldNamePII } from './ai-guard.js';
import { AssetCatalog, assetFail, type AssetBackend } from './asset-model.js';
import { MetricCatalog, guardMetricDefinitions as guardDefinitions, guardMetricHistory as guardHistory, guardMetricView as guardView, metricDataset, metricRecord, metricView as view, type MetricSchema } from './metric-model.js';
import { identifier, object } from './metadata-resources.js';
import { method, send } from './automation-routes.js';
import { readBody } from './query.js';
import { RetryStore, type RetryAdapter } from './retry-store.js';
import type { AnalysisProtocol } from './analysis-routes.js';
export interface MetricBackend extends AssetBackend { metricSchema?(dataset: MetricDataset): Promise<MetricSchema> }
interface Reply { status: number; body: unknown; version?: number }
interface Receipt { fingerprint: string; reply: Reply; id: string }
/** The field-name egress guards (#370/#381) and the metric wire view live in
 * metric-model.ts, shared with the targeted hosted reads (#390). */
export class MetricRoutes {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private readonly protocol: AnalysisProtocol, private readonly receipts: RetryAdapter = new RetryStore({ periodicPrune: false })) {}
  matches(path: string) { return path === '/api/v1/metric-datasets' || /^\/api\/v1\/metrics(?:\/|$)/.test(path) || /^\/api\/v1\/datasets\/[^/]+\/metrics$/.test(path); }
  async route(request: IncomingMessage, response: ServerResponse, path: string, backend: MetricBackend) {
    if (path === '/api/v1/metric-datasets') {
      method(request, response, ['GET']);
      if (backend.metricDiscovery) {
        // #390 targeted read: the store resolves descriptors for every dataset
        // but schema/calculations only for this page, never loading unrelated
        // asset bodies. The #370 field-name PII guards still run here, per
        // item; a guard that itself fails on a malformed stored calculation
        // fails that item closed, exactly as the catalog path's per-item catch.
        const discovery = await backend.metricDiscovery(() => this.protocol.paging(request));
        const items = discovery.items.map(d => {
          const descriptor = { dataset: d.dataset, name: d.name, canPublish: d.canPublish, owned: d.owned };
          if ('errorCode' in d && !('columns' in d)) return { ...descriptor, columns: [] as { name: string; type: string }[], errorCode: d.errorCode };
          try {
            if (hasFieldNamePII(d.columns)) return { ...d, columns: [], calculations: [], errorCode: 'AI_FIELD_NAME_PII' };
            if (hasFieldNamePII(d.calculations.flatMap(calc => [{ name: calc.name }, ...expressionFieldNames(calc.expression).map(name => ({ name })), ...(calc.definition ? expressionFieldNames(calc.definition.expression).map(name => ({ name })) : [])]))) return { ...d, columns: [], calculations: [], errorCode: 'AI_FIELD_NAME_PII' };
          } catch (error) { return { ...descriptor, columns: [] as { name: string; type: string }[], errorCode: error && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : 'METRIC_SCHEMA_UNAVAILABLE' }; }
          return d;
        });
        send(response, 200, { items, nextCursor: discovery.offset + items.length < discovery.total ? Buffer.from(JSON.stringify({ offset: discovery.offset + items.length })).toString('base64') : null });
        return;
      }
      const all = await backend.transaction(false, a => {
        a.build(); const c = new MetricCatalog(a);
        return a.resources.filter(r => r.kind === 'dataset' || r.kind === 'prepared-dataset').map(r => {
          const dataset = metricDataset({ kind: r.kind, id: r.id, ...(r.ownerId ? { ownerId: r.ownerId } : {}) });
          const wire = object(r.body.definition ?? r.body.resource), name = r.kind === 'dataset' ? object(wire.DataSet ?? wire).Name : wire.name;
          return { dataset, name: String(name ?? r.id), canPublish: c.canPublish(dataset), owned: r.ownerId === a.scope.userId };
        }).sort((a,b) => a.name.localeCompare(b.name) || JSON.stringify(a.dataset).localeCompare(JSON.stringify(b.dataset)));
      });
      const { offset, limit } = this.protocol.paging(request);
      const items = await Promise.all(all.slice(offset, offset + limit).map(async d => {
        try {
          const schema = backend.metricSchema ? await backend.metricSchema(d.dataset) : await backend.transaction(false, a => new MetricCatalog(a).schema(d.dataset));
          // Field-name egress guard (#370): this discovery item returns the
          // schema columns and calculation names verbatim; a PII-shaped name
          // fails the item closed instead of reaching a model host.
          if (hasFieldNamePII(schema.columns)) return { ...d, columns: [], calculations: [], errorCode: 'AI_FIELD_NAME_PII' };
          const calculations = await backend.transaction(false, a => { const c = new MetricCatalog(a); return c.calculations(d.dataset).map(calc => { try { return { ...calc, definition: c.promotionDefinition(d.dataset, calc.id, schema) }; } catch (e) { return { ...calc, errorCode: e && typeof e === 'object' && 'code' in e ? String(e.code) : 'METRIC_INVALID_EXPRESSION' }; } }); });
          if (hasFieldNamePII(calculations.flatMap(calc => [{ name: calc.name }, ...expressionFieldNames(calc.expression).map(name => ({ name })), ...('definition' in calc && calc.definition ? expressionFieldNames(calc.definition.expression).map(name => ({ name })) : [])]))) return { ...d, columns: [], calculations: [], errorCode: 'AI_FIELD_NAME_PII' };
          return { ...d, columns: schema.columns, calculations };
        }
        catch (error) { return { ...d, columns: [], errorCode: error && typeof error === 'object' && 'code' in error ? String(error.code) : 'METRIC_SCHEMA_UNAVAILABLE' }; }
      }));
      send(response, 200, { items, nextCursor: offset + items.length < all.length ? Buffer.from(JSON.stringify({ offset: offset + items.length })).toString('base64') : null }); return;
    }
    const scoped = /^\/api\/v1\/datasets\/([A-Za-z0-9_-]{1,512})\/metrics$/.exec(path);
    const match = /^\/api\/v1\/metrics(?:\/([A-Za-z0-9_-]{1,512})(?:\/(publish|versions|export))?)?$/.exec(path);
    if (!scoped && !match) assetFail('RESOURCE_NOT_FOUND', 404);
    const promotion = path === '/api/v1/metrics/promote-calc' && request.method === 'POST';
    const id = promotion ? undefined : match?.[1], action = match?.[2], list = !!scoped || !id;
    const verb = method(request, response, scoped || action === 'versions' || action === 'export' ? ['GET'] : promotion ? ['POST'] : list ? ['GET', 'POST'] : action === 'publish' ? ['POST'] : ['GET', 'PUT']);
    const read = verb === 'GET', raw = read ? {} : object(await readBody(request), action === 'publish' ? [] : promotion ? ['id', 'dataset', 'calculationId', 'definition'] : list ? ['id', 'dataset', 'definition'] : ['definition']);
    const expected = !read && !list ? this.protocol.ifMatch(request) : undefined;
    const keyHeader = request.headers['idempotency-key']; if (Array.isArray(keyHeader)) assetFail('INVALID_HEADER');
    const key = !read && keyHeader ? JSON.stringify(['metric', backend.scope, verb, path, identifier(keyHeader)]) : undefined;
    const fingerprint = createHash('sha256').update(JSON.stringify([raw, expected])).digest('hex');
    const page = (items: unknown[]) => { const { offset, limit } = this.protocol.paging(request); return { items: items.slice(offset, offset + limit), nextCursor: offset + limit < items.length ? Buffer.from(JSON.stringify({ offset: offset + limit })).toString('base64') : null }; };
    if (read && list && backend.metricList) {
      // #390 targeted read: the store loads only metric and dataset rows and
      // builds views (with their #370 guards) for this page alone.
      const header = request.headers['metric-dataset'];
      if (Array.isArray(header)) assetFail('INVALID_HEADER');
      let filter: MetricDataset | undefined;
      if (scoped) {
        if (header) { try { filter = metricDataset(JSON.parse(header)); } catch { assetFail('METRIC_INVALID_DATASET'); } if (filter!.id !== scoped[1]) assetFail('METRIC_INVALID_DATASET'); }
        else filter = { kind: 'prepared-dataset', id: scoped[1]!, ownerId: backend.scope.userId };
      }
      const result = await backend.metricList(filter, () => this.protocol.paging(request));
      send(response, 200, { items: result.items, nextCursor: result.offset + result.items.length < result.total ? Buffer.from(JSON.stringify({ offset: result.offset + result.items.length })).toString('base64') : null, ...(filter ? { canCreate: result.canCreate, canPublish: result.canPublish } : {}) });
      return;
    }
    const run = async () => {
      const old = key ? await this.receipts.get<Receipt>(key) : undefined;
      if (old) {
        await backend.transaction(false, a => { const c = new MetricCatalog(a), r = c.get(old.id); a.build(); if (action === 'publish' ? !c.canPublish(metricRecord(r).dataset) : !c.canEdit(r)) assetFail('METRIC_EDIT_FORBIDDEN', 403); });
        if (old.fingerprint !== fingerprint) assetFail('IDEMPOTENCY_CONFLICT', 409);
        response.setHeader('Idempotent-Replayed', 'true'); this.send(response, old.reply); return;
      }
      const ref = !read ? list ? metricDataset(raw.dataset) : await backend.transaction(false, a => metricRecord(new MetricCatalog(a).get(id!)).dataset) : undefined;
      const snapshot = ref ? await backend.transaction(false, a => structuredClone(new MetricCatalog(a).dataset(ref))) : undefined;
      let schema: MetricSchema | undefined;
      if (ref) schema = backend.metricSchema ? await backend.metricSchema(ref) : await backend.transaction(false, a => new MetricCatalog(a).schema(ref));
      const reservation = key ? await this.receipts.reserve<Receipt>(backend.scope.tenantId, key) : undefined;
      const resultId = id ?? (!read ? identifier(raw.id) : '');
      const prepare = (reply: Reply) => { reservation?.prepare({ fingerprint, reply, id: resultId }); return reservation ?? {}; };
      try {
        const reply = await backend.transaction(!read, a => {
          const c = new MetricCatalog(a);
          if (snapshot && JSON.stringify(c.dataset(ref!)) !== JSON.stringify(snapshot)) assetFail('METRIC_DATASET_REVISED', 409);
          // Hosted schema and definition commit share one catalog snapshot, including
          // nested prepared datasets and sources that may change independently.
          if (ref && !backend.metricSchema) schema = c.schema(ref);
          if (read && list) {
            // Dataset header distinguishes legacy/prepared and same-id owners. Never infer by field names.
            const header = request.headers['metric-dataset'];
            if (Array.isArray(header)) assetFail('INVALID_HEADER');
            let filter: MetricDataset | undefined;
            if (scoped) {
              if (header) { try { filter = metricDataset(JSON.parse(header)); } catch { assetFail('METRIC_INVALID_DATASET'); } if (filter!.id !== scoped[1]) assetFail('METRIC_INVALID_DATASET'); }
              else filter = { kind: 'prepared-dataset', id: scoped[1]!, ownerId: backend.scope.userId };
            }
            // Guard only the page being returned: a sensitive definition on
            // another page must not block a clean page it is not part of.
            const records = c.list(filter).sort((a,b) => a.id.localeCompare(b.id));
            const { offset, limit } = this.protocol.paging(request);
            const slice = records.slice(offset, offset + limit);
            for (const r of slice) guardView(c, r);
            return { status: 200, body: { items: slice.map(r => view(c, r)), nextCursor: offset + limit < records.length ? Buffer.from(JSON.stringify({ offset: offset + limit })).toString('base64') : null, ...(filter ? { canCreate: ['administrator', 'author', 'author_ai'].includes(String(a.user().body.role)), canPublish: c.canPublish(filter) } : {}) } };
          }
          if (read) {
            const r = c.get(id!);
            if (action) {
              if (!c.canEdit(r)) assetFail('METRIC_HISTORY_FORBIDDEN', 403);
              if (action === 'versions') {
                // The versions response carries definitions only (no
                // provenance), and only for the page being returned.
                const { offset, limit } = this.protocol.paging(request);
                guardDefinitions(metricRecord(r).versions.slice(offset, offset + limit).map(v => v.definition));
                return { status: 200, version: r.version, body: page(metricRecord(r).versions) };
              }
              guardHistory(r);
              return { status: 200, version: r.version, body: { resourceType: 'governed-metric', schemaVersion: 1, id: r.id, version: r.version, ...structuredClone(metricRecord(r)) } };
            }
            guardView(c, r);
            return { status: 200, version: r.version, body: view(c,r) };
          }
          if (promotion && typeof raw.calculationId !== 'string') assetFail('METRIC_CALCULATION_NOT_FOUND', 404);
          const r = promotion ? c.promote(resultId, ref!, raw.calculationId as string, raw.definition, schema!) : list ? c.create(resultId, ref!, raw.definition, schema!) : action === 'publish' ? c.publish(id!, expected!, schema!) : c.edit(id!, expected!, raw.definition, schema!);
          return { status: list ? 201 : 200, version: r.version, body: view(c,r) };
        }, prepare);
        prepare(reply); await reservation?.commit(); this.send(response, reply);
      } finally { await reservation?.release(); }
    };
    if (read) await run(); else { const pending = this.tail.then(run); this.tail = pending.catch(() => {}); await pending; }
  }
  private send(response: ServerResponse, reply: Reply) { if (reply.version) response.setHeader('ETag', `"${reply.version}"`); send(response, reply.status, reply.body); }
}
