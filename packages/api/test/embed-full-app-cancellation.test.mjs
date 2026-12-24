import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { fixture } from './embed-full-app-helpers.mjs';
import { serverEnvironment } from './embed-http-helpers.mjs';
import { HostedData } from '../dist/hosted-data.js';
import { HostedDataRoutes } from '../dist/hosted-data-routes.js';
import { HostedSources } from '../dist/hosted-sources.js';
import { EmbedContent } from '../dist/embed-content.js';
import { HostedAISettings } from '../dist/hosted-ai-settings.js';
import { createHostedApiServer, drainHostedServer } from '../dist/hosted-server.js';
import { dispatchRuntimeRequest } from '../dist/runtime-http-bridge.js';
import { serverlessDataPath } from '../dist/serverless-application.js';

const query = { dimensions: [], measures: [{ fieldId: 'total', columnName: 'amount', aggregation: 'SUM' }], filters: [] };

test('a disconnect during verification is already reflected in the signal bound to the context', t => {
  const context = {}, begin = t.mock.fn(), routes = new HostedDataRoutes({ begin });
  for (const side of ['request', 'response']) {
    const request = new IncomingMessage(new Socket()), response = new ServerResponse(request);
    if (side === 'request') request.destroy();
    else response.destroy();
    routes.beginRequest(context, request, response);
    const [boundContext, signal] = begin.mock.calls.at(-1).arguments;
    assert.equal(boundContext, context);
    assert.equal(signal.aborted, true, side);
  }
});

test('closing the frame during a full-app data query cancels the admitted work and releases its slot', async t => {
  const f = await fixture(t), frame = await f.open(), client = new AbortController();
  let closed, signal, scope;
  f.server.once('request', (_request, response) => { closed = once(response, 'close'); });
  const execute = t.mock.method(HostedData.prototype, 'execute');
  t.mock.method(HostedData.prototype, 'computeQuery', async function (context) {
    signal = this.signal(context);
    scope = this.scope(context);
    assert.equal(this.budgets.node().running, 1);
    client.abort();
    await closed;
    scope.check();
  });
  const path = `${frame.root}/app/api/sources/${f.source.id}/query`;
  await assert.rejects(f.call(path, 'POST', { query }, frame.auth, {}, client.signal), { code: 'ABORT_ERR' });
  const [call] = execute.mock.calls;
  await assert.rejects(call.result, { code: 'EXECUTION_CANCELLED' });
  assert.equal(signal.aborted, true);
  assert.equal(scope.signal.aborted, true);
  assert.deepEqual(call.this.budgets.node(), { running: 0, queued: 0 });
});

test('closing a finished full-app response leaves the successful query signal active', async t => {
  const f = await fixture(t), frame = await f.open();
  const compute = t.mock.method(HostedData.prototype, 'computeQuery');
  const closed = Promise.withResolvers();
  f.server.once('request', (_request, response) => {
    response.once('close', () => closed.resolve(response.writableFinished));
  });
  const result = await frame.app(`/api/sources/${f.source.id}/query`, 'POST', { query });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.rows, [{ total: 60 }]);
  assert.equal(await closed.promise, true);
  const [call] = compute.mock.calls;
  assert.equal(call.this.signal(call.arguments[0]).aborted, false);
});

test('an aborted full-app AI Assistant request raises EXECUTION_CANCELLED before committing the completion', async t => {
  const f = await fixture(t);
  const settings = new HostedAISettings(f.metadata, f.hostedConfig.encryptionKey.toString('base64'), {});
  await settings.save(await f.context(), { provider: 'openai', model: 'synthetic-model' });
  await settings.saveKey(await f.context(), { key: 'synthetic-test-only-not-a-credential' });
  const frame = await f.open('/ask-o'), commit = t.mock.fn();
  let disconnect;
  f.server.once('request', incoming => { disconnect = () => incoming.emit('aborted'); });
  t.mock.method(HostedAISettings.prototype, 'complete', async () => {
    // Emit just the request-side disconnect while the provider holds the turn.
    // Keeping the response open lets the client assert the exact handler error.
    disconnect?.();
    return { text: JSON.stringify({ question: 'sum amount' }), commit };
  });
  const ask = () => frame.app('/api/o/generate', 'POST', { datasetId: 'dataset', question: 'sum amount' });
  const result = await ask();
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.equal(result.body.errorCode, 'EXECUTION_CANCELLED');
  assert.equal(commit.mock.callCount(), 0);
  disconnect = undefined;
  const delivered = await ask();
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
  assert.equal(commit.mock.callCount(), 1);
});

test('an invocation abort cancels full-app work even while the HTTP transport stays open', async t => {
  const f = await fixture(t), frame = await f.open(), invocation = new AbortController();
  const env = serverEnvironment(f);
  const server = await createHostedApiServer({ membershipDatabase: f.db, tenantDatabase: f.db, env,
    security: { authenticate: f.auth.authenticate }, invocation: { signal: invocation.signal, compose(metadata, budgets) {
      const data = new HostedDataRoutes(new HostedData(new HostedSources(metadata, env.OPENSIGHT_AUTH_ENCRYPTION_KEY, []), undefined, budgets));
      return { data, embedContent: new EmbedContent(data.data), allows: serverlessDataPath, capabilities: {},
        route: async () => false, finish: () => budgets.shutdown() };
    } } });
  t.after(() => drainHostedServer(server));
  const compute = t.mock.method(HostedData.prototype, 'computeQuery', async function (context) {
    const scope = this.scope(context);
    invocation.abort();
    assert.equal(this.signal(context).aborted, true);
    scope.check();
  });
  const input = { method: 'POST', path: `${frame.root}/app/api/sources/${f.source.id}/query`,
    headers: { host: new URL(env.OPENSIGHT_PUBLIC_ORIGIN).host, authorization: frame.auth, 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ query })), peer: '127.0.0.1', requestTime: Date.now() };
  const transport = new AbortController();
  // The second request starts after cancellation and must fail before admission.
  for (let i = 0; i < 2; i++) {
    const response = await dispatchRuntimeRequest(server, input, transport.signal);
    const body = JSON.parse(Buffer.from(response.body, 'base64').toString());
    assert.equal(body.errorCode, 'EXECUTION_CANCELLED', JSON.stringify(body));
    assert.equal(compute.mock.callCount(), 1);
  }
});
