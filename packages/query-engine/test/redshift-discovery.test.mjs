import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { DescribeClustersCommand, RedshiftClient } from '@aws-sdk/client-redshift';
import { ListWorkgroupsCommand, RedshiftServerlessClient } from '@aws-sdk/client-redshift-serverless';
import { discoverRedshiftSources, redshiftSourceConfig, rdsSourceConfig } from '@opensight/query-engine';
import * as browser from '@opensight/query-engine/browser';

const config = { regionEnv: 'WAREHOUSE_REGION' };
const environment = { WAREHOUSE_REGION: 'us-east-1' };
const cluster = (name, extra = {}) => ({
  ClusterIdentifier: name, DBName: 'sales', MasterUsername: 'sensitive',
  Endpoint: { Address: name + '.example.invalid', Port: 5439 }, ...extra,
});
const group = (name, extra = {}) => ({
  workgroupName: name, namespaceName: 'private-namespace', workgroupArn: 'sensitive',
  endpoint: { address: name + '.example.invalid', port: 5439, vpcEndpoints: ['private'] }, ...extra,
});

function fake({ clusters = () => ({ Clusters: [] }), groups = () => ({ workgroups: [] }) } = {}) {
  const calls = [], closed = [], created = [];
  const factory = (kind, ctor, handle) => settings => {
    created.push(kind);
    assert.deepEqual(settings, { region: 'us-east-1', maxAttempts: 1, ignoreConfiguredEndpointUrls: true });
    return {
      async send(cmd, { abortSignal }) {
        assert.ok(cmd instanceof ctor);
        calls.push([kind, cmd.input]);
        return handle(cmd.input, abortSignal);
      },
      destroy() { closed.push(kind); },
    };
  };
  return { calls, closed, created, options: { environment,
    clientFactory: factory('cluster', DescribeClustersCommand, clusters),
    serverlessClientFactory: factory('workgroup', ListWorkgroupsCommand, groups),
  } };
}

test('Redshift pages both control planes with independent tokens and strictly projected metadata', async () => {
  assert.equal('discoverRedshiftSources' in browser, false);
  const f = fake({
    clusters: ({ Marker }) => Marker ? { Clusters: [cluster('pending', { Endpoint: undefined })] }
      : { Clusters: [cluster('analytics')], Marker: 'more' },
    groups: ({ nextToken }) => nextToken ? { workgroups: [group('other', { endpoint: { address: 'other.example.invalid' }, port: 5432 })] }
      : { workgroups: [group('analytics'), group('creating', { endpoint: undefined })], nextToken: 'more' },
  });
  const result = await discoverRedshiftSources(config, f.options);
  assert.deepEqual(f.calls, [
    ['cluster', { MaxRecords: 100 }], ['cluster', { MaxRecords: 100, Marker: 'more' }],
    ['workgroup', { maxResults: 100 }], ['workgroup', { maxResults: 100, nextToken: 'more' }],
  ]);
  const target = { identifier: 'analytics', engine: 'redshift', connectorId: 'redshift-manual', endpoint: 'analytics.example.invalid', port: 5439 };
  assert.deepEqual(result, [
    { ...target, kind: 'cluster', databaseName: 'sales' },
    { ...target, kind: 'workgroup' },
    { ...target, kind: 'workgroup', identifier: 'other', endpoint: 'other.example.invalid', port: 5432 },
  ]);
  assert.ok(Object.isFrozen(result) && result.every(Object.isFrozen));
  assert.deepEqual(f.closed, ['cluster', 'workgroup']);
  const names = { hostEnv: 'HOST', portEnv: 'PORT', databaseEnv: 'DB', userEnv: 'USER', passwordEnv: 'PASSWORD', caEnv: 'CA' };
  assert.deepEqual({ ...redshiftSourceConfig(result[1], names) }, names);
  assert.throws(() => redshiftSourceConfig(result[0], { ...names, hostEnv: result[0].endpoint }), { code: 'INVALID_CONNECTOR_CONFIG' });
  assert.throws(() => redshiftSourceConfig({ connectorId: 'mysql' }, names), { code: 'INVALID_CONNECTOR_CONFIG' });
  assert.throws(() => rdsSourceConfig(result[0], names), { code: 'INVALID_CONNECTOR_CONFIG' });
});

test('Redshift scope limits which SDK clients can be created', async () => {
  for (const [scope, service] of [['provisioned', 'cluster'], ['serverless', 'workgroup']]) {
    const f = fake();
    const result = await discoverRedshiftSources(config, { ...f.options, scope });
    assert.deepEqual(result, []);
    assert.deepEqual(f.created, [service]); assert.deepEqual(f.closed, [service]);
  }
});

