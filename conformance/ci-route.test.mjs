import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { helpHistoryOnly, marketingOnly, verifiedPR } from '../ops/serverless/ci-route.mjs';

test('#554 the signed notes update can only append the immediate deployment to existing help pages', () => {
  const history = JSON.parse(readFileSync('docs/help/releases.json', 'utf8'));
  const records = history.filter(item => !item.pending);
  const previous = records.slice(0, -1);
  const base = records.at(-1).source;
  const paths = ['docs/help/releases.json', 'site/help/releases/index.html', 'site/help/ask/index.html'];
  const eligible = (changed, after = records, before = previous) =>
    helpHistoryOnly(changed, base, ref => ref === base ? before : after);
  assert.ok(eligible(paths));
  assert.ok(!eligible(paths, [...previous, { pending: true, changes: records.at(-1).changes }]));
  assert.ok(eligible(paths.slice(0, 2)));
  assert.ok(!eligible(paths.slice(1)));
  assert.ok(!eligible([paths[0], paths[2]]));
  for (const other of ['docs/help/images.json', 'site/help/new/index.html', 'site/help/help.js',
    'site/pricing/index.html', 'ops/serverless/frontend-policy.mjs', 'site/help/../index.html']) {
    assert.ok(!eligible([...paths, other]), other);
  }
  assert.ok(!eligible(paths, previous));
  assert.ok(!eligible(paths, records, previous.slice(1)));
  assert.ok(!eligible(paths, records, previous.toReversed()));
  assert.ok(!eligible(paths, [...previous, { ...records.at(-1), changes: [] }]));
  assert.ok(!eligible(paths, [...previous, { ...records.at(-1), source: previous[0].source }]));
  assert.ok(!helpHistoryOnly(paths, base, () => { throw Error('missing history'); }));
});

test('only published marketing files with optional check, tour or doc changes use the static path', () => {
  assert.ok(marketingOnly(['site/index.html', 'site/assets/hero.mp4', 'docs/site.md',
    'packages/web/scripts/marketing-tour/check.mjs', 'site/site-hygiene.test.mjs']));
  assert.ok(!marketingOnly(['docs/site.md']));
  for (const file of ['packages/web/src/Author.tsx', 'ops/serverless/edge-static.js', 'site/demo/index.html', 'site/404.html',
    'site/check.mjs', 'docs/../ops/hidden.md', 'site/new.png', 'package-lock.json', '.github/workflows/ci.yml']) {
    assert.ok(!marketingOnly(['site/index.html', file]), file);
  }
});

function proof() {
  const repo = 'example/project', head = 'a'.repeat(40), base = 'b'.repeat(40), tree = 'c'.repeat(40), sha = 'd'.repeat(40);
  const repository = { full_name: repo, id: 11 };
  const now = Date.now(), workflow = 7;
  const commit = 'e'.repeat(40);
  const pr = { number: 5, merge_commit_sha: commit, merged_at: new Date(now).toISOString(), base: { ref: 'master', sha: base, repo: {id: 11} }, head: { sha: head, repo: {id: 11} } };
  const runs = [{ id: 42, workflow_id: workflow, event: 'pull_request', path: '.github/workflows/ci.yml', repository,
    head_sha: head, head_repository: { ...repository }, updated_at: new Date(now).toISOString(), status: 'completed',
    conclusion: 'success', run_attempt: 1, pull_requests: [] }];
  const jobs = ['audit','compile','build','Suite api-1','Suite api-2','Suite api-3','Suite api-4','Suite other','Tested merge ' + sha + ' PR 5']
    .map(name => ({ name, run_id: 42, conclusion: 'success' }));
  return { repo, workflow, base, head, tree, commit, pulls: [pr], changed: ['packages/web/src/index.ts'], runs, jobs, now,
    merge: { sha, tree: { sha: tree }, parents: [{ sha: base }, { sha: head }] } };
}
test('reuse requires a recent successful run and the same tested merge, parents and job set', () => {
  assert.equal(verifiedPR(proof()), true);
  for (const mutate of [
    p => p.tree = p.head, p => p.merge.parents.reverse(), p => p.head = p.base,
    p => p.changed.push('ops/serverless/Dockerfile'), p => p.changed.push('.github/workflows/ci.yml'),
    p => p.runs[0].head_repository.full_name = 'another/project', p => p.runs[0].run_attempt++,
    p => p.pulls[0].base.sha = p.head, p => p.pulls[0].number++, p => p.pulls[0].merged_at = null,
    p => p.pulls[0].merge_commit_sha = p.head, p => p.runs[0].pull_requests.push({number:9}), p => p.pulls.pop(), p => p.runs[0].conclusion = 'cancelled',
    p => p.jobs[3].conclusion = 'skipped', p => p.jobs[4].run_id++, p => p.jobs.pop(),
    p => p.jobs.push(p.jobs[3]), p => p.workflow++, p => p.now += 86400000, p => p.runs.push(p.runs[0]),
  ]) {
    const p = proof(); mutate(p);
    assert.equal(verifiedPR(p), false, String(mutate));
  }
});

test('the release gate binds the five jobs, isolated cache and trusted master publication', () => {
  const ci = readFileSync('.github/workflows/ci.yml','utf8');
  for (const text of ['group: [api-1, api-2, api-3, api-4, other]', 'name: Suite ${{ matrix.group }}',
    'name: Tested merge ${{ github.sha }}', "needs.suites.result == 'success'", "needs.plan.outputs.reuse == 'true'",
    "needs.audit.result == 'success'", "needs.marketing.result == 'success'", 'trusted-arm64', 'isolated-{0}',
    'subject-path: release/release.json', '--entrypoint node opensight-tested:ci ops/serverless/ci-postgres.mjs', 'ops/serverless/image-smoke.mjs']) {
    assert.ok(ci.includes(text), text);
  }
  assert.doesNotMatch(ci, /pull_request_target|workflow_run:|continue-on-error/);
});
