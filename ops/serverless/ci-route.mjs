// Routing uses GitHub-owned run/job records and Git objects only. No PR artifact or log is trusted.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { helpPages, marketingFiles } from './frontend-policy.mjs';
import { validateHistory } from '../../site/build-help.mjs';

const sha = /^[a-f0-9]{40}$/;
const delivered = new Set(marketingFiles.filter(n => !n.startsWith('marketing/demo/') && n !== 'marketing/404.html').map(n => 'site/' + n.slice(10)));
const support = /^(?:CHANGELOG\.md|SOLUTION_DESIGN\.md|docs\/[\w./-]+\.md|site\/(?:build-docs|site-hygiene)\.test\.mjs|packages\/web\/scripts\/marketing-tour\/(?:capture|check|render|scene)\.mjs|packages\/web\/scripts\/marketing-tour\/encode\.sh)$/;
const policy = /^(?:\.github\/|ops\/serverless\/|(?:packages\/[^/]+\/)?package(?:-lock)?\.json$|\.dockerignore$)/;
const groups = ['api-1','api-2','api-3','api-4','other'];
const history = 'docs/help/releases.json';
const guidePages = new Set(helpPages.map(name => 'site/' + name));

// The operator verifies the receipt after deployment. The following site
// release can then date that exact predecessor without replacing the app.
export function helpHistoryOnly(paths, base, load) {
  if (!paths.includes(history) || !paths.includes('site/help/releases/index.html') ||
      !paths.every(p => p === history || guidePages.has(p))) return false;
  try {
    const before = load(base), after = load('HEAD');
    validateHistory(after);
    return Array.isArray(before) && after.length === before.length + 1 &&
      after.at(-1).source === base && JSON.stringify(before) === JSON.stringify(after.slice(0, -1));
  } catch {
    return false;
  }
}

export function marketingOnly(paths) {
  return paths.some(p => delivered.has(p)) &&
    paths.every(p => !p.split('/').includes('..') && (delivered.has(p) || support.test(p)));
}

export function verifiedPR({ repo, workflow, base, head, tree, changed, runs, jobs, merge, now, pulls, commit }) {
  if (changed.some(p => policy.test(p)) || runs.length !== 1) return false;
  const [r] = runs, age = now - Date.parse(r.updated_at);
  if (r.event !== 'pull_request' || r.path !== '.github/workflows/ci.yml' || r.workflow_id !== workflow ||
      r.repository?.full_name !== repo || r.head_repository?.full_name !== repo || r.head_sha !== head ||
      r.run_attempt !== 1 || r.status !== 'completed' || r.conclusion !== 'success' ||
      !(age >= 0 && age < 24 * 3600_000) || pulls?.length !== 1) return false;
  // GitHub can clear the run's pull_requests array as soon as the branch merges.
  // Resolve the landed PR from the actual master commit and match its job marker.
  const [pr] = pulls;
  if (!sha.test(commit) || pr.merge_commit_sha !== commit || !Number.isSafeInteger(pr.number) ||
      !(Date.parse(pr.merged_at) >= Date.parse(r.updated_at)) ||
      (r.pull_requests?.length && (r.pull_requests.length !== 1 || r.pull_requests[0].number !== pr.number))) return false;
  if (pr.base.ref !== 'master' || pr.base.sha !== base || pr.head.sha !== head ||
      pr.head.repo.id !== r.repository.id || pr.base.repo.id !== r.repository.id) return false;
  const expected = ['audit', 'build', 'compile', ...groups.map(g => 'Suite ' + g), 'Tested merge ' + merge.sha + ' PR ' + pr.number];
  return sha.test(merge.sha) && merge.tree.sha === tree && merge.parents.length === 2 &&
    merge.parents[0].sha === base && merge.parents[1].sha === head &&
    expected.every(n => {
      const records = jobs.filter(j => j.name === n);
      return records.length === 1 && records[0].run_id === r.id && records[0].conclusion === 'success';
    });
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trimEnd();
}
function proof(env, base, head, changed) {
  const repo = env.GITHUB_REPOSITORY;
  const api = path => JSON.parse(execFileSync('gh', ['api', 'repos/' + repo + '/' + path],
    { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] }));
  const workflow = api('actions/workflows/ci.yml').id;
  const runs = api('actions/workflows/' + workflow + '/runs?event=pull_request&head_sha=' + head + '&per_page=2');
  if (runs.total_count !== 1) return false;
  const jobs = api('actions/runs/' + runs.workflow_runs[0].id + '/jobs?per_page=100');
  if (jobs.total_count !== jobs.jobs.length) return false;
  const records = jobs.jobs.filter(j => /^Tested merge [0-9a-f]{40} PR [1-9][0-9]*$/.test(j.name));
  if (records.length !== 1) return false;
  const merge = api('git/commits/' + records[0].name.split(' ')[2]);
  const pulls = api('commits/' + env.GITHUB_SHA + '/pulls?per_page=2');
  return verifiedPR({ repo, workflow, base, head, changed, pulls, commit: env.GITHUB_SHA, tree: git('rev-parse','HEAD^{tree}'),
    runs: runs.workflow_runs, jobs: jobs.jobs, merge, now: Date.now() });
}
export function route(env, event) {
  const full = { kind: 'application', reuse: false, base: '' };
  if (!['push','pull_request'].includes(env.GITHUB_EVENT_NAME) || git('rev-parse','HEAD') !== env.GITHUB_SHA) return full;
  const push = env.GITHUB_EVENT_NAME === 'push';
  const base = push ? event.before : event.pull_request.base.sha;
  const parents = git('show', '-s', '--format=%P', 'HEAD').split(' ');
  if (!sha.test(base) || parents[0] !== base || event.forced) return full;
  // Include both sides of a rename. Links, deletions and type changes take the full path.
  const diff = git('diff','--no-renames','--name-status','-z',base,'HEAD').split('\0').slice(0,-1);
  const paths = diff.filter((_, i) => i % 2 === 1);
  const content = marketingOnly(paths) &&
    diff.every((v,i) => i % 2 || v === 'M' || (v === 'A' && !delivered.has(diff[i+1])));
  const notes = diff.every((v,i) => i % 2 || v === 'M') &&
    helpHistoryOnly(paths, base, ref => JSON.parse(git('show', ref + ':' + history)));
  if ((content || notes) && paths.every(p => git('ls-tree','HEAD','--',p).startsWith('100644 blob '))) {
    return { kind: 'marketing', reuse: false, base };
  }
  if (!push || parents.length !== 2 || paths.some(p => policy.test(p))) return full;
  try {
    if (git('diff','--name-only',base,parents[1],'--','.github','ops/serverless')) return full;
    return { ...full, reuse: proof(env,base,parents[1],paths) };
  } catch {
    console.log('Exact GitHub evidence unavailable. Running every suite.');
    return full;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = route(process.env, JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH)));
  console.log('Release plan', result);
  for (const [k,v] of Object.entries(result)) appendFileSync(process.env.GITHUB_OUTPUT, k + '=' + v + '\n');
}
