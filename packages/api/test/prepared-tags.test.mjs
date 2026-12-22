import test from 'node:test';
import assert from 'node:assert/strict';
import { HostedData } from '../dist/hosted-data.js';
import { HostedPrep } from '../dist/hosted-prep.js';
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
