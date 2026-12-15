import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../ops/serverless/release-manifest.mjs';
import { checkMarketingApproval, marketingChanges, siteFiles, validateMarketing } from '../ops/serverless/marketing-release.mjs';

const previous = 'a'.repeat(40), source = 'b'.repeat(40);
const old = digest('old'), selected = digest('manifest'), config = digest('deployment');
function example() {
  const files = Object.fromEntries(siteFiles.map(k => [k, old]));
  const current = { source: 'c'.repeat(40), marketing: { source: previous, manifest: old }, compatibility: old,
    id: old, files: { ...files, 'index.html': old, 'marketing/demo/index.html': old, 'marketing/demo/app.js': old } };
  const m = { kind:'marketing', version:1, source, base:previous, workflow:'.github/workflows/ci.yml',
    ref:'refs/heads/master', runId:'43', repository:'test/repo', artifacts:{'marketing.tar.gz':old},
    files: { ...files, 'marketing/index.html': digest('new'), 'marketing/assets/hero.mp4': digest('media') } };
  const approval = { kind:'marketing', version:1, source, configuration:config, current:old, manifest:selected, expiresAt:2000 };
  return { m, approval, current };
}
test('marketing publishes only content deltas, then HTML, against the deployed marketing source', () => {
  const { m, current, approval } = example();
  checkMarketingApproval(approval, m, selected, config, current, 1000);
  assert.deepEqual(marketingChanges(m, current), ['marketing/assets/hero.mp4', 'marketing/index.html']);
  for (const patch of [{ base:source }, { kind:'runtime' }, { ref:'refs/heads/other' }, { artifacts:{} },
    { files: { ...m.files, 'marketing/demo/app.js': old } }, { files: { ...m.files, 'index.html':old } }, { files:{} }]) {
    assert.throws(() => validateMarketing({ ...m, ...patch }), /MARKETING_MANIFEST/);
  }
  for (const patch of [{source: previous}, {current: selected}, {configuration: old}, {kind:'application'},
    {manifest: old}, {expiresAt:1000}, {expiresAt:36000000}]) {
    assert.throws(() => checkMarketingApproval({ ...approval, ...patch },m,selected,config,current,1000), /APPROVAL/);
  }
  assert.throws(() => marketingChanges(m,{ ...current, marketing:{ ...current.marketing, source } }), /PREDECESSOR/);
  delete current.files['marketing/demo/app.js'];
  assert.throws(() => marketingChanges(m, current), /PREDECESSOR/);
});
