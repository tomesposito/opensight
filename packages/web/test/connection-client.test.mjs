import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiClient } from '../build/test/api-client.js';
import { databaseIds } from '../build/test/connection-client.js';

const columns = [{ name: 'AMOUNT', type: 'INTEGER' }];
for (const id of databaseIds) test(id + ' connection requests are consented, single-attempt and authenticated', async () => {
  const calls = [], abort = new AbortController();
  const api = createApiClient('/host', async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, method: init.method, body });
    assert.equal(init.redirect, 'error'); assert.equal(init.credentials, 'same-origin');
    assert.equal(init.cache, 'no-store'); assert.equal(init.signal, abort.signal);
    assert.ok(!url.includes('private'));
    if (url.endsWith('/browse')) return Response.json({ items: [{ name: 'ORDERS', kind: 'view' }], truncated: false });
    if (url.endsWith('/preview')) return Response.json({ columns, rows: [{ AMOUNT: 7 }], truncated: true });
    if (url.endsWith('/rotate')) return Response.json({ updated: true, version: 2 });
    if (init.method === 'DELETE') return Response.json({ retired: true });
    return Response.json({ id: 'orders', connectorId: id, state: 'active', columns, version: 1 }, { status: 201 });
  });
  const settings = { token: 'private' };
  await assert.rejects(api.browseConnection(id, 'test', settings, false));
  await assert.rejects(api.saveConnection('orders', id, settings, false));
  await assert.rejects(api.updateCredentials('orders', 1, settings, false));
  await assert.rejects(api.retireConnection('orders', -1));
  await assert.rejects(api.previewConnection('../orders'));
  await assert.rejects(api.browseConnection('../../bad', 'test', {}, true));
  assert.equal(calls.length, 0);
  assert.equal((await api.browseConnection(id, 'tables', settings, true, abort.signal)).items[0].kind, 'view');
  assert.deepEqual(await api.saveConnection('orders', id, settings, true, abort.signal), { id: 'orders', columns });
  assert.equal((await api.previewConnection('orders', abort.signal)).rows[0].AMOUNT, 7);
  await api.updateCredentials('orders', 1, settings, true, abort.signal);
  await api.retireConnection('orders', 2, abort.signal);
  assert.deepEqual(calls, [
    { url: '/host/api/connectors/' + id + '/browse', method: 'POST', body: { phase: 'tables', connection: settings, allowBillableReads: true } },
    { url: '/host/api/sources/orders', method: 'PUT', body: { connectorId: id, connection: settings, allowBillableReads: true } },
    { url: '/host/api/sources/orders/preview', method: 'POST', body: { limit: 10 } },
    { url: '/host/api/sources/orders/rotate', method: 'POST', body: { expectedVersion: 1, credentials: settings, allowBillableReads: true } },
    { url: '/host/api/sources/orders', method: 'DELETE', body: { expectedVersion: 2 } },
  ]);
});
test('connection client rejects oversized catalogs, unexpected fields and stale updates', async () => {
  const withResult = obj => createApiClient('/host', async () => Response.json(obj));
  await assert.rejects(withResult({items:Array(201).fill({name:'table'}),truncated:false}).browseConnection('athena','tables',{},true));
  await assert.rejects(withResult({columns,rows:[{ OTHER: true }],truncated:false}).previewConnection('orders'));
  await assert.rejects(withResult({columns,rows:Array(11).fill({AMOUNT:1}),truncated:false}).previewConnection('orders'));
  await assert.rejects(withResult({updated:true,version:1}).updateCredentials('orders',1,{},true));
});
