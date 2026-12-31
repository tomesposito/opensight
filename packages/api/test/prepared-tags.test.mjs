import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostedData } from '../dist/hosted-data.js';
import { HostedPrep } from '../dist/hosted-prep.js';
import { fixture, request } from './embed-full-app-helpers.mjs';
import { sourceFixture, upload } from './source-helpers.mjs';

const rule = { TagKey: 'region', ColumnName: 'region', TagMultiValueDelimiter: '|', MatchAllValue: '*' };
const config = { Status: 'ENABLED', TagRules: [rule], TagRuleConfigurations: [['region']] };
const invalid = { status: 403, code: 'EMBED_TAG_CONFIGURATION_REQUIRED' };

test('#502 hosted prep saves and imports validated output tag rules and keeps them across pipeline edits', async t => {
  const f = await sourceFixture(t), context = await f.login();
  const prep = new HostedPrep(new HostedData(f.sources, undefined, f.budgets));
  const source = await f.sources.upload(context, upload());
  const input = { name: 'Regional data', pipeline: { version: 1, input: source.id, steps: [] }, expectedVersion: 0 };
  const saved = await prep.save(context, 'direct', { ...input, RowLevelPermissionTagConfiguration: config });
  assert.deepEqual(saved.resource.RowLevelPermissionTagConfiguration, config);
  await prep.save(context, 'direct', { ...input, expectedVersion: 1 });
  assert.deepEqual((await prep.get(context, 'direct')).resource.RowLevelPermissionTagConfiguration, config);
  const { RowLevelPermissionTagConfiguration, ...resource } = saved.resource;
  await prep.import(context, { resource: { ...resource, dataSetId: 'imported', rowLevelPermissionTagConfiguration: {
    status: 'ENABLED', tagRules: [{ tagKey: 'region', columnName: 'region', tagMultiValueDelimiter: '|', matchAllValue: '*' }], tagRuleConfigurations: [['region']],
  } }, expectedVersion: 0 });
  assert.deepEqual((await prep.get(context, 'imported')).resource.RowLevelPermissionTagConfiguration, config);

  const replace = changes => prep.import(context, { resource: { ...saved.resource, ...changes }, expectedVersion: 2 });
  for (const key of ['rowLevelPermissionDataSet', 'columnLevelPermissionRules', 'RowLevelPermissionDataSet', 'ColumnLevelPermissionRules']) {
    await assert.rejects(replace({ [key]: {} }), { status: 403, code: 'PREP_SECURITY_REJECTED' });
  }
  await assert.rejects(replace({ rowLevelPermissionTagConfiguration: config }), invalid);
  for (const bad of [null, {}, { ...config, Status: 'DISABLED' }, { ...config, status: 'ENABLED' }, { ...config, unknown: true },
    { ...config, TagRules: [null] }, { ...config, TagRules: [rule, rule] }, { ...config, TagRuleConfigurations: [['other']] },
    { ...config, TagRules: [rule, { TagKey: 'other', ColumnName: 'missing' }] }]) {
    await assert.rejects(replace({ RowLevelPermissionTagConfiguration: bad }), invalid);
  }
  const pipeline = { ...input.pipeline, steps: [{ id: 'amount', kind: 'select', config: { columns: ['amount'] } }] };
  await assert.rejects(prep.save(context, 'direct', { ...input, pipeline, expectedVersion: 2 }), invalid);
  assert.equal((await prep.get(context, 'direct')).version, 2);
});

const claims = {
  Status: 'ENABLED',
  TagRules: [
    { TagKey: 'id', ColumnName: 'account', MatchAllValue: '*' },
    { TagKey: 'rate', ColumnName: 'rate' },
    { TagKey: 'ids', ColumnName: 'account', TagMultiValueDelimiter: '|' },
    { TagKey: 'rates', ColumnName: 'rate', TagMultiValueDelimiter: '|' },
    { TagKey: 'code', ColumnName: 'code' },
    { TagKey: 'day', ColumnName: 'day' },
  ],
  TagRuleConfigurations: [['id'], ['rate'], ['ids'], ['rates'], ['code'], ['day']],
};

async function taggedOutput(f) {
  const context = await f.context(), prep = new HostedPrep(new HostedData(f.sources, undefined, f.budgets));
  const csv = 'number,rate,amount,code,day,active\n42,5.25,10,042,2026-01-01,true\n7,42.5,20,0042,2026-01-02,false\n-3,-1.5,30,other,2026-01-03,true\n';
  const source = await f.sources.upload(context, { ...upload(), base64: Buffer.from(csv).toString('base64') });
  const pipeline = { version: 1, input: source.id, steps: [{ id: 'rename', kind: 'rename', config: { column: 'number', name: 'account' } }] };
  const input = { name: 'Accounts', pipeline, expectedVersion: 0 };
  const { resource } = await prep.save(context, 'accounts', { ...input, RowLevelPermissionTagConfiguration: claims });
  return { prep, input, resource };
}

