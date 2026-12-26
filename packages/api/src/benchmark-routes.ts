import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AnalysisProtocol } from './analysis-routes.js';
import { method } from './automation-routes.js';
import { benchmarkInput } from './benchmark-model.js';
import { scoreBenchmark } from './benchmark-scoring.js';
import type { HostedAI } from './hosted-ai.js';
import { object } from './metadata-resources.js';
import { readBody } from './query.js';
import type { RetryCommit } from './retry-store.js';
import type { benchmarkPath } from './v1-route-contract.js';

type Publish = (status: number, body: unknown) => Promise<void>;
export interface DatasetProtocol extends AnalysisProtocol {
  publish(status: number, body: unknown, check: () => Promise<void>): Promise<void>;
  mutate(contents: unknown, status: number, work: (receipt: (body: unknown) => RetryCommit | undefined) => Promise<unknown>, publish: Publish): Promise<void>;
}

export async function benchmarkRoute(request: IncomingMessage, response: ServerResponse, route: NonNullable<ReturnType<typeof benchmarkPath>>,
  authorize: () => ReturnType<HostedAI['benchmarks']>, protocol: DatasetProtocol) {
  const { setId, runs } = route;
  const verb = method(request, response, route.methods);
  const editing = verb === 'PUT' || verb === 'DELETE';
  const version = editing ? protocol.ifMatch(request) : undefined;
  const definition = verb === 'PUT' || verb === 'POST' && !runs ? benchmarkInput(await readBody(request)) : undefined;
  if ((runs && verb === 'POST' || verb === 'DELETE') && (request.headers['transfer-encoding'] || Number(request.headers['content-length']) > 0)) {
    object(await readBody(request), []);
  }
  const access = await authorize();
  const publish = async (status: number, body: unknown) => {
    await access.check();
    if (body && typeof body === 'object' && 'version' in body) response.setHeader('ETag', `"${body.version}"`);
    await protocol.publish(status, body, access.check);
  };
  if (verb === 'GET') {
    const result = runs ? await access.transaction(false, s => s.history(setId, protocol.paging(request)))
      : setId ? await access.transaction(false, s => s.get(setId))
      : await access.transaction(false, s => s.list(protocol.paging(request)));
    await publish(200, result);
    return;
  }
  // Never replay old answers after a policy change, edit or set deletion.
  const set = runs ? await access.transaction(false, s => s.get(setId!)) : undefined;
  await protocol.mutate({ definition, version: set?.version ?? version, dataset: access.dataset, stamp: access.stamp },
    verb === 'POST' ? 201 : 200, async receipt => {
      if (set) {
        const result = await scoreBenchmark(set, await access.configuration(), access.execute);
        return access.transaction(true, s => s.saveRun(result), receipt);
      }
      if (verb === 'DELETE') return access.transaction(true, s => s.remove(setId!, version!), receipt);
      if (verb === 'PUT') return access.transaction(true, s => s.update(setId!, version!, definition), receipt);
      return access.transaction(true, s => s.create(definition), receipt);
    }, publish);
}
