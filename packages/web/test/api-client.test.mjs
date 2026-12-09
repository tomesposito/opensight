import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, createApiClient } from '../build/test/api-client.js';

const definition = { DataSetIdentifierDeclarations: [], Sheets: [] };
const response = body => Response.json(body);

test('input-table row patches send the required expectedVersion and preserve version conflicts (#244)', async () => {
  const calls = [];
  const client = createApiClient('/', async (url, options) => {
    calls.push({ url, method: options.method, body: JSON.parse(options.body) });
    return response({ row: { id: 'r1', values: { forecast: 99 } }, version: 4 });
  });
  await client.updateInputTableRow('t1', 'r1', { forecast: 99 }, 3);
  assert.deepEqual(calls, [
    { url: '/api/input-tables/t1/rows/r1', method: 'PATCH', body: { values: { forecast: 99 }, expectedVersion: 3 } },
  ]);
  const stale = createApiClient('/', async () => Response.json({ errorCode: 'INPUT_TABLE_VERSION_CONFLICT', Message: 'Input table has changed. Reload the table before saving.' }, { status: 412 }));
  await assert.rejects(stale.updateInputTableRow('t1', 'r1', { forecast: 99 }, 3), error =>
    error instanceof ApiError && error.status === 412 && error.errorCode === 'INPUT_TABLE_VERSION_CONFLICT');
});

test('mcp connections carry the paging cursor in the Cursor header and surface nextCursor (#432)', async () => {
  const calls = [];
  const client = createApiClient('/', async (url, options) => {
    calls.push({ url, headers: options.headers });
    return response({ connections: [], nextCursor: 'cursor-2' });
  });
  assert.deepEqual(await client.mcpConnections(), { connections: [], nextCursor: 'cursor-2' });
  await client.mcpConnections('cursor-2');
  assert.equal(calls[0].url, '/api/mcp/connections');
  assert.equal(calls[0].headers.Cursor, undefined);
  assert.equal(calls[1].headers.Cursor, 'cursor-2');
});

test('session errors preserve structured reason and HTTP status without leaking response bodies', async () => {
  for (const [reply, code] of [
    [Response.json({ errorCode: 'SECURITY_NOT_CONFIGURED', Message: 'private details' }, { status: 503 }), 'SECURITY_NOT_CONFIGURED'],
    [new Response('<h1>proxy failure</h1>', { status: 502 }), undefined],
    [Response.json(null, { status: 401 }), undefined],
    [Response.json({ errorCode: 42 }, { status: 403 }), undefined],
  ]) {
    const client = createApiClient('/api', async () => reply);
    await assert.rejects(client.getSession(), error => error instanceof ApiError && error.status === reply.status && error.errorCode === code && error.message === 'Session request failed.');
  }
});

test('resource errors with empty or non-JSON bodies reject as ApiError, never a raw TypeError', async () => {
  for (const reply of [new Response('', { status: 403 }), new Response('<h1>proxy failure</h1>', { status: 502 }), new Response('', { status: 200 })]) {
    const client = createApiClient('/api', async () => reply);
    await assert.rejects(client.listNotebooks(), error => error instanceof ApiError && error.status === reply.status && error.errorCode === 'API_RESPONSE_INVALID' && !/Failed to execute 'json'/.test(error.message));
  }
});

test('session success keeps the existing request transport and rejects malformed identities', async () => {
  const controller = new AbortController();
  const session = { id: 'u', namespaceId: 'n', name: 'User', role: 'author' };
  const client = createApiClient('/api', async (url, options) => {
    assert.equal(url, '/api/api/session');
    assert.deepEqual(options, { signal: controller.signal, credentials: 'same-origin', headers: { Accept: 'application/json' } });
    return Response.json(session);
  });
  assert.deepEqual(await client.getSession(controller.signal), { ...session, billingPaused: false, trial: null, workspaceSlug: null });
  for (const body of [{ ...session, role: 'admin' }, { ...session, id: undefined }, { mode: 'demo' }, null]) {
    await assert.rejects(createApiClient('/api', async () => Response.json(body)).getSession());
  }
});