test('real Redshift SDKs decode in-memory XML and JSON responses without network access', async () => {
  const requests = [];
  function transport(body, type) {
    return {
      useDualstackEndpoint: false, useFipsEndpoint: false,
      credentials: { accessKeyId: randomUUID(), secretAccessKey: randomUUID() },
      requestHandler: { async handle(request) {
        requests.push(request.hostname);
        return { response: { statusCode: 200, headers: { 'content-type': type }, body: Readable.from([Buffer.from(body)]) } };
      } },
    };
  }
  const xml = `<DescribeClustersResponse><DescribeClustersResult><Clusters><Cluster>
    <ClusterIdentifier>one</ClusterIdentifier><DBName>sales</DBName>
    <Endpoint><Address>one.example.invalid</Address><Port>5439</Port></Endpoint>
  </Cluster></Clusters></DescribeClustersResult></DescribeClustersResponse>`;
  const json = JSON.stringify({ workgroups: [group('two', { endpoint: { address: 'two.example.invalid', port: 5439 } })] });
  const result = await discoverRedshiftSources(config, {
    environment,
    clientFactory: settings => new RedshiftClient({ ...settings, ...transport(xml, 'text/xml') }),
    serverlessClientFactory: settings => new RedshiftServerlessClient({ ...settings, ...transport(json, 'application/x-amz-json-1.1') }),
  });
  assert.deepEqual(requests, ['redshift.us-east-1.amazonaws.com', 'redshift-serverless.us-east-1.amazonaws.com']);
  assert.deepEqual(result.map(d => [d.identifier, d.endpoint, d.port, d.databaseName]), [
    ['one', 'one.example.invalid', 5439, 'sales'], ['two', 'two.example.invalid', 5439, undefined],
  ]);
});

test('Redshift discovery rejects invalid settings and pre-abort before client creation', async () => {
  const f = fake();
  for (const patch of [{ scope: 'rds' }, { clientFactory: undefined }, { timeoutMs: 0 }, { timeoutMs: 30_001 }])
    await assert.rejects(discoverRedshiftSources(config, { ...f.options, ...patch }), { code: 'INVALID_CONNECTOR_CONFIG' });
  for (const raw of [{ ...config, credentialsEnv: 'KEY' }, { regionEnv: 'us-east-1' }, { ...config, endpoint: 'HOST' }])
    await assert.rejects(discoverRedshiftSources(raw, f.options), { code: 'INVALID_CONNECTOR_CONFIG' });
  for (const value of [undefined, 'invalid', 'us-east-1\n', 'https://example.invalid'])
    await assert.rejects(discoverRedshiftSources(config, { ...f.options, environment: { WAREHOUSE_REGION: value } }), { code: 'CONNECTOR_NOT_CONFIGURED' });
  await assert.rejects(discoverRedshiftSources(config, { ...f.options, signal: AbortSignal.abort() }), { code: 'EXECUTION_CANCELLED' });
  assert.deepEqual(f.created, []);
});

test('malformed metadata, oversized pages and repeated tokens reject the complete Redshift discovery', async () => {
  for (const page of [
    { workgroups: 'wrong' }, { workgroups: Array(101).fill(group('x')) }, { workgroups: [null] },
    { workgroups: [group('dup'), group('dup')] }, { workgroups: [group('')] },
    { workgroups: [group('x', { port: 5432 })] }, { workgroups: [group('x', { endpoint: { address: 'x..bad', port: 5439 } })] },
    { workgroups: [group('x', { endpoint: { address: 'x.example.invalid', port: 65536 } })] },
    { workgroups: [], nextToken: 'repeat' }, { workgroups: [], nextToken: '' },
  ]) {
    const f = fake({ clusters: () => ({ Clusters: [cluster('seen')] }), groups: () => page });
    await assert.rejects(discoverRedshiftSources(config, f.options), { code: 'REDSHIFT_INVALID_RESPONSE' });
    assert.deepEqual(f.closed, ['cluster', 'workgroup']);
  }
});

test('Redshift discovery has a per-service page limit and a combined result limit', async () => {
  let pages = 0;
  const endless = fake({ clusters: () => ({ Clusters: [], Marker: String(++pages) }) });
  await assert.rejects(discoverRedshiftSources(config, endless.options), { code: 'REDSHIFT_LIMIT_EXCEEDED' });
  assert.equal(pages, 20); assert.deepEqual(endless.closed, ['cluster']);
  const overflow = fake({
    clusters: ({ Marker = '1' }) => ({
      Clusters: Array.from({ length: 100 }, (_, i) => cluster('item-' + Marker + '-' + i)),
      ...(Marker === '10' ? {} : { Marker: String(Number(Marker) + 1) }),
    }),
    groups: () => ({ workgroups: [group('one-too-many')] }),
  });
  await assert.rejects(discoverRedshiftSources(config, overflow.options), { code: 'REDSHIFT_LIMIT_EXCEEDED' });
  assert.deepEqual(overflow.closed, ['cluster', 'workgroup']);
});

test('Redshift rejects partial discovery and hides provider diagnostics', async () => {
  for (const [name, code] of [['AccessDeniedException', 'REDSHIFT_ACCESS_DENIED'], ['ServiceUnavailable', 'REDSHIFT_REQUEST_FAILED']]) {
    const f = fake({ clusters: () => ({ Clusters: [cluster('seen')] }), groups() { throw Object.assign(new Error('sensitive'), { name }); } });
    await assert.rejects(discoverRedshiftSources(config, f.options), { name: 'RedshiftDiscoveryError', code, message: code });
    assert.deepEqual(f.closed, ['cluster', 'workgroup']);
  }
});

test('Redshift timeout and cancellation abort a stalled transport and close both clients', async () => {
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    let transport;
    const f = fake({ groups(_input, signal) {
      transport = signal;
      if (cancel) controller.abort();
      return new Promise(() => {});
    } });
    await assert.rejects(discoverRedshiftSources(config, { ...f.options, timeoutMs: cancel ? 1000 : 25, signal: controller.signal }),
      { code: cancel ? 'EXECUTION_CANCELLED' : 'REDSHIFT_TIMEOUT' });
    assert.ok(transport.aborted);
    assert.deepEqual(f.closed, ['cluster', 'workgroup']);
  }
});