const view = (f, Key, Value) => f.open('/data', { SessionTags: [{ Key, Value }] });
const total = { dimensions: [], measures: [{ fieldId: 'amount', columnName: 'amount', aggregation: 'SUM' }], filters: [] };
async function assertTotal(frame, path, amount) {
  const query = await frame.app(`${path}/query`, 'POST', total);
  assert.equal(query.status, 200, JSON.stringify(query.body));
  assert.deepEqual(query.body.rows, [{ amount }]);
}
function assertInvalid(response) {
  assert.equal(response.status, invalid.status, JSON.stringify(response.body));
  assert.equal(response.body.errorCode, invalid.code);
}

for (const mode of ['DIRECT_QUERY', 'BLAZE', 'STORED']) test(`#568 ${mode} filters prepared rows and totals by numeric session tags`, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'opensight-568-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const f = await fixture(t, { OPENSIGHT_STORED_TABLES_PATH: directory });
  await taggedOutput(f);
  const path = '/api/datasets/accounts';
  if (mode !== 'DIRECT_QUERY') {
    const auth = `Bearer ${(await f.login()).token}`;
    const configured = await f.call(`${path}/execution`, 'PUT', { mode, intervalMinutes: null, expectedVersion: 1 }, auth);
    assert.equal(configured.status, 200, JSON.stringify(configured.body));
    const built = await f.call(`${path}/${mode === 'BLAZE' ? 'refresh' : 'publish'}`, 'POST', {}, auth);
    assert.equal(built.status, 200, JSON.stringify(built.body));
  }
  for (const [key, value, amounts] of [['id', '42', [10]], ['rate', '42.5', [20]]]) {
    const frame = await view(f, key, value);
    const rows = await frame.app(`${path}/rows`);
    assert.equal(rows.status, 200, JSON.stringify(rows.body));
    assert.deepEqual(rows.body.rows.map(row => row.amount), amounts);
    assert.equal(rows.body.rowCount, amounts.length);
  }
  await assertTotal(await view(f, 'ids', '42|-3'), path, 40);
  await assertTotal(await view(f, 'rates', '42.5|-1.5'), path, 50);
  const malformed = await view(f, 'ids', '42|7x');
  assertInvalid(await malformed.app(`${path}/rows`));
  assertInvalid(await malformed.app(`${path}/query`, 'POST', total));
});

test('#568 import binds numeric rules, keeps string and ISO date semantics and rejects Boolean rules like save', async t => {
  const f = await fixture(t), { prep, input, resource } = await taggedOutput(f), context = await f.context();
  const { RowLevelPermissionTagConfiguration, ...bundle } = resource;
  const imported = tags => prep.import(context, { resource: { ...bundle, dataSetId: 'imported', rowLevelPermissionTagConfiguration: tags }, expectedVersion: 0 });
  const boolean = { Status: 'ENABLED', TagRules: [{ TagKey: 'active', ColumnName: 'active' }] };
  await assert.rejects(prep.save(context, 'bool', { ...input, RowLevelPermissionTagConfiguration: boolean }), invalid);
  await assert.rejects(imported(boolean), invalid);
  await imported({ status: 'ENABLED', tagRules: [{ tagKey: 'id', columnName: 'account' }] });
  await assertTotal(await view(f, 'id', '42'), '/api/datasets/imported', 10);
  for (const [key, value, amount] of [['code', '042', 10], ['code', '0042', 20], ['day', '2026-01-03', 30], ['id', '*', 60]]) {
    await assertTotal(await view(f, key, value), '/api/datasets/accounts', amount);
  }
});

test('#568 malformed values deny access at schema admission, even with a valid OR alternative', async t => {
  const f = await fixture(t);
  const { prep } = await taggedOutput(f);
  await assert.rejects(f.issue({ ...request('/data'), SessionTags: [{ Key: 'id', Value: '' }] }), { status: 400, code: 'EMBED_REQUEST_INVALID' });
  for (const [Key, Value] of [['id', 'abc'], ['id', '42x'], ['id', '42.5'], ['id', '9007199254740992'], ['id', '42.000000000000001'],
    ['id', ' 42'], ['id', '0x2a'], ['ids', '42||7'], ['rates', '42.5|'], ['rate', '1e999'], ['rate', 'NaN'], ['rate', ' '],
    ['rate', '42.5x'], ['day', '2026-02-30']]) {
    const issued = await f.issue({ ...request('/data'), SessionTags: [{ Key, Value }, { Key: 'code', Value: '042' }] });
    const { context } = await f.sessions.verify(issued.sessionId, (await f.redeem(issued)).credential);
    await assert.rejects(prep.get(context, 'accounts'), invalid, `${Key}=${Value}`);
  }
});
