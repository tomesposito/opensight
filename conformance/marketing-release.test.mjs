import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../ops/serverless/release-manifest.mjs';
import { checkMarketingApproval, marketingChanges, siteFiles, validateMarketing } from '../ops/serverless/marketing-release.mjs';

import { promoteMarketing } from '../ops/serverless/marketing-promotion.mjs';
import { releaseRequest, promoteApproved } from '../ops/serverless/release-request-flow.mjs';
import { requestBody, requestRunName } from '../ops/serverless/release-request-policy.mjs';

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
  assert.throws(() => marketingChanges({ ...m, files: { ...m.files, 'marketing/404.html': digest('changed') } }, current), /EDGE_ROLLOUT/);
  delete current.files['marketing/demo/app.js'];
  assert.throws(() => marketingChanges(m, current), /PREDECESSOR/);
});

function operation() {
  const {m, current, approval} = example();
  const data = new Map([['marketing/index.html',Buffer.from('new')],['marketing/assets/hero.mp4',Buffer.from('media')]]);
  const backup = new Map(), live = new Map([...data.keys()].map(n => [n, Buffer.from('old')]));
  const events = [], record = {};
  const input = { manifest: m, selected, configuration: config, current, content: data };
  const io = {
    assertBase() { assert.equal(current.id, old); },
    approval: () => ({ ...approval, expiresAt: Date.now()+60000 }),
    read: n => live.get(n),
    backup: (n,b) => backup.set(n,b),
    restore: n => backup.get(n),
    phase: p => events.push(p),
    publish(names, hashes, read) {
      for (const n of names) {
        assert.equal(digest(read(n)), hashes[n]);
        live.set(n, read(n));
        events.push(n);
      }
    },
    verify: async (files, names) => {
      for (const name of names) assert.equal(digest(live.get(name)),files[name]);
    },
    record: next => { record.next = next; },
    commit: next => { assert.equal(next, record.next); record.committed = true; },
    finish: p => events.push(p),
  };
  return { input, io, events, live, record };
}
test('composite promotion preserves the exact runtime, demo and predecessor, publishing HTML last', async () => {
  const { input, io, events, record } = operation();
  const next = await promoteMarketing(input, io);
  assert.equal(record.committed, true);
  assert.deepEqual(next, { ...input.current, id:selected, previous:old, files:{...input.current.files, ...input.manifest.files},
    marketing:{ source, manifest:selected }, completedAt:next.completedAt });
  assert.deepEqual(events, ['publishing-marketing','marketing/assets/hero.mp4','marketing/index.html',
    'verifying-marketing','committing-marketing','complete']);
});
test('origin drift, damaged backup, expiry or stale pointer prevents any write', async () => {
  for (const mutate of [
    io => io.read = () => Buffer.from('drift'), io => io.restore = () => Buffer.from('corrupt'),
    io => io.approval = () => undefined, io => io.assertBase = () => { throw Error('MOVED'); },
  ]) {
    const {input,io,events} = operation();
    mutate(io);
    await assert.rejects(promoteMarketing(input, io));
    assert.deepEqual(events,['rolled-back']);
  }
});
test('failed public verification restores verified bytes before releasing the lock', async () => {
  const {input,io,events,live,record} = operation();
  const verify = io.verify;
  io.verify = async (files,changes) => {
    if (files !== input.current.files) throw Error('CDN_MISMATCH');
    await verify(files,changes);
  };
  await assert.rejects(promoteMarketing(input,io),/CDN_MISMATCH/);
  assert.equal(events.at(-1),'rolled-back');
  assert.equal(record.committed,undefined);
  for (const b of live.values()) assert.equal(digest(b),old);
});
test('uncertain commit and failed recovery keep the lock and never claim rollback', async () => {
  for (const commit of [true,false]) {
    const {input,io,events} = operation();
    io[commit ? 'commit' : 'verify'] = () => { throw Error('TIMEOUT'); };
    await assert.rejects(promoteMarketing(input,io), commit ? /COMMIT_RECONCILIATION/ : /RECOVERY_REQUIRED/);
    assert.ok(!events.includes('rolled-back') && !events.includes('complete'));
    assert.equal(events.includes('restoring-marketing'), !commit);
  }
});

test('operator follow-through checks both sources and resumes after lost dispatch without sending it twice', async () => {
  const {m,current,approval} = example();
  const req = { ...requestBody(source,selected,true), id:12, sha:source, repository_url:'https://api.github.com/repos/test/repo' };
  let saved, attempts = 0, observed = 0, finished = false;
  const io = {
    repository:'test/repo', verify: async (sha,hash,marketing) => {
      assert.equal(marketing,true); return { manifest:m, digest:selected };
    },
    createRequest: async body => { assert.equal(body.payload.kind,'opensight-marketing-request'); return req; },
    getRequest: async () => req, status: async () => {}, load: async () => saved,
    save: async (id,v) => { saved=v; }, authority: async () => ({current,configuration:config}),
    approve: async () => {}, approval: async () => ({...approval,expiresAt:Date.now()+60000}),
    checkDispatcher: async () => {},
    dispatch: async () => { assert.ok(saved.token); attempts++; throw Error('RESPONSE_LOST'); },
    runs: async () => finished ? [{id:1, display_title:requestRunName(saved.token), event:'workflow_dispatch',
      head_branch:'master', path:'.github/workflows/deploy.yml', run_attempt:1,
      created_at:new Date(saved.attemptedAt).toISOString(), status:'completed', conclusion:'success'}] : [],
    observe: async () => ({current:{...current,id:selected,previous:old,marketing:{source,manifest:selected}},
      observation:{ runtimeSource:current.source, marketingSource:source, observedAt:new Date().toISOString() }}),
    publishObservation: async () => { observed++; },
  };
  await releaseRequest('request-marketing',source,io);
  await assert.rejects(promoteApproved('12',io), /APPROVAL_REQUIRED/);
  await releaseRequest('approve','12',io);
  await assert.rejects(promoteApproved('12',io,async()=>{},1), /RECONCILIATION_PENDING/);
  await assert.rejects(promoteApproved('12',io,async()=>{},2), /RECONCILIATION_PENDING/);
  finished = true;
  const expected = saved.runtimeSource;
  saved.runtimeSource = source;
  await assert.rejects(promoteApproved('12',io), /NOT_CURRENT/);
  saved.runtimeSource = expected;
  assert.equal((await promoteApproved('12',io)).stage,'deployed');
  assert.equal(observed,1);
  assert.equal(attempts,1);
});
