// Build once in dependency order, then test the same prepared sources on independent runners.
// "npm test" stays independent of this CI plan.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const packages = ['embedding-sdk', 'bundle-parser', 'query-engine', 'o-interpreter', 'web',
  'mcp-server', 'api', 'headless-sdk', 'cli', 'migration-extractor', 'parity', 'headless-sdk-python'];
const types = new Set(['api', 'bundle-parser', 'embedding-sdk', 'parity', 'query-engine', 'web']);
const testFiles = dir => readdirSync(dir).filter(name => name.endsWith('.test.mjs')).sort().map(name => dir + '/' + name);
const readScripts = path => JSON.parse(readFileSync(path + 'package.json')).scripts;
const testFlag = name => name === 'web' ? '--test-concurrency=1' : '--test-isolation=none';

// These workspace commands have their dependency builds lifted into prepare().
// Stop when a new build step or npm lifecycle hook would be lost in the split.
const shared = ['embedding-sdk', 'bundle-parser', 'query-engine', 'o-interpreter'];
const buildDep = name => 'npm run build --workspace @opensight/' + name;
const builds = {
  api: [...shared.map(buildDep), 'npm run build:compiler --workspace @opensight/web', buildDep('mcp-server'),
    'tsc', 'npm run build:embed --workspace @opensight/web'],
  cli: [buildDep('bundle-parser'), buildDep('headless-sdk'), 'npm run generate', 'tsc', 'node scripts/build.mjs'],
  'migration-extractor': [buildDep('bundle-parser'), 'tsc', 'node scripts/build.mjs'],
  'query-engine': [buildDep('bundle-parser'), 'tsc'],
  web: ['npm run prepare:fixtures', 'tsc --noEmit', 'vite build', 'npm run build:embed'],
};
function checkCommand(name, scripts, key, steps) {
  if (scripts[key]?.replaceAll('--workspace=', '--workspace ') !== steps.join(' && ') ||
      scripts['pre' + key] || scripts['post' + key]) throw Error('CI_BUILD_RECIPE_CHANGED_' + name + '_' + key);
}
export function checkPlan(load = readScripts) {
  const dirs = readdirSync('packages').filter(name => statSync('packages/' + name).isDirectory()).sort();
  if (dirs.join() !== [...packages].sort().join()) throw Error('CI_WORKSPACE_PLAN_STALE');
  for (const name of packages) {
    if (name === 'headless-sdk-python') continue; // run the workspace command verbatim
    const scripts = load('packages/' + name + '/');
    if (Object.hasOwn(builds, name)) checkCommand(name, scripts, 'build', builds[name]);
    if (name === 'web') {
      checkCommand(name, scripts, 'prepare:fixtures', [...shared.map(buildDep), 'node scripts/prepare-fixtures.mjs']);
      checkCommand(name, scripts, 'build:embed', ['node scripts/build-embed.mjs']);
      checkCommand(name, scripts, 'build:demo', ['npm run prepare:fixtures', 'tsc --noEmit',
        'node scripts/build-demo.mjs', 'npm run build:embed']);
    }
    const prepare = name === 'web' ? 'npm run prepare:fixtures && tsc --noEmit'
      : (name === 'cli' ? 'node scripts/generate.mjs --check && ' : '') + 'npm run build';
    const expected = prepare + (types.has(name) ? ' && tsc -p test/tsconfig.json' : '') +
      ' && node --test ' + testFlag(name) + ' test/*.test.mjs';
    if (scripts.test !== expected || scripts.pretest || scripts.posttest) throw Error('CI_TEST_RECIPE_CHANGED_' + name);
  }
  const root = load('');
  if (root.pretest || root.posttest || root.test !== 'npm run test --workspaces && node --test --test-isolation=none conformance/*.test.mjs site/build-docs.test.mjs site/site-hygiene.test.mjs') {
    throw Error('CI_ROOT_RECIPE_CHANGED');
  }
}

// Assign the largest files first, with deterministic tie breaking. No fixed test inventory.
export function apiGroups(files) {
  const groups = Array.from({ length: 4 }, () => ({ files: [], weight: 0 }));
  if (files.length < groups.length || new Set(files.map(f => f.path)).size !== files.length) throw Error('CI_API_COVERAGE_INVALID');
  for (const { path, size } of [...files].sort((a, b) => b.size - a.size || (a.path < b.path ? -1 : 1))) {
    const group = groups.reduce((a, b) => b.weight < a.weight ? b : a);
    group.files.push(path);
    group.weight += Math.max(1, size);
  }
  return groups.map(g => g.files.sort());
}

function run(name, binary, ...args) {
  const cwd = name ? 'packages/' + name : '.';
  console.log('CI', cwd, binary, ...args);
  execFileSync(binary, args, { cwd, stdio: 'inherit' });
}
function prepare() {
  const tsc = resolve('node_modules/.bin/tsc');
  for (const name of packages) {
    const node = (...args) => run(name, process.execPath, ...args);
    const build = task => run(name, 'npm', 'run', task);
    switch (name) {
      case 'headless-sdk-python': continue;
      case 'cli':
        node('scripts/generate.mjs', '--check');
        build('generate');
        run(name, tsc);
        node('scripts/build.mjs');
        break;
      case 'migration-extractor':
        run(name, tsc);
        node('scripts/build.mjs');
        break;
      case 'query-engine':
      case 'api':
        run(name, tsc);
        break;
      case 'web':
        build('build:compiler');
        build('build:embed'); // includes fixture generation
        run(name, tsc, '--noEmit');
        break;
      default: build('build');
    }
    if (types.has(name)) run(name, tsc, '-p', 'test/tsconfig.json');
  }
}

function test(name, files) {
  if (!files.length) throw Error('CI_MISSING_TESTS_' + name);
  run(name, process.execPath, '--test', testFlag(name), ...files);
}
function suite(group) {
  if (group === 'prepare') return prepare();
  if (group === 'other') {
    for (const name of packages) {
      if (name === 'api') continue;
      if (name === 'headless-sdk-python') run(name, 'npm', 'test');
      else test(name, testFiles('packages/' + name + '/test').map(p => p.slice(('packages/' + name + '/').length)));
    }
    return test('', [...testFiles('conformance'), 'site/build-docs.test.mjs', 'site/site-hygiene.test.mjs']);
  }
  const files = testFiles('packages/api/test').map(p => ({ path: p.slice('packages/api/'.length), size: statSync(p).size }));
  if (group === 'all') {
    test('api', files.map(f => f.path));
    return suite('other');
  }
  if (!/^api-[1-4]$/.test(group)) throw Error('CI_UNKNOWN_GROUP');
  test('api', apiGroups(files)[Number(group.at(-1)) - 1]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkPlan();
  suite(process.argv[2]);
}