for (const [kind, route, key] of [['Analysis', 'analyses', 'AnalysisId'], ['Dashboard', 'dashboards', 'DashboardId']]) {
  test(`fetches ${kind.toLowerCase()} definitions with configured prefix, headers and cancellation signal`, async () => {
    const controller = new AbortController();
    const calls = [];
    const client = createApiClient('http://localhost:3000/prefix///', async (...args) => {
      calls.push(args);
      return response({ [key]: 'sample_id-1', Name: 'Example', Definition: definition, RequestId: 'request-1' });
    });
    assert.deepEqual(await client[`get${kind}Definition`]('sample_id-1', controller.signal), {
      id: 'sample_id-1', name: 'Example', definition: { dataSetIdentifierDeclarations: [], sheets: [] },
    });
    assert.deepEqual(calls, [[`http://localhost:3000/prefix/${route}/sample_id-1/definition`, { signal: controller.signal, headers: { Accept: 'application/json' } }]]);
  });
}
test('default base URL uses the same-origin dev proxy and the client is lazy', async () => {
  const calls = [];
  const client = createApiClient(undefined, async url => { calls.push(url); return response({ AnalysisId: 'id', Definition: definition }); });
  assert.deepEqual(calls, []);
  assert.deepEqual(await client.getAnalysisDefinition('id'), { id: 'id', definition: { dataSetIdentifierDeclarations: [], sheets: [] } });
  assert.deepEqual(calls, ['/api/analyses/id/definition']);
});
test('HTTP JSON errors report transport status and API message', async () => {
  const client = createApiClient('/api', async () => Response.json({ Type: 'ResourceNotFoundException', Message: 'No such analysis', RequestId: 'r' }, { status: 404 }));
  await assert.rejects(client.getAnalysisDefinition('missing'), e => e instanceof ApiError && e.status === 404 && /No such analysis/.test(e.message));
});
test('root-relative and whitespace base URL configuration are normalized', async () => {
  for (const [base, prefix] of [['/', ''], ['  ', '/api']]) {
    let requested;
    const client = createApiClient(base, async url => { requested = url; return response({ AnalysisId: 'id', Definition: definition }); });
    await client.getAnalysisDefinition('id');
    assert.equal(requested, `${prefix}/analyses/id/definition`);
  }
});
test('non-JSON proxy errors and nonstandard error JSON retain HTTP status', async () => {
  for (const make of [() => new Response('Bad gateway', { status: 502 }), () => Response.json(null, { status: 500 })]) {
    const client = createApiClient('/api', async () => make());
    await assert.rejects(client.getAnalysisDefinition('id'), e => e instanceof ApiError && /HTTP 50[02]/.test(e.message));
  }
});
test('invalid success JSON is rejected', async () => {
  await assert.rejects(createApiClient('/api', async () => new Response('<html>')).getAnalysisDefinition('id'), /invalid JSON/);
});
test('valid JSON with malformed, wrong-ID or metadata-only response is rejected', async () => {
  for (const body of [null, {}, { Analysis: { AnalysisId: 'id' } }, { AnalysisId: 'other', Definition: definition }, { DashboardId: 'id', Definition: definition }, { AnalysisId: 'id', Definition: {} }, { AnalysisId: 'id', Definition: definition, Name: 123 }, { AnalysisId: 'id', Definition: definition, Errors: [{ Type: 'COLUMN_NOT_FOUND' }] }]) {
    await assert.rejects(createApiClient('/api', async () => response(body)).getAnalysisDefinition('id'), /Invalid definition response/);
  }
});
test('network rejection and AbortError propagate without falling back to fixtures', async () => {
  for (const error of [new TypeError('Failed to fetch'), new DOMException('Aborted', 'AbortError')]) {
    const client = createApiClient('/api', async () => { throw error; });
    await assert.rejects(client.getAnalysisDefinition('id'), e => e === error);
  }
});
test('invalid resource IDs cannot inject route segments or query parameters', async () => {
  let called = false;
  const client = createApiClient('/api', async () => { called = true; throw new Error('unexpected fetch'); });
  for (const id of ['', '../x', 'x/y', 'x?version=1', '%2f', 'x'.repeat(513)]) await assert.rejects(client.getAnalysisDefinition(id), /Resource ID/);
  assert.equal(called, false);
});

