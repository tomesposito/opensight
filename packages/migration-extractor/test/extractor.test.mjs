import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, stat, symlink, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractQuickSight, writeExtraction, readPrevious, assetExportFallback, canonical, bundleWrittenBytes, normalizeSdkValue, serializePrettyCapped, SERIALIZE_BYTE_LIMIT } from '../dist/index.js';
import { awsReader } from '../dist/aws.js';
import { runCli } from '../dist/cli.js';
import { parseBundleJson, serializeImportReport, parseExtractionManifest } from '@opensight/bundle-parser';
const options = { accountId: '000000000000', region: 'us-east-1', generatedAt: '2026-11-25T00:00:00.000Z' };
const analysis = JSON.parse(await readFile(new URL('fixtures/describe-analysis.json', import.meta.url), 'utf8'));
const dataset = JSON.parse(await readFile(new URL('fixtures/describe-dataset.json', import.meta.url), 'utf8'));
const source = { DataSource: { DataSourceId: 'example-source', Name: 'Synthetic source', Type: 'POSTGRESQL', DataSourceParameters: { PostgreSqlParameters: { Host: 'example.invalid', Port: 5432, Database: 'example' } } } };
const response = { analysis, dataset, datasource: source, dashboard: { ...analysis, AnalysisId: undefined, DashboardId: 'example-dashboard' } };
function mock(change = {}) {
  const calls = [];
  return { calls, async list(kind, token) {
    calls.push(['list', kind, token]);
    if (kind === 'analysis') return token ? { AnalysisSummaryList: [] } : { AnalysisSummaryList: [{ AnalysisId: 'example-analysis' }], NextToken: 'page-two' };
    if (kind === 'dashboard') return { DashboardSummaryList: [{ DashboardId: 'example-dashboard' }] };
    return { DataSetSummaries: [{ DataSetId: 'example-dataset' }] };
  }, async describe(kind, id) {
    calls.push(['describe', kind, id]);
    if (change[kind] instanceof Error) throw change[kind];
    return structuredClone(change[kind] ?? response[kind]);
  } };
}
async function temp(t) { const path = await mkdtemp(join(tmpdir(), 'opensight-extract-test-')); t.after(() => rm(path, { recursive: true, force: true })); return path; }
test('paginates inventory, assembles importer-compatible definitions and retains dictionary keys and security rules', async () => {
  const client = mock(), result = await extractQuickSight(client, options);
  assert.equal(client.calls.filter(c => c[0] === 'list').length, 4);
  assert.equal(client.calls.filter(c => c[0] === 'describe').length, 4);
  assert.deepEqual(parseBundleJson(Buffer.from(JSON.stringify(result.bundle))), result.bundle);
  assert.equal(result.manifest.assets.length, 4);
  assert.ok(result.manifest.assets.every(a => a.state === 'extracted' && a.digest.length === 64));
  const ds = result.bundle.members.find(m => m.resource.resourceType === 'dataset').resource;
  assert.ok(ds.physicalTableMap.CaseSensitive_Table_ID.relationalTable);
  assert.deepEqual(ds.rowLevelPermissionDataSet, dataset.DataSet.RowLevelPermissionDataSet);
  assert.deepEqual(ds.logicalTableMap.CaseSensitive_Logical_ID.source, { physicalTableId: 'CaseSensitive_Table_ID' });
  assert.doesNotMatch(JSON.stringify(result.manifest), /arn:|000000000000|Synthetic|example-analysis|category|example.invalid/);
  assert.ok(result.manifest.knownLimits.some(l => l.code === 'SPICE_REINGEST_REQUIRED'));
});
test('SDK Date values normalize to ISO strings before validation, digest and output (#404)', async () => {
  assert.equal(normalizeSdkValue(new Date('2026-01-02T03:04:05.000Z')), '2026-01-02T03:04:05.000Z');
  assert.deepEqual(normalizeSdkValue({ a: [new Date('2026-01-02T03:04:05.000Z')], b: 1 }), { a: ['2026-01-02T03:04:05.000Z'], b: 1 });
  // The digest sees the same representation the file writer emits.
  assert.equal(canonical(new Date('2026-01-02T03:04:05.000Z')), '"2026-01-02T03:04:05.000Z"');
  assert.equal(canonical({ stamp: new Date('2026-01-02T03:04:05.000Z') }), canonical({ stamp: '2026-01-02T03:04:05.000Z' }));
  // A Date in a date-time parameter's static defaults is a valid string
  // default after normalization, not a failed-closed asset.
  const dated = structuredClone(analysis);
  dated.Definition.ParameterDeclarations = [{ DateTimeParameterDeclaration: { Name: 'when', ParameterValueType: 'SINGLE_VALUED', DefaultValues: { StaticValues: [new Date('2026-01-15T00:00:00.000Z')] } } }];
  const result = await extractQuickSight(mock({ analysis: dated }), options);
  const member = result.bundle.members.find(m => m.resource.resourceType === 'analysis');
  assert.ok(member, 'analysis with a Date static default must extract');
  assert.deepEqual(member.resource.definition.parameterDeclarations[0].dateTimeParameterDeclaration.defaultValues.staticValues, ['2026-01-15T00:00:00.000Z']);
  assert.equal(result.manifest.assets.find(a => a.resourceType === 'analysis').state, 'extracted');
});
test('a timestamp-only change in an opaque property is a change, not unchanged (#404)', async () => {
  const stamped = stamp => { const raw = structuredClone(source); raw.DataSource.DataSourceParameters.PostgreSqlParameters.Stamp = new Date(stamp); return raw; };
  const first = await extractQuickSight(mock({ datasource: stamped('2026-01-01T00:00:00.000Z') }), options);
  const ds = first.bundle.members.find(m => m.resource.resourceType === 'datasource').resource;
  assert.equal(ds.dataSourceParameters.PostgreSqlParameters.Stamp, '2026-01-01T00:00:00.000Z');
  const second = await extractQuickSight(mock({ datasource: stamped('2026-02-01T00:00:00.000Z') }), { ...options, previous: first.manifest });
  assert.equal(second.manifest.diff.changed.length, 1);
  assert.equal(second.manifest.diff.unchanged.length, 3);
  const same = await extractQuickSight(mock({ datasource: stamped('2026-01-01T00:00:00.000Z') }), { ...options, previous: first.manifest });
  assert.equal(same.manifest.diff.unchanged.length, 4);
});
test('an invalid SDK Date fails the asset closed, never silently (#404)', async () => {
  const bad = structuredClone(analysis);
  bad.Definition.ParameterDeclarations = [{ DateTimeParameterDeclaration: { Name: 'when', ParameterValueType: 'SINGLE_VALUED', DefaultValues: { StaticValues: [new Date(NaN)] } } }];
  const result = await extractQuickSight(mock({ analysis: bad }), options);
  assert.equal(result.manifest.assets.filter(a => a.state === 'failed-closed').length, 1);
  assert.ok(result.bundle.members.every(m => m.resource.resourceType !== 'analysis'));
});
test('selections include dependencies; missing selections fail rather than silently omitting', async () => {
  const result = await extractQuickSight(mock(), { ...options, selection: [{ kind: 'analysis', id: 'example-analysis' }] });
  assert.deepEqual(result.bundle.members.map(m => m.resource.resourceType), ['analysis', 'dataset', 'datasource']);
  await assert.rejects(extractQuickSight(mock(), { ...options, selection: [{ kind: 'analysis', id: 'absent' }] }), /EXTRACTION_SELECTION_NOT_FOUND/);
});
test('member limit applies to the selection and its dependencies, not the whole inventory (#403)', async () => {
  const many = {
    async list(kind) {
      if (kind === 'dataset') return { DataSetSummaries: [{ DataSetId: 'example-dataset' }, ...Array.from({ length: 1000 }, (_, i) => ({ DataSetId: `other-${i}` }))] };
      if (kind === 'analysis') return { AnalysisSummaryList: [] };
      return { DashboardSummaryList: [] };
    },
    async describe(kind) { return structuredClone(response[kind]); },
  };
  const result = await extractQuickSight(many, { ...options, selection: [{ kind: 'dataset', id: 'example-dataset' }] });
  assert.deepEqual(result.bundle.members.map(m => m.resource.resourceType), ['dataset', 'datasource']);
  // With no selection every inventoried asset is selected, so the same
  // inventory still aborts at the member limit.
  await assert.rejects(extractQuickSight(many, options), /EXTRACTION_ASSET_LIMIT/);
});
test('no-selection overflow aborts from inventory alone, before any Describe (#403 review)', async () => {
  let describes = 0;
  const many = {
    async list(kind) {
      if (kind === 'dataset') return { DataSetSummaries: Array.from({ length: 1001 }, (_, i) => ({ DataSetId: `asset-${i}` })) };
      if (kind === 'analysis') return { AnalysisSummaryList: [] };
      return { DashboardSummaryList: [] };
    },
    async describe(kind) { describes++; return structuredClone(response[kind]); },
  };
  await assert.rejects(extractQuickSight(many, options), /EXTRACTION_ASSET_LIMIT/);
  assert.equal(describes, 0);
});
test('unselected overflow stops at the first proven row, without reading further pages or kinds (#438)', async () => {
  let lists = 0;
  const many = {
    async list(kind) {
      lists++;
      if (kind === 'analysis') return { AnalysisSummaryList: Array.from({ length: 1001 }, (_, i) => ({ AnalysisId: `asset-${i}` })), NextToken: 'more-pages' };
      return kind === 'dashboard' ? { DashboardSummaryList: [] } : { DataSetSummaries: [] };
    },
    async describe() { assert.fail('overflow must abort before Describe'); },
  };
  await assert.rejects(extractQuickSight(many, options), /EXTRACTION_ASSET_LIMIT/);
  assert.equal(lists, 1);
});
test('the shared serializer is byte-identical to JSON.stringify and stops at its cap (#438)', () => {
  const value = { z: [1, 'x\ny', null, { deep: [] }], a: {}, when: new Date('2026-01-02T03:04:05.000Z'), skip: undefined, neg: -0, big: 1e21, inf: Infinity };
  const expected = JSON.stringify(value, null, 2);
  assert.equal(serializePrettyCapped(value, Number.POSITIVE_INFINITY), expected);
  assert.equal(serializePrettyCapped(value, Buffer.byteLength(expected)), expected);
  assert.throws(() => serializePrettyCapped(value, Buffer.byteLength(expected) - 1), new RegExp(SERIALIZE_BYTE_LIMIT));
  assert.throws(() => serializePrettyCapped({ huge: 'x'.repeat(100000) }, 64), new RegExp(SERIALIZE_BYTE_LIMIT));
  // Array holes are `null`, never skipped (Codex review of #438).
  for (const sparse of [[, 1], Array(2), { holes: [,] }]) assert.equal(serializePrettyCapped(sparse, Number.POSITIVE_INFINITY), JSON.stringify(sparse, null, 2));
  // Strings longer than one slice, with a surrogate pair and a lone
  // surrogate straddling slice boundaries, escape identically.
  const long = 'a'.repeat(4095) + '\u{1F600}' + 'b'.repeat(5000) + '"\n\\' + 'c'.repeat(9000) + '\uD800' + 'd'.repeat(5000);
  assert.equal(serializePrettyCapped({ long }, Number.POSITIVE_INFINITY), JSON.stringify({ long }, null, 2));
  assert.equal(serializePrettyCapped({ [long]: 1 }, Number.POSITIVE_INFINITY), JSON.stringify({ [long]: 1 }, null, 2));
  // Boxed BigInt throws like native JSON instead of emitting an object.
  assert.throws(() => serializePrettyCapped({ n: Object(1n) }, Number.POSITIVE_INFINITY), TypeError);
});
test('rows past the proven overflow are never normalized; a selected run still reaches them (#438 review)', async () => {
  const page = { AnalysisSummaryList: [...Array.from({ length: 1001 }, (_, i) => ({ AnalysisId: `asset-${i}` })), { AnalysisId: 'bad-row', When: new Date(NaN) }] };
  const client = {
    async list(kind) { return kind === 'analysis' ? page : kind === 'dashboard' ? { DashboardSummaryList: [] } : { DataSetSummaries: [] }; },
    async describe() { assert.fail('no Describe expected'); },
  };
  await assert.rejects(extractQuickSight(client, options), /EXTRACTION_ASSET_LIMIT/);
  await assert.rejects(extractQuickSight(client, { ...options, selection: [{ kind: 'analysis', id: 'asset-0' }] }), /EXTRACTION_LIST_FAILED/);
});
test('a single asset that alone exceeds the written limit aborts with EXTRACTION_OUTPUT_LIMIT (#403 review)', async () => {
  const table = dataset.DataSet.PhysicalTableMap.CaseSensitive_Table_ID;
  const client = {
    async list(kind) {
      if (kind === 'dataset') return { DataSetSummaries: [{ DataSetId: 'huge-dataset' }] };
      if (kind === 'analysis') return { AnalysisSummaryList: [] };
      return { DashboardSummaryList: [] };
    },
    async describe(kind) {
      if (kind === 'datasource') return structuredClone(source);
      const raw = structuredClone(dataset); raw.DataSet.DataSetId = 'huge-dataset';
      raw.DataSet.PhysicalTableMap = Object.fromEntries(Array.from({ length: 70000 }, (_, i) => [`table-${i}`, structuredClone(table)]));
      return raw;
    },
  };
  await assert.rejects(extractQuickSight(client, { ...options, selection: [{ kind: 'dataset', id: 'huge-dataset' }] }), /EXTRACTION_OUTPUT_LIMIT/);
});
test('written byte accounting matches the serialized bundle exactly (#403)', async () => {
  const result = await extractQuickSight(mock(), options);
  const written = bundle => Buffer.byteLength(JSON.stringify(bundle, null, 2) + '\n');
  assert.equal(bundleWrittenBytes(result.bundle.members), written(result.bundle));
  assert.equal(bundleWrittenBytes(result.bundle.members.slice(0, 1)), written({ members: result.bundle.members.slice(0, 1) }));
  assert.equal(bundleWrittenBytes([]), written({ members: [] }));
});
test('running byte budget stops an oversized bundle before whole-bundle serialization (#403)', async () => {
  // Bulk comes from many small physical tables, not long strings: the
  // credential scanner's cost grows steeply on very long single strings.
  const table = dataset.DataSet.PhysicalTableMap.CaseSensitive_Table_ID;
  const client = {
    async list(kind) {
      if (kind === 'dataset') return { DataSetSummaries: Array.from({ length: 120 }, (_, i) => ({ DataSetId: `big-${i}` })) };
      if (kind === 'analysis') return { AnalysisSummaryList: [] };
      return { DashboardSummaryList: [] };
    },
    async describe(kind, id) {
      if (kind === 'datasource') return structuredClone(source);
      const raw = structuredClone(dataset); raw.DataSet.DataSetId = id;
      raw.DataSet.PhysicalTableMap = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`table-${i}`, structuredClone(table)]));
      return raw;
    },
  };
  // 120 individually valid members stay far under the 1,000-member limit but
  // exceed the 16 MiB written-bundle limit in aggregate.
  await assert.rejects(extractQuickSight(client, options), /EXTRACTION_OUTPUT_LIMIT/);
});
test('repeat extraction diffs canonical content, ignores key order, and accepts previous import snapshot', async () => {
  assert.equal(canonical({ 'ä': 3, a: 2, Z: 1 }), '{"Z":1,"a":2,"ä":3}');
  const first = await extractQuickSight(mock(), options);
  const same = await extractQuickSight(mock(), { ...options, previous: serializeImportReport([], { manifest: first.manifest }) });
  assert.equal(same.manifest.diff.unchanged.length, 4);
  const changed = structuredClone(analysis); changed.Name = 'Changed title';
  const second = await extractQuickSight(mock({ analysis: changed }), { ...options, previous: first.manifest });
  assert.equal(second.manifest.diff.changed.length, 1); assert.equal(second.manifest.diff.unchanged.length, 3);
  const reordered = Object.fromEntries(Object.entries(analysis).reverse());
  assert.equal((await extractQuickSight(mock({ analysis: reordered }), { ...options, previous: first.manifest })).manifest.diff.unchanged.length, 4);
  const selected = await extractQuickSight(mock(), { ...options, previous: first.manifest, selection: [{ kind: 'dataset', id: 'example-dataset' }] });
  assert.equal(selected.manifest.diff.removed.length, 2);
});
test('Describe errors are named, content-free failures; recovery is a change', async () => {
  const failed = await extractQuickSight(mock({ analysis: new Error('private-aws-error') }), options);
  assert.equal(failed.manifest.assets.filter(a => a.code === 'DESCRIBE_FAILED').length, 1);
  assert.doesNotMatch(JSON.stringify(failed), /private-aws-error/);
  const next = await extractQuickSight(mock(), { ...options, previous: failed.manifest });
  assert.equal(next.manifest.diff.changed.length, 1);
  assert.deepEqual(assetExportFallback, { available: false, code: 'ASSET_EXPORT_FALLBACK_MANUAL', requires: ['customer S3', 'customer-run asset export'], executesAwsCalls: false });
});
test('credentials, URI secrets, foreign dependencies and malformed Describe definitions fail closed', async () => {
  for (const change of [
    r => { r.Credentials = { SecretAccessKey: 'private-secret' }; },
    r => { r.Definition.SecretAccessKey = 'private-secret'; },
    r => { r.Definition.Options = { endpoint: 'https://user:password@example.invalid' }; },
    r => { r.Definition.DataSetIdentifierDeclarations[0].DataSetArn = 'arn:aws:quicksight:us-west-2:111111111111:dataset/foreign'; },
    r => { r.Definition.Sheets = 'invalid'; },
    r => { r.Errors = [{ Message: 'private error' }]; },
  ]) {
    const raw = structuredClone(analysis); change(raw);
    const client = mock({ analysis: raw }), result = await extractQuickSight(client, options);
    assert.equal(result.manifest.assets.filter(a => a.state === 'failed-closed').length, 1);
    assert.ok(result.bundle.members.every(m => m.resource.resourceType !== 'analysis'));
    assert.ok(!client.calls.some(c => c[2] === 'foreign'));
    assert.doesNotMatch(JSON.stringify(result), /private-secret|user:password|private error/);
  }
});
test('list failures, duplicate IDs and repeated page tokens abort the inventory', async () => {
  await assert.rejects(extractQuickSight({ ...mock(), list() { throw new Error('private list error'); } }, options), /EXTRACTION_LIST_FAILED/);
  await assert.rejects(extractQuickSight({ ...mock(), async list() { return { AnalysisSummaryList: [], NextToken: 'same' }; } }, options), /EXTRACTION_PAGINATION_INVALID/);
  await assert.rejects(extractQuickSight({ ...mock(), async list() { return { AnalysisSummaryList: [{ AnalysisId: 'same' }, { AnalysisId: 'same' }] }; } }, options), /EXTRACTION_DUPLICATE_ASSET/);
  await assert.rejects(extractQuickSight({ ...mock(), async list() { return { AnalysisSummaryList: [{ AnalysisId: '../escape' }] }; } }, options), /EXTRACTION_ID_INVALID/);
});
test('local files are private, parseable, credential-free and never overwritten or followed through symlinks', async t => {
  const root = await temp(t), out = join(root, 'first'), result = await extractQuickSight(mock(), options);
  await writeExtraction(out, result);
  assert.deepEqual((await readdir(out)).sort(), ['bundle.json', 'manifest.json']);
  assert.equal((await stat(out)).mode & 0o777, 0o700);
  assert.equal((await stat(join(out, 'bundle.json'))).mode & 0o777, 0o600);
  assert.deepEqual(await readPrevious(join(out, 'manifest.json')), result.manifest);
  await assert.rejects(writeExtraction(out, result), /LOCAL_OUTPUT_EXISTS/);
  await symlink(root, join(root, 'link'));
  await assert.rejects(writeExtraction(join(root, 'link', 'second'), result), /LOCAL_SYMLINK_REFUSED/);
  await assert.rejects(writeExtraction('https://example.invalid/output', result), /LOCAL_PATH_REQUIRED/);
  const malicious = structuredClone(result); malicious.bundle.members[0].resource.password = 'private-secret';
  await assert.rejects(writeExtraction(join(root, 'unsafe'), malicious), /CREDENTIAL_MATERIAL_REFUSED/);
  // The written bundle is exactly the pretty serialization the extractor
  // measured, byte for byte (#438: one shared serializer).
  assert.equal(await readFile(join(out, 'bundle.json'), 'utf8'), JSON.stringify(result.bundle, null, 2) + '\n');
  // An over-limit bundle is rejected at the reader's byte limit by the
  // capped serializer, before any output directory is created (#438).
  // Bulk from numbers, not strings: the credential scanner's cost grows
  // steeply (quadratically) on long strings, while numbers scan instantly
  // and still serialize to well over the 16 MiB bundle limit.
  const oversized = structuredClone(result); oversized.bundle.members[0].resource.bulk = Array.from({ length: 1200000 }, (_, i) => i);
  await assert.rejects(writeExtraction(join(root, 'oversized'), oversized), /EXTRACTION_OUTPUT_LIMIT/);
  await assert.rejects(stat(join(root, 'oversized')), /ENOENT/);
  const bad = join(root, 'bad.json'); await writeFile(bad, JSON.stringify({ ...result.manifest, credentials: 'private-secret' }));
  await assert.rejects(readPrevious(bad), /MIGRATION_MANIFEST_INVALID/);
});
test('CLI refuses credential flags before client creation; environment credentials are never persisted', async t => {
  const root = await temp(t), output = [], errors = [], io = { out: s => output.push(s), error: s => errors.push(s) };
  let calls = 0;
  const factory = async (account, region) => { calls++; assert.equal(account, options.accountId); assert.equal(region, options.region); return mock(); };
  const env = { AWS_ACCOUNT_ID: options.accountId, AWS_REGION: options.region, AWS_SECRET_ACCESS_KEY: 'test-environment-secret', AWS_SESSION_TOKEN: 'test-session-token' };
  assert.equal(await runCli(['--out', join(root, 'out'), '--access-key', 'test-cli-secret'], env, io, factory), 1);
  assert.equal(calls, 0);
  assert.equal(await runCli(['--out', 's3://bucket'], env, io, factory), 1); assert.equal(calls, 0);
  assert.equal(await runCli(['--out', join(root, 'out')], env, io, factory), 0);
  assert.equal(calls, 1);
  for (const name of ['bundle.json', 'manifest.json']) assert.doesNotMatch(await readFile(join(root, 'out', name), 'utf8'), /test-environment-secret|test-session-token|test-cli-secret/);
  assert.doesNotMatch(output.join('') + errors.join(''), /test-environment-secret|test-session-token|test-cli-secret/);
  assert.equal(await runCli(['--out', join(root, 'failed')], env, io, async () => mock({ analysis: new Error('private') })), 2);
  assert.equal(await runCli(['--out', join(root, 'fatal')], env, io, async () => { throw new Error('private-provider-error'); }), 1);
  assert.doesNotMatch(errors.join(''), /private-provider-error/);
});
test('SDK adapter sends only the seven policy-authorized List/Describe commands', async () => {
  const calls = [], reader = awsReader(options.accountId, options.region, { async send(command) { calls.push(command); return {}; } });
  for (const kind of ['analysis', 'dashboard', 'dataset']) await reader.list(kind, 'page');
  for (const kind of ['analysis', 'dashboard', 'dataset', 'datasource']) await reader.describe(kind, 'example');
  reader.close();
  const policy = JSON.parse(await readFile(new URL('../policy/read-only.json', import.meta.url), 'utf8'));
  const actions = policy.Statement.flatMap(s => s.Action).sort();
  assert.deepEqual(calls.map(c => `quicksight:${c.constructor.name.replace(/Command$/, '')}`).sort(), actions);
  assert.ok(actions.every(a => /^quicksight:(List|Describe)/.test(a)));
  assert.ok(calls.every(c => c.input.AwsAccountId === options.accountId && !('Credentials' in c.input)));
  assert.equal(calls[0].input.NextToken, 'page');
});
test('JSON bundle envelope validates member paths, duplicates and extra envelope keys', () => {
  const member = { path: 'analysis/a.json', resource: { resourceType: 'analysis', analysisId: 'a', name: 'a', definition: { dataSetIdentifierDeclarations: [] } } };
  const parse = raw => parseBundleJson(Buffer.from(JSON.stringify(raw)));
  assert.equal(parse({ members: [member] }).members.length, 1);
  for (const raw of [{ members: [] }, { members: [member, member] }, { members: [{ ...member, path: '../a.json' }] }, { members: [member], credentials: 'x' }]) assert.throws(() => parse(raw));
});
test('help and shipped policy never create a client; input/versions fail before SDK calls', async t => {
  const root = await temp(t), out = [], io = { out: s => out.push(s), error() {} };
  const never = async () => { assert.fail('must not create an AWS client'); };
  assert.equal(await runCli(['--help'], {}, io, never), 0);
  assert.match(out[0], /AWS_PROFILE\/SSO/);
  assert.equal(await runCli(['--policy'], {}, io, never), 0);
  assert.equal(JSON.parse(out[1]).Statement.length, 2);
  for (const args of [[], ['--out', join(root, 'no-config')], ['--namespace', 'default'], ['--out', 'one', '--out', 'two']]) assert.equal(await runCli(args, {}, io, never), 1);
  const path = join(root, 'future.json'); await writeFile(path, '{"schemaVersion":2}');
  assert.equal(await runCli(['--out', join(root, 'no-read'), '--previous', path], { AWS_ACCOUNT_ID: options.accountId, AWS_REGION: options.region }, io, never), 1);
  const client = mock(); await assert.rejects(extractQuickSight(client, { ...options, previous: { schemaVersion: 2 } }), /MIGRATION_MANIFEST_INVALID/);
  assert.equal(client.calls.length, 0);
});
test('empty inventory and wholly failed selection write explicit manifests without inventing assets', async t => {
  const root = await temp(t), empty = await extractQuickSight({ async list(kind) { return { [kind === 'analysis' ? 'AnalysisSummaryList' : kind === 'dashboard' ? 'DashboardSummaryList' : 'DataSetSummaries']: [] }; }, async describe() { assert.fail('empty inventory'); } }, options);
  assert.equal(empty.manifest.assets.length, 0);
  await writeExtraction(join(root, 'empty'), empty);
  assert.deepEqual(parseExtractionManifest(await readPrevious(join(root, 'empty', 'manifest.json'))), empty.manifest);
  const failed = await extractQuickSight(mock({ analysis: new Error('synthetic failure') }), { ...options, selection: [{ kind: 'analysis', id: 'example-analysis' }] });
  assert.equal(failed.bundle.members.length, 0); assert.equal(failed.manifest.assets[0].state, 'failed-closed');
  await writeExtraction(join(root, 'failed'), failed);
});
