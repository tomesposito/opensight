import test from 'node:test';
import assert from 'node:assert/strict';
import { AthenaClient, GetWorkGroupCommand, GetTableMetadataCommand } from '@aws-sdk/client-athena';
import { browseCloud, discoverCloud, streamCloud } from '../dist/cloud-personal.js';
import { MetadataError } from '../dist/metadata-db.js';

const identity = { accessKeyId: 'A'.repeat(20), secretAccessKey: 'B'.repeat(40), sessionToken: 'synthetic-session' };
const athena = { region: 'us-east-1', catalog: 'AwsDataCatalog', workGroup: 'reports', outputLocation: 's3://example-results/', ...identity };
const snow = { account: 'org-account', warehouse: 'REPORTS', role: 'READER', tokenType: 'PROGRAMMATIC_ACCESS_TOKEN', token: 'synthetic' };
const rejected = (code, status) => error => error instanceof MetadataError && error.code === code
  && error.status === status && error.message === code && error.detail === undefined;

test('cloud setup rejects malformed settings and returns only named errors for provider failures', async t => {
  const sdk = t.mock.method(AthenaClient.prototype, 'send', async () => {
    throw Object.assign(new Error('private provider details'), { name: 'AccessDeniedException' });
  });
  const http = t.mock.method(globalThis, 'fetch', async () => new Response('private provider details', { status: 401 }));
  await assert.rejects(browseCloud('athena', { ...athena, endpoint: 'https://example.org' }, 'test', {}), rejected('ATHENA_SETTINGS_INVALID', 400));
  await assert.rejects(browseCloud('snowflake', { ...snow, database: 'OTHER' }, 'test', {}), rejected('SNOWFLAKE_SETTINGS_INVALID', 400));
  await assert.rejects(discoverCloud('snowflake', snow, {}), rejected('SOURCE_INVALID', 400));
  await assert.rejects(streamCloud('athena', athena, {}, {}, {}), rejected('ATHENA_SETTINGS_INVALID', 400));
  assert.equal(http.mock.callCount() + sdk.mock.callCount(), 0);
  await assert.rejects(browseCloud('athena', athena, 'test', {}), rejected('ATHENA_AUTH_FAILED', 422));
  await assert.rejects(browseCloud('snowflake', snow, 'test', {}), rejected('SNOWFLAKE_AUTH_FAILED', 422));
  assert.equal(http.mock.callCount(), 1);
  assert.equal(sdk.mock.callCount(), 1);
});

test('cloud discovery uses the personal identity in the real SDK client and keeps private metadata out of columns', async t => {
  const requests = [];
  t.mock.method(AthenaClient.prototype, 'send', async function (command) {
    requests.push({ config: this.config, command });
    if (command instanceof GetWorkGroupCommand) return { WorkGroup: { Name: 'reports', State: 'ENABLED',
      Configuration: { BytesScannedCutoffPerQuery: 10_000_000, EngineVersion: { EffectiveEngineVersion: 'Athena engine version 3' } } } };
    if (command instanceof GetTableMetadataCommand) return { TableMetadata: { TableType: 'VIRTUAL_VIEW', Name: 'orders',
      Parameters: { query: 'private' }, Columns: [{ Name: 'amount', Type: 'decimal(12,2)', Comment: 'private' }] } };
    throw new Error('unexpected request');
  });
  const input = { ...athena, database: 'sales', table: 'orders' };
  assert.deepEqual(await discoverCloud('athena', input, {}), [{ name: 'amount', type: 'DECIMAL' }]);
  assert.equal(requests.length, 2);
  const config = requests[0].config;
  for (const [key, value] of Object.entries(identity)) assert.equal((await config.credentials())[key], value);
  assert.equal(await config.maxAttempts(), 1);
  assert.equal(await config.useDualstackEndpoint(), true);
  assert.equal(await config.region(), athena.region);
  assert.deepEqual(requests[1].command.input, { CatalogName: 'AwsDataCatalog', DatabaseName: 'sales', TableName: 'orders', WorkGroup: 'reports' });
});