const queueWait = () => Response.json({ errorCode: 'QUEUE_WAIT_EXCEEDED', Message: 'Query wait exceeded' }, { status: 429 });
const queryRequest = { dimensions: [{ fieldId: 'region' }], measures: [{ fieldId: 'revenue' }], filters: [] };
const queryResult = { columns: [{ name: 'region', type: 'string' }, { name: 'revenue', type: 'number' }], rows: [{ region: 'east', revenue: 40 }] };

test('queries retry a queue-wait rejection and deliver the drained result (#325)', async () => {
  let calls = 0;
  const client = createApiClient('/', async () => (++calls === 1 ? queueWait() : response(queryResult)));
  const result = await client.queryDataset('sales', queryRequest);
  assert.equal(calls, 2);
  assert.deepEqual(result.rows, [{ region: 'east', revenue: 40 }]);
});

test('queries stop retrying queue-wait rejections after two retries (#325)', async () => {
  let calls = 0;
  const client = createApiClient('/', async () => { calls++; return queueWait(); });
  await assert.rejects(client.queryDataset('sales', queryRequest),
    error => error instanceof ApiError && error.status === 429 && error.errorCode === 'QUEUE_WAIT_EXCEEDED' && /^QUEUE_WAIT_EXCEEDED: Query failed \(HTTP 429\)/.test(error.message));
  assert.equal(calls, 3);
});

test('queries never retry non-queue 429 rejections (#325)', async () => {
  let calls = 0;
  const client = createApiClient('/', async () => { calls++; return Response.json({ errorCode: 'TENANT_BUDGET_EXCEEDED', Message: 'Budget exceeded' }, { status: 429 }); });
  await assert.rejects(client.queryDataset('sales', queryRequest),
    error => error instanceof ApiError && error.status === 429 && error.errorCode === 'TENANT_BUDGET_EXCEEDED');
  assert.equal(calls, 1);
});

test('a session change during the queue-wait backoff prevents the retry (#386)', async () => {
  let calls = 0;
  const client = createApiClient('/', async () => { calls++; return queueWait(); });
  const pending = client.queryDataset('sales', queryRequest);
  setTimeout(() => client.clearSession(), 50);
  await assert.rejects(pending,
    error => error instanceof ApiError && error.status === 401 && error.errorCode === 'AUTH_REQUEST_SUPERSEDED');
  assert.equal(calls, 1);
});

test('an abort during the queue-wait backoff rejects without another query (#325)', async () => {
  let calls = 0;
  const controller = new AbortController();
  const client = createApiClient('/', async () => { calls++; return queueWait(); });
  const pending = client.queryDataset('sales', queryRequest, controller.signal);
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(pending, error => error === controller.signal.reason);
  assert.equal(calls, 1);
});

test('a superseded render cancels its hosted queries and refresh read before dispatch (#446)', async () => {
  const calls = [];
  const client = createApiClient('/', async url => {
    calls.push(url);
    return Response.json({ columns: [], rows: [] });
  });
  const controller = new AbortController();
  const preview = client.queryDataset('orders', queryRequest, controller.signal);
  const refresh = client.getDatasetRefreshStatus('orders', controller.signal);
  const tile = client.queryDashboardVisual('daily', 1, 'bar', {}, controller.signal);
  controller.abort();
  await assert.rejects(preview, error => error === controller.signal.reason);
  await assert.rejects(refresh, error => error === controller.signal.reason);
  await assert.rejects(tile, error => error === controller.signal.reason);
  assert.deepEqual(calls, []);
  await client.queryDashboardVisual('daily', 1, 'bar', {}, new AbortController().signal);
  assert.deepEqual(calls, ['/api/v1/dashboards/daily/versions/1/visuals/bar/query']);
});
