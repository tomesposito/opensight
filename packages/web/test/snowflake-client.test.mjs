import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiClient } from '../build/test/api-client.js';

const connection = { account: 'org-example', warehouse: 'REPORTS', database: 'STAGING', schema: 'PUBLIC',
  table: 'ORDERS', role: 'READ_ONLY', tokenType: 'PROGRAMMATIC_ACCESS_TOKEN', token: 'synthetic' };
const saved = { id: 'orders', connectorId: 'snowflake', version: 1, state: 'active', columns: [{ name: 'ID', type: 'INTEGER' }] };

test('personal Snowflake setup sends one non-redirecting authenticated source PUT after consent', async () => {
  const calls = [], abort = new AbortController();
  const api = createApiClient('/workspace', async (...args) => {
    calls.push(args);
    return Response.json({ ...saved, other: 'ignored' }, { status: 201 });
  });
  await assert.rejects(api.connectSnowflake('orders', connection, false));
  await assert.rejects(api.connectSnowflake('../other', connection, true));
  assert.equal(calls.length, 0);
  assert.deepEqual(await api.connectSnowflake('orders', connection, true, abort.signal), { id: saved.id, columns: saved.columns });
  assert.equal(calls.length, 1);
  const [[url, init]] = calls;
  assert.equal(url, '/workspace/api/sources/orders');
  assert.equal(init.method, 'PUT'); assert.equal(init.redirect, 'error'); assert.equal(init.cache, 'no-store');
  assert.equal(init.credentials, 'same-origin'); assert.equal(init.signal, abort.signal);
  assert.deepEqual(JSON.parse(init.body), { connectorId: 'snowflake', connection, allowBillableReads: true });
});
test('personal Snowflake setup rejects unexpected receipts and discards provider messages', async () => {
  for (const change of [{ state: 'retired' }, { id: 'different' }, { columns: [] }, { columns: [{}] }, { connectorId: 'athena' }]) {
    const api = createApiClient('/workspace', async () => Response.json({ ...saved, ...change }, { status: 201 }));
    await assert.rejects(api.connectSnowflake('orders', connection, true), { errorCode: 'API_RESPONSE_INVALID' });
  }
  const api = createApiClient('/workspace', async () => Response.json({ errorCode: 'SNOWFLAKE_AUTH_FAILED', message: 'private detail' }, { status: 422 }));
  await assert.rejects(api.connectSnowflake('orders', connection, true), { errorCode: 'SNOWFLAKE_AUTH_FAILED', message: 'Snowflake connection failed.' });
});
