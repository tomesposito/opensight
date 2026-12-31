import type { VerifiedAnswerStore } from './verified-answer-store.js';
import { executeBenchmarkQuestion } from './benchmark-runner.js';
import type { BenchmarkStore } from './benchmark-store.js';
import type { BenchmarkDataset } from './benchmark-model.js';
import type { RetryCommit } from './retry-store.js';
import { migrationAnswer } from './o-migration.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { hasCapability, type MetricDataset, type UploadType } from '@opensight/query-engine';
import { method, send } from './automation-routes.js';
import { readBody, validateQuery } from './query.js';
import { record, id } from './schedule.js';
import { AIError } from './ai-providers.js';
import { HostedAISettings, type HostedAIOptions } from './hosted-ai-settings.js';
import { askQuestionBody, generateAnswer, planAnswer, reviseAnswer, type GenerativeSchemaSource } from './o-generative.js';
import { HostedDashboards } from './hosted-dashboards.js';
import { HostedAnalyses } from './hosted-analyses.js';
import { dashboardVersion } from './dashboard-model.js';
import { dashboardQuestion } from './metric-consumption.js';
import { boundColumns } from './source-schema.js';
import type { HostedDataRoutes } from './hosted-data-routes.js';
import type { Revisions, TenantContext } from './metadata.js';
import { HostedAIReceipts } from './hosted-ai-receipts.js';
import { checksum } from './metadata-operator.js';
import { identifier } from './metadata-resources.js';
import { MetadataError } from './metadata-db.js';
import type { AiMeter } from './ai-settings.js';

