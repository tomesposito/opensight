import { sendTableDownload } from './table-download.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { connectors } from '@opensight/query-engine';
import { method, send } from './automation-routes.js';
import { readBody } from './query.js';
import { object } from './metadata-resources.js';
import { HostedData } from './hosted-data.js';
import { HostedPrep } from './hosted-prep.js';
import type { TenantContext } from './metadata.js';
import { sourceError } from './source-schema.js';
import type { JobStore } from './job-store.js';
import type { QueryWatch } from './query-watch.js';

export class HostedDataRoutes {
  private readonly scopedOutput = new WeakMap<IncomingMessage, (context: TenantContext, status: number, body: unknown, recheck: () => Promise<void>) => Promise<{ status: number; body: unknown }>>();
  readonly prep: HostedPrep;
  constructor(readonly data: HostedData, jobs?: JobStore,
    private readonly result?: (request: IncomingMessage, context: TenantContext, status: number, body: unknown, recheck: () => Promise<void>) => Promise<{ status: number; body: unknown }>,
    readonly queryWatch?: QueryWatch) { this.prep = new HostedPrep(data, jobs, queryWatch); }
  beginRequest(context: TenantContext, request: IncomingMessage, response: ServerResponse, invocation?: AbortSignal): void {
    const disconnect = new AbortController();
    request.once('aborted', () => disconnect.abort());
    response.once('close', () => { if (!response.writableFinished) disconnect.abort(); });
    // Authentication or session verification may have outlasted the connection.
    if (request.aborted || (response.destroyed && !response.writableFinished)) disconnect.abort();
    this.data.begin(context, invocation ? AbortSignal.any([disconnect.signal, invocation]) : disconnect.signal);
  }
  output(request: IncomingMessage, context: TenantContext, status: number, body: unknown, recheck: () => Promise<void>): Promise<{ status: number; body: unknown }> {
    const scoped = this.scopedOutput.get(request);
    if (scoped) return scoped(context, status, body, recheck);
    return this.result ? this.result(request, context, status, body, recheck) : Promise.resolve({ status, body });
  }
  /** A verified embed publishes chunks to its own session, never a bearer reader. */
  bindOutput(request: IncomingMessage, publish: NonNullable<ReturnType<typeof this.scopedOutput.get>>): void { this.scopedOutput.set(request, publish); }
  async route(request: IncomingMessage, response: ServerResponse, path: string, context: TenantContext, recheck: () => Promise<void>): Promise<boolean> {
    this.data.begin(context, undefined, recheck);
    const revisions = await this.data.sources.metadata.revisions(context);
    const read = request.method === 'GET' || request.method === 'POST' && /\/(query|preview|join-diagnostics|rows|output|refresh|schema|browse|download)$/.test(path);
    const input = async () => {
      const body = await readBody(request);
      // A durable write invalidates revision-bound sessions, including this one.
      // Verify after body intake and before mutation; acknowledge the committed write.
      if (!read) await recheck();
      return body;
    };
    const publish = async (status: number, body: unknown) => {
      if (read) { await recheck(); await this.data.publication(context, revisions); }
      else await this.data.sources.metadata.revisions(context);
      const output = read ? await this.output(request, context, status, body, recheck) : { status, body };
      send(response, output.status, output.body);
    };
    if (path === '/api/connectors') {
      method(request, response, ['GET']); await this.data.sources.capability(context, 'build');
      await publish(200, connectors.filter(c => ['file', 'postgresql', 'mysql', 'mariadb', 'redshift-manual', 's3', 'athena', 'snowflake'].includes(c.id)).map(c => ({ id: c.id, name: c.name }))); return true;
    }
    if (path === '/api/connectors/s3/browse') {
      method(request, response, ['POST']); await publish(200, await this.data.browseS3(context, await input())); return true;
    }
    const personal = /^\/api\/connectors\/(postgresql|mysql|mariadb|redshift-manual|snowflake|athena)\/browse$/.exec(path);
    if (personal) {
      method(request, response, ['POST']); await publish(200, await this.data.browsePersonal(context, personal[1]!, await input())); return true;
    }
    if (path === '/api/sources' || path === '/api/prep-sources' || path === '/api/ai/sources') {
      method(request, response, ['GET']); await publish(200, await this.data.discover(context, path === '/api/ai/sources' ? 'ai' : 'discovery')); return true;
    }
    if (path === '/api/uploads') {
      method(request, response, ['POST']); await publish(201, await this.data.upload(context, await input())); return true;
    }
    const source = /^\/api\/sources\/([A-Za-z0-9_-]{1,512})(?:\/(bind|rotate|dismiss|preview|rows|output|query|refresh|policy))?$/.exec(path);
    if (source) {
      const id = source[1]!, action = source[2];
      if (!action) {
        method(request, response, ['GET', 'PUT', 'DELETE']);
        if (request.method === 'GET') await publish(200, await this.data.schema(context, id));
        else if (request.method === 'PUT') await publish(201, await this.data.createSource(context, id, await input()));
        else { const raw = object(await input(), ['expectedVersion']); await this.data.sources.retire(context, id, raw.expectedVersion as number); await publish(200, { retired: true }); }
      } else if (action === 'dismiss') {
        method(request, response, ['POST']);
        const { expectedVersion } = object(await input(), ['expectedVersion']);
        if (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) sourceError('METADATA_INVALID');
        await this.data.sources.dismissExpired(context, id, expectedVersion);
        await publish(200, { dismissed: true });
      } else if (action === 'rotate') {
        method(request, response, ['POST']); await publish(200, await this.data.rotateSource(context, id, await input()));
      } else if (action === 'bind') {
        method(request, response, ['POST']); await this.data.sources.bind(context, id, await input()); await publish(200, { updated: true });
      } else if (action === 'policy') {
        method(request, response, ['GET']); await this.data.sources.capability(context, 'build');
        const s = await this.data.sources.get(context, id); await publish(200, { version: s.version, policy: s.policy });
      } else if (action === 'refresh') {
        method(request, response, ['POST']); object(await input(), []); await publish(200, await this.data.refresh(context, id));
      } else {
        method(request, response, ['POST']); await publish(200, await this.data.execute(context, id, action === 'rows' ? 'output' : action as 'query' | 'preview' | 'output', await input()));
      }
      return true;
    }
    const upload = /^\/api\/uploads\/(upload_[a-f0-9]{32})$/.exec(path);
    if (upload) { method(request, response, ['GET']); await publish(200, await this.data.execute(context, upload[1]!, 'preview', {})); return true; }
    const ai = /^\/api\/ai\/sources\/([A-Za-z0-9_-]{1,512})\/schema$/.exec(path);
    if (ai) { method(request, response, ['GET']); await publish(200, await this.data.schema(context, ai[1]!, 'ai')); return true; }
    if (path === '/api/prep-datasets') { method(request, response, ['GET']); await publish(200, { ...(await this.prep.list(context)), persistence: 'durable' }); return true; }
    if (path === '/api/prep-datasets/import') { method(request, response, ['POST']); await publish(201, await this.prep.import(context, await input())); return true; }
    const prep = /^\/api\/datasets\/([A-Za-z0-9_-]{1,128})\/(prep(?:\/(?:preview|join-diagnostics))?|execution|refresh|publish|rows|query|download|share|permissions|embed)$/.exec(path);
    if (prep) {
      const id = prep[1]!, action = prep[2]!;
      if (['share', 'permissions', 'embed'].includes(action)) { await this.prep.get(context, id); sourceError(action === 'embed' ? 'PREP_EMBED_REFUSED' : 'PREP_SHARING_REFUSED', 403); }
      if (action === 'download') {
        method(request, response, ['POST']);
        await this.prep.download(context, id, await input(), async result => {
          await recheck(); await this.data.publication(context, revisions);
          await sendTableDownload(response, result);
        }); return true;
      }
      if (action === 'prep') {
        method(request, response, ['GET', 'PUT', 'DELETE']);
        if (request.method === 'GET') await publish(200, await this.prep.get(context, id));
        else if (request.method === 'PUT') await publish(200, await this.prep.save(context, id, await input()));
        else { const raw = object(await input(), ['expectedVersion']); await this.prep.remove(context, id, raw.expectedVersion as number); await publish(200, { removed: true }); }
      } else if (action === 'prep/join-diagnostics') {
        method(request, response, ['POST']); await publish(200, await this.prep.joinDiagnostics(context, id, await input()));
      } else if (action === 'prep/preview') {
        method(request, response, ['POST']); await publish(200, await this.prep.preview(context, id, await input()));
      } else if (action === 'execution') {
        method(request, response, ['GET', 'PUT']);
        await publish(200, request.method === 'GET' ? (await this.prep.get(context, id)).execution : await this.prep.configure(context, id, await input()));
      } else {
        method(request, response, action === 'rows' ? ['GET'] : ['POST']);
        await publish(200, await this.prep.execute(context, id, action as 'rows' | 'query' | 'refresh' | 'publish', action === 'rows' ? {} : await input()));
      }
      return true;
    }
    return false;
  }
}
