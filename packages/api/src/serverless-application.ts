import { WarehouseSources } from './source-warehouse.js';
import { hostedS3Settings } from './source-s3-config.js';
import type { IncomingMessage } from 'node:http';
import { mcpResultBytes, mcpResultSizeError } from './mcp/results.js';
import { HostedAIReceipts } from './hosted-ai-receipts.js';
import { HostedAI } from './hosted-ai.js';
import type { AiMeter } from './ai-settings.js';
import { unsubscribePath } from './digest-routes.js';
import { disabledAnalytics } from './analytics.js';
import { createBuiltinHostedServer, type HostedInvocationAdapters } from './hosted-server.js';
import { MetadataError, type Database } from './metadata-db.js';
import { TenantMetadata, type TenantContext } from './metadata.js';
import { TenantBudgets } from './budgets.js';
import { HostedUsage, entitlementConfig } from './hosted-usage.js';
import { InvocationScope } from './runtime-scope.js';
import { InvocationAws } from './runtime-aws.js';
import type { InvocationDatabases } from './runtime-postgres.js';
import { deploymentId } from './runtime-startup.js';
import { hostedConfig } from './hosted-config.js';
import { sourceEndpoints } from './source-schema.js';
import { HostedSources } from './hosted-sources.js';
import { EmbedSources } from './embed-sources.js';
import { HostedData } from './hosted-data.js';
import { HostedDataRoutes } from './hosted-data-routes.js';
import { EmbedContent } from './embed-content.js';
import { fullAppMethods } from './embed-app-profile.js';
import { DurableCoordinator } from './coordination.js';
import { ManifestStore } from './manifests.js';
import { ArtifactTransfer } from './artifact-transfer.js';
import { SourceArtifacts } from './source-artifacts.js';
import { ObjectLedger } from './object-ledger.js';
import { DurableDispatch } from './dispatch.js';
import { AwsDispatch } from './dispatch-aws.js';
import { UploadObjects } from './upload-objects.js';
import { DurableUploads } from './durable-uploads.js';
import { DurableUploadRoutes } from './upload-routes.js';
import { ServerlessWork } from './serverless-work.js';
import type { HostedAuth } from './hosted-auth.js';
import { ResultObjects } from './result-objects.js';
import { DurableResults, type ResultReader } from './durable-results.js';
import { method, send } from './automation-routes.js';
import { JobStore } from './job-store.js';
import { serverlessMail } from './serverless-mail.js';
import { DurableV1 } from './v1-durable.js';
import { serverlessV1Methods } from './v1-route-contract.js';
import { DurableInvitations } from './durable-invitations.js';

