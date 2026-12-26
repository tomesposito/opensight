import type { IncomingMessage, ServerResponse } from 'node:http';
import { method } from './automation-routes.js';
import type { DatasetProtocol } from './benchmark-routes.js';
import { MetadataError, missing } from './metadata-db.js';
import { object } from './metadata-resources.js';
import { localSalesSchema } from './o-generative.js';
import { readBody, type SalesQuery } from './query.js';
import type { RetryCommit } from './retry-store.js';
import type { Identity, SecurityService } from './security.js';
import type { verifiedAnswerPath } from './v1-route-contract.js';
import { verifiedAnswerInput } from './verified-answer-model.js';
import type { VerifiedAnswerStore } from './verified-answer-store.js';

export type VerifiedAnswerAccess = (datasetId: string, write: boolean) => Promise<{
  dataset: { kind: string; id: string };
  stamp?: unknown;
  check(): Promise<void>;
  transaction<T>(work: (store: VerifiedAnswerStore) => T, receipt?: (result: T) => RetryCommit | undefined): Promise<T>;
}>;

export function localVerifiedAnswers(identity: Identity, security: SecurityService, sales: SalesQuery | undefined,
  recheck: () => Promise<void>): VerifiedAnswerAccess {
  return async (datasetId, write) => {
    if (datasetId !== 'sales' || !sales) missing();
    const check = async () => {
      await recheck();
      if (write) security.require(identity, 'build');
      localSalesSchema(identity, security, sales);
    };
    await check();
    return { dataset: { kind: 'dataset', id: datasetId }, check,
      transaction: work => security.verifiedAnswerTransaction(identity, write, work) };
  };
}

export async function verifiedAnswerRoute(request: IncomingMessage, response: ServerResponse,
  route: NonNullable<ReturnType<typeof verifiedAnswerPath>>, authorize: VerifiedAnswerAccess | undefined, protocol: DatasetProtocol) {
  if (!authorize) throw new MetadataError('SECURITY_DATASET_SCOPE', 403);
  const { datasetId, answerId } = route;
  const verb = method(request, response, route.methods);
  const version = verb === 'PUT' || verb === 'DELETE' ? protocol.ifMatch(request) : undefined;
  const definition = verb === 'PUT' || verb === 'POST' ? verifiedAnswerInput(await readBody(request)) : undefined;
  if (verb === 'DELETE' && (request.headers['transfer-encoding'] || Number(request.headers['content-length']) > 0)) {
    object(await readBody(request), []);
  }
  const access = await authorize(datasetId, verb !== 'GET');
  const publish = async (status: number, body: unknown) => {
    await access.check();
    if (body && typeof body === 'object' && 'version' in body) response.setHeader('ETag', `"${body.version}"`);
    await protocol.publish(status, body, access.check);
  };
  if (verb === 'GET') {
    const result = await access.transaction(s => answerId ? s.get(answerId) : s.list(protocol.paging(request)));
    await publish(200, result);
    return;
  }
  await protocol.mutate({ definition, version, dataset: access.dataset, stamp: access.stamp }, verb === 'POST' ? 201 : 200,
    receipt => access.transaction(s => {
      if (verb === 'DELETE') return s.remove(answerId!, version!);
      if (verb === 'PUT') return s.update(answerId!, version!, definition);
      return s.create(definition);
    }, receipt), publish);
}