function columns(input: readonly { name: string; type: string }[]) {
  return boundColumns(input.map(c => {
    if (!['STRING', 'INTEGER', 'DECIMAL', 'DATETIME', 'BOOLEAN'].includes(c.type)) throw new AIError(422, 'UNRESOLVED_BINDING', 'Dataset column type is unresolved');
    return { name: c.name, type: c.type as UploadType };
  }));
}
export class HostedAI {
  readonly settings: HostedAISettings;
  constructor(private readonly routes: HostedDataRoutes, encryptionKey: string, env: NodeJS.ProcessEnv, meter?: AiMeter, options?: HostedAIOptions, private readonly receipts?: HostedAIReceipts) {
    this.settings = new HostedAISettings(routes.data.sources.metadata, encryptionKey, env, meter, options);
  }
  private get metadata() { return this.routes.data.sources.metadata; }
  private async require(context: TenantContext, capability: 'ai' | 'build' | 'admin') {
    const user = await this.metadata.get(context, { kind: 'user', id: context.userId });
    if (!hasCapability(user.body.role, capability)) throw new AIError(403, `SECURITY_${capability.toUpperCase()}_REQUIRED`, `${capability} capability required`);
  }
  private async dataset(context: TenantContext, datasetId: string): Promise<MetricDataset> {
    const prepared = (await this.metadata.list(context, 'prepared-dataset')).some(r => r.id === datasetId && r.ownerId === context.userId);
    return prepared ? { kind: 'prepared-dataset', id: datasetId, ownerId: context.userId } : { kind: 'dataset', id: datasetId };
  }
  private async source(context: TenantContext, body: Record<string, unknown>, recheck: () => Promise<void>, stamp: Revisions): Promise<GenerativeSchemaSource & Partial<BenchmarkDataset>> {
    await this.require(context, 'ai');
    if (body.dashboardId !== undefined) {
      const dashboard = new HostedDashboards(this.routes, context, recheck), dashboardId = id(body.dashboardId, '$.dashboardId');
      const version = dashboardVersion(await dashboard.get(dashboardId)), binding = Object.values(version.datasetBindings);
      if (binding.length !== 1 || body.datasetId !== undefined && body.datasetId !== binding[0]!.id) throw new AIError(403, 'SECURITY_DATASET_SCOPE', 'Dashboard has no resolved dataset in this scope');
      const ref = binding[0]!;
      const dataset = { kind: ref.kind, id: ref.id, ...(ref.kind === 'prepared-dataset' ? { ownerId: version.bindingOwnerId } : {}) };
      return {
        verifiedAnswers: () => this.metadata.verifiedAnswerTransaction(context, dataset, stamp, false, s => s.all()),
        securitySchema: async () => { const schema = await dashboard.questionSchema(version); return { columns: columns(schema.columns), deniedColumns: schema.deniedColumns ?? [], datasetId: binding[0]!.id }; },
        metricLookup: () => dashboard.metricVocabulary(version),
        execute: async query => { const { bindings: _bindings, ...result } = await dashboard.query(version, dashboardQuestion(query, version), 'query'); return result; },
      };
    }
    await this.require(context, 'build');
    // A builder explicitly names its dataset. Legacy clients retain their sales binding.
    const datasetId = body.datasetId === undefined ? 'sales' : id(body.datasetId, '$.datasetId');
    const ref = await this.dataset(context, datasetId);
    const analyses = new HostedAnalyses(this.routes, context, recheck);
    return {
      datasetKind: ref.kind, datasetId,
      verifiedAnswers: () => this.metadata.verifiedAnswerTransaction(context, ref, stamp, false, s => s.all()),
      securitySchema: async () => { const schema = (await analyses.resolve({ data: { kind: ref.kind, id: ref.id } })).get('data')!; return { columns: columns(schema.columns), deniedColumns: schema.deniedColumns ?? [], datasetId }; },
      metricLookup: () => this.metadata.metricVocabulary(context, ref),
      execute: async query => {
        if (ref.kind === 'prepared-dataset') return this.routes.prep.execute(context, datasetId, 'query', query);
        // Use the dashboard visual path for legacy dataset policy intersections as well.
        const schema = await analyses.resolve({ data: { kind: 'dataset', id: datasetId } });
        if (!schema.has('data')) throw new AIError(403, 'SECURITY_DATASET_SCOPE', 'Dataset is unresolved');
        const { interactiveRequest } = await import('@opensight/query-engine');
        const dataSetArn = `urn:opensight:dataset:${datasetId}`;
        const wire = interactiveRequest(query, { dataSet: { DataSet: { Arn: dataSetArn } }, dataSource: {}, localData: {} }).analysis as { Definition: Record<string, unknown> };
        const { convertDefinition } = await import('@opensight/web/analysis');
        const v = { version: 1, publishedAt: '', publishedBy: context.userId, name: datasetId, definition: convertDefinition(wire.Definition), wireDefinition: wire.Definition, datasetBindings: { sales_data: { kind: 'dataset' as const, id: datasetId } }, bindingOwnerId: context.userId, sourceAnalysisId: '', errors: [] };
        const { bindings: _bindings, ...result } = await new HostedDashboards(this.routes, context, recheck).query(v, wire.Definition, 'query'); return result;
      },
    };
  }
  /** Registry management requires direct access to the dataset. Dashboard
   * permissions and AI provider configuration confer no authoring rights. */
  async verifiedAnswers(context: TenantContext, datasetId: string, write: boolean, recheck: () => Promise<void>) {
    await recheck();
    const stamp = await this.metadata.revisions(context);
    if (write) await this.require(context, 'build');
    const dataset = await this.dataset(context, datasetId);
    await new HostedAnalyses(this.routes, context, recheck).resolve({ data: { kind: dataset.kind, id: dataset.id } });
    const check = async () => {
      await recheck();
      await this.routes.data.publication(context, stamp);
      if (this.routes.data.signal(context)?.aborted) throw new MetadataError('EXECUTION_CANCELLED', 409);
    };
    await check();
    const transaction = async <T>(work: (store: VerifiedAnswerStore) => T, receipt?: (result: T) => RetryCommit | undefined) => {
      await check();
      return this.metadata.verifiedAnswerTransaction(context, dataset, stamp, write, work, receipt);
    };
    return { dataset, stamp, check, transaction };
  }
  /** Benchmarks are dataset questions. Never accept dashboard privileges,
   * a caller-selected owner, or a previously resolved dataset from the wire. */
  async benchmarks(context: TenantContext, datasetId: string, recheck: () => Promise<void>) {
    await recheck();
    const stamp = await this.metadata.revisions(context);
    const source = await this.source(context, { datasetId }, recheck, stamp);
    if (!source.datasetKind || source.datasetId !== datasetId) throw new MetadataError('SECURITY_DATASET_SCOPE', 403);
    // Pin the first lookup for this run only. Listing sets or reading history
    // needs no registry read, and each question still checks current access.
    const loadAnswers = source.verifiedAnswers;
    if (loadAnswers) {
      let snapshot: ReturnType<typeof loadAnswers> | undefined;
      source.verifiedAnswers = async () => {
        snapshot ??= loadAnswers();
        return structuredClone(await snapshot);
      };
    }
    const dataset = { datasetId, datasetKind: source.datasetKind };
    const checkCancelled = () => { if (this.routes.data.signal(context)?.aborted) throw new MetadataError('EXECUTION_CANCELLED', 409); };
    const check = async () => {
      await recheck();
      await this.routes.data.publication(context, stamp);
      checkCancelled();
    };
    await source.securitySchema();
    await check();
    const transaction = async <T>(write: boolean, work: (store: BenchmarkStore) => Promise<T>, receipt?: (result: T) => RetryCommit | undefined) => {
      await check();
      return this.metadata.benchmarkTransaction(context, dataset, stamp, write, work, receipt);
    };
    const execute = (question: string) => executeBenchmarkQuestion(question, source,
      async input => { await check(); return this.settings.complete(context, input); }, check,
      count => this.routes.data.analytics.track(context, { name: 'ask_o_asked', props: { count } }), checkCancelled);
    return { transaction, check, stamp, dataset, execute, configuration: () => this.settings.configurationIdentity(context) };
  }
  async route(request: IncomingMessage, response: ServerResponse, path: string, context: TenantContext, recheck: () => Promise<void>): Promise<boolean> {
    const admin = /^\/api\/admin\/ai(?:\/(key|test))?$/.exec(path);
    if (admin) {
      await this.require(context, 'admin');
      const action = admin[1], verb = method(request, response, action ? ['POST'] : ['GET', 'POST']);
      if (verb === 'GET') { const result = await this.settings.summary(context); await recheck(); send(response, 200, result); return true; }
      const body = await readBody(request); await recheck(); await this.require(context, 'admin');
      if (action === 'test') {
        record(body, []); await this.settings.complete(context, { system: 'Reply with OK only.', prompt: 'Connection test', maxTokens: 32 }, true);
        await recheck(); await this.require(context, 'admin'); send(response, 200, { ok: true }); return true;
      }
      if (action === 'key') await this.settings.saveKey(context, body); else await this.settings.save(context, body);
      await recheck(); await this.require(context, 'admin');
      send(response, 200, await this.settings.summary(context)); return true;
    }
    if (!['/api/o/status', '/api/o/generate', '/api/o/calculation', '/api/o/query', '/api/o/plan', '/api/o/revise'].includes(path)) return false;
    await this.require(context, 'ai');
    if (path === '/api/o/status') { method(request, response, ['GET']); const result = await this.settings.status(context); await recheck(); send(response, 200, result); return true; }
    method(request, response, ['POST']);
    const calculation = path === '/api/o/calculation', query = path === '/api/o/query';
    if (calculation) await this.require(context, 'build');
    const body = record(await readBody(request), query ? ['dashboardId', 'datasetId', 'query'] : ['question', 'dashboardId', 'datasetId', 'calculatedFields', ...(path === '/api/o/revise' ? ['currentQuestion'] : [])]);
    await this.answer(request, response, path, body, context, recheck);
    return true;
  }
  async ask(request: IncomingMessage, response: ServerResponse, context: TenantContext, recheck: () => Promise<void>): Promise<void> {
    await this.require(context, 'ai'); await this.require(context, 'build');
    const body = askQuestionBody(await readBody(request));
    if (body.migration !== undefined) {
      const stamp = await this.metadata.revisions(context);
      const answer = await migrationAnswer(body.migration, this.metadata, context);
      await recheck(); await this.require(context, 'ai'); await this.require(context, 'build');
      await this.metadata.assertRevisions(context, stamp);
      // Standard interpreter guidance has no provider call or managed credit.
      // Generative answer delivery, spend caps and retry charging remain unchanged.
      send(response, 200, answer); return;
    }
    await this.answer(request, response, '/api/o/generate', body, context, recheck);
  }
  private async answer(request: IncomingMessage, response: ServerResponse, path: string, body: Record<string, unknown>, context: TenantContext, recheck: () => Promise<void>): Promise<void> {
    const calculation = path === '/api/o/calculation', query = path === '/api/o/query';
    const stamp = await this.metadata.revisions(context), source = await this.source(context, body, recheck, stamp);
    const check = async () => { await recheck(); await this.require(context, 'ai'); if (calculation) await this.require(context, 'build'); await this.metadata.assertRevisions(context, stamp); await this.source(context, body, recheck, stamp); };
    if (query) {
      const result = await source.execute(validateQuery(body.query)); await check();
      const output = await this.routes.output(request, context, 200, result, check); send(response, output.status, output.body);
    } else {
      const answer = path === '/api/o/plan' ? planAnswer : path === '/api/o/revise' ? reviseAnswer : (body: Record<string, unknown>, ...args: Parameters<typeof planAnswer> extends [unknown, ...infer Rest] ? Rest : never) => generateAnswer(body, calculation, ...args);
      const rawKey = request.headers['idempotency-key'], key = rawKey === undefined ? undefined : identifier(rawKey);
      const checkCancelled = () => { if (this.routes.data.signal(context)?.aborted) throw new MetadataError('EXECUTION_CANCELLED', 409); };
      const generate = (receipt?: Parameters<typeof planAnswer>[6]) => answer(body, source, input => this.settings.complete(context, input), check,
        (count = 1) => this.routes.data.analytics.track(context, { name: 'ask_o_asked', props: { count } }), checkCancelled, receipt);
      const result = key === undefined || !this.receipts ? await generate() : await this.receipts.run(context, path, key, checksum({ path, body }), async attempt => {
        if (attempt.receipt) {
          await check();
          // The saved schema authority must still hold, including CLS/metric
          // changes since creation that a new request's revision stamp cannot see.
          await this.metadata.assertRevisions(context, attempt.receipt.revisions);
          await source.securitySchema();
          if (attempt.receipt.state === 'pending') {
            await attempt.beforeCommit();
            checkCancelled();
            await this.settings.commitReceipt(context, attempt.receipt.chargedCount, attempt.receipt.managed);
            await attempt.committed();
          }
          checkCancelled();
          response.setHeader('Idempotent-Replayed', 'true');
          return attempt.receipt.answer;
        }
        return generate({ pending: (value, count, completion) => attempt.pending(value, count, completion.managed === true, stamp), committed: () => attempt.committed() });
      });
      send(response, 200, result);
    }
  }
}