export function serverlessTransport(aws: InvocationAws, env: NodeJS.ProcessEnv): AwsDispatch {
  const required = (key: string) => { const value = env[key]; if (!value) throw new MetadataError('DISPATCH_CONFIG_INVALID', 503); return value; };
  return new AwsDispatch(aws, { deployment: deploymentId(env), workQueueUrl: required('OPENSIGHT_WORK_QUEUE_URL'), workQueueArn: required('OPENSIGHT_WORK_QUEUE_ARN'),
    recoveryQueueUrl: required('OPENSIGHT_RECOVERY_QUEUE_URL'), recoveryQueueArn: required('OPENSIGHT_RECOVERY_QUEUE_ARN'),
    schedulerGroup: required('OPENSIGHT_SCHEDULER_GROUP'), schedulerRoleArn: required('OPENSIGHT_SCHEDULER_ROLE_ARN'), schedulerDlqArn: required('OPENSIGHT_SCHEDULER_DLQ_ARN') });
}
export async function serverlessUsage(database: Database, deployment: string): Promise<HostedUsage> {
  const config = await database.transaction(async c => {
    const row = (await c.query('SELECT entitlements FROM sr_limits WHERE deployment = ?', [deployment]))[0];
    if (!row) throw new MetadataError('COORDINATION_SCHEMA_REQUIRED', 503);
    return entitlementConfig(String(row.entitlements));
  });
  return new HostedUsage(database, config, Date.now, deployment);
}
/** Literal supported data routes. Legacy base64 uploads remain gated. */
export function serverlessDataPath(raw: string): boolean {
  const path = raw.replace(/^\/api\/namespaces\/[A-Za-z0-9_-]+\//, '/api/');
  if (fullAppMethods(path).length) return true;
  if (/^\/api\/connectors\/(?:postgresql|mysql|mariadb|redshift-manual|snowflake|athena)\/browse$/.test(path)) return true;
  return /^\/api\/(?:o\/(?:status|generate|calculation|query|plan|revise)|admin\/ai(?:\/(?:key|test))?)$/.test(path) || !!unsubscribePath(path) || !!serverlessV1Methods(path) || path === '/api/admin/analytics' || /^\/api\/(?:session|namespaces|users|groups|connectors|sources|prep-sources|prep-datasets)$/.test(path)
    || /^\/api\/(?:automation-status|job-recipients|jobs(?:\/[A-Za-z0-9_-]{1,512}(?:\/(?:runs|deliveries))?)?)$/.test(path)
    || /^\/api\/sources\/[A-Za-z0-9_-]+(?:\/(?:bind|rotate|dismiss|preview|rows|output|query|refresh|policy))?$/.test(path)
    || /^\/api\/(?:ai\/sources(?:\/[A-Za-z0-9_-]+\/schema)?|prep-datasets\/import)$/.test(path)
    || /^\/api\/(?:uploads\/reservations(?:\/[A-Za-z0-9_-]+(?:\/complete)?)?|operations\/[A-Za-z0-9_-]+(?:\/result\/(?:0|[1-9]\d{0,5}))?)$/.test(path)
    || /^\/api\/datasets\/[A-Za-z0-9_-]+\/(?:prep(?:\/(?:preview|join-diagnostics))?|execution|refresh|rows|query|share|permissions|embed)$/.test(path)
    || /^\/api\/embedding\/(?:config|sessions(?:\/[A-Za-z0-9_-]+(?:\/renew)?)?|GenerateEmbedUrlForRegisteredUser|GenerateEmbedUrlForAnonymousUser)$/.test(path)
    || /^\/api\/embed\/sessions\/[A-Za-z0-9_-]+\/(?:redeem|status|content|question|analysis|save|bookmarks(?:\/[A-Za-z0-9_-]{1,512})?)$/.test(path)
    || /^\/embed\/sessions\/[A-Za-z0-9_-]+(?:\/assets\/(?:[A-Za-z0-9_-]{1,512}|[A-Za-z0-9_-]{43}\/[A-Za-z0-9_-]+\.(?:js|css)))?$/.test(path);
}
/** Keep unsupported MCP results inline as named failures, before any chunk storage. */
export function serverlessResultPublisher(results: Pick<DurableResults, 'publish'>, authority: (request: IncomingMessage) => Promise<ResultReader>) {
  return async (request: IncomingMessage, context: TenantContext, status: number, body: unknown, recheck: () => Promise<void>) => {
    if (Buffer.byteLength(JSON.stringify(body)) <= mcpResultBytes) return { status, body };
    const reader = await authority(request);
    await recheck();
    if (request.headers.authorization?.startsWith('Bearer mcp_a_')) throw new MetadataError(mcpResultSizeError.errorCode, 413, mcpResultSizeError.message);
    return results.publish(context, body, reader, recheck);
  };
}
export function serverlessAdapters(database: Database, metadata: TenantMetadata, budgets: TenantBudgets, aws: InvocationAws,
  env: NodeJS.ProcessEnv, auth?: HostedAuth, analytics = disabledAnalytics, aiMeter?: AiMeter): HostedInvocationAdapters {
  const deployment = deploymentId(env), config = hostedConfig(env), bucket = env.OPENSIGHT_ARTIFACT_BUCKET;
  if (!bucket) throw new MetadataError('ARTIFACT_CONFIG_INVALID', 503);
  const dialect = database.dialect ?? 'postgres';
  const coordinator = new DurableCoordinator(database, metadata, deployment, dialect), manifests = new ManifestStore(coordinator, dialect);
  const transfer = new ArtifactTransfer(aws, { bucket, prefix: 'artifacts/v1' }), ledger = new ObjectLedger(metadata, deployment);
  const dispatch = new DurableDispatch(database, metadata, deployment, serverlessTransport(aws, env), dialect);
  const jobs = new JobStore(database, metadata, () => new Date(), dispatch);
  const work = new ServerlessWork(coordinator, manifests, dispatch, ledger, transfer, budgets, aws.scope, () => aws.close());
  const sourceArtifacts = new SourceArtifacts(coordinator, context => work.attempt(context), transfer, budgets);
  const sources = new HostedSources(metadata, config.encryptionKey.toString('base64'), sourceEndpoints(env), Date.now, sourceArtifacts.read, hostedS3Settings(env), new WarehouseSources(env));
  const embedSources = new EmbedSources(metadata, config.encryptionKey.toString('base64'), sourceEndpoints(env), Date.now, sourceArtifacts.read, hostedS3Settings(env), new WarehouseSources(env));
  const results = new DurableResults(database, metadata, dispatch, ledger, new ResultObjects(aws, bucket), work, budgets);
  const authority = (request: Parameters<HostedAuth['resultSession']>[0]) => {
    if (!auth) throw new MetadataError('RESULT_SESSION_REQUIRED', 503); return auth.resultSession(request);
  };
  const data = new HostedDataRoutes(new HostedData(sources, undefined, budgets, work.cache, work, analytics), jobs, serverlessResultPublisher(results, authority));
  const embedContent = new EmbedContent(new HostedData(embedSources, undefined, budgets, work.cache, work, analytics), data.prep);
  const uploadService = new DurableUploads(metadata, dispatch, ledger, new UploadObjects(aws, bucket)), uploads = new DurableUploadRoutes(uploadService);
  const ai = new HostedAI(data, config.encryptionKey.toString('base64'), env, aiMeter, undefined, new HostedAIReceipts(database));
  return { data, ai, embedContent, jobs, mail: serverlessMail(aws, env), allows: serverlessDataPath, capabilities: { directUploads: { version: 1, maxBytes: 8 * 1024 * 1024 }, resultChunks: { version: 1, maxBytes: 1024 * 1024, maxResultBytes: budgets.config.node.resultBytes }, controlJsonBytes: 1024 * 1024 },
    v1: context => new DurableV1(database, metadata, context, deployment, env, dialect),
    invitations: new DurableInvitations(dispatch, metadata, config, serverlessMail(aws, env)),
    resultMaxBytes: budgets.config.node.resultBytes,
    idleReconnect: true,
    embedResult: (context, session, body, recheck) => results.publish(context, body, { kind: 'embed', id: session.id, expiresAt: session.expiresAt }, recheck),
    embedOperation: async (request, response, path, sessions) => {
      const match = /^\/api\/operations\/([A-Za-z0-9_-]+)(?:\/result\/(0|[1-9]\d{0,5}))?$/.exec(path);
      if (!match || !request.headers.authorization?.startsWith('Embed ')) return false;
      method(request, response, ['GET']);
      const id = await results.embedSession(match[1]!), credential = request.headers.authorization.slice(6), { context, session } = await sessions.verify(id, credential);
      await metadata.usage?.consume(metadata, context, 'apiCalls');
      const recheck = async () => { await sessions.verify(id, credential); };
      const reader = { kind: 'embed' as const, id, expiresAt: session.expiresAt };
      send(response, 200, match[2] === undefined ? await uploadService.status(context, match[1]!, recheck) : await results.chunk(context, match[1]!, Number(match[2]), reader, recheck)); return true;
    },
    route: async (request, response, path, context, recheck) => {
      const match = /^\/api\/operations\/([A-Za-z0-9_-]+)\/result\/(0|[1-9]\d{0,5})$/.exec(path);
      if (match) {
        method(request, response, ['GET']); send(response, 200, await results.chunk(context, match[1]!, Number(match[2]), await authority(request), recheck)); return true;
      }
      return uploads.route(request, response, path, context, recheck);
    }, finish: () => work.finish() };
}
export async function createServerlessApplication(db: InvocationDatabases, scope: InvocationScope, env: NodeJS.ProcessEnv) {
  const aws = new InvocationAws(scope, env), usage = await serverlessUsage(db.membership, deploymentId(env));
  return createBuiltinHostedServer({ membershipDatabase: db.membership, tenantDatabase: db.tenant, env,
    invocation: { signal: scope.signal, usage, compose: (metadata, budgets, auth, aiMeter, analytics) => serverlessAdapters(db.membership, metadata, budgets, aws, env, auth, analytics, aiMeter) } });
}
