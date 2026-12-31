import test from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { globSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { apiGroups, checkPlan } from '../ops/serverless/ci-workspaces.mjs';

test('the edge compiler alias does not shadow the workspace or CI compiler (#563)', () => {
  // Both packages publish a tsc binary. Check what CI executes after npm links them.
  const cli = execSync(join('node_modules', '.bin', 'tsc') + ' --version', { encoding: 'utf8' }).trim();
  assert.match(cli, /^Version 7\./);
  for (const manifest of globSync('packages/*/package.json')) {
    const require = createRequire(resolve(manifest));
    if (!require('./package.json').devDependencies?.typescript) continue;
    assert.equal(cli, 'Version ' + require('typescript/package.json').version, manifest);
  }
});

test('CI accounts for every workspace and runs every API file exactly once', () => {
  checkPlan();
  const files = readdirSync('packages/api/test').filter(p => p.endsWith('.test.mjs'))
    .map(path => ({ path, size: statSync('packages/api/test/' + path).size }));
  const groups = apiGroups(files);
  assert.equal(groups.length, 4);
  assert.ok(groups.every(group => group.length > 0));
  assert.deepEqual(groups.flat().sort(), files.map(f => f.path).sort());
  assert.deepEqual(apiGroups(files.reverse()), groups);
  assert.throws(() => apiGroups(files.slice(0, 3)), /COVERAGE/);
  assert.throws(() => apiGroups([...files, files[0]]), /COVERAGE/);
});

test('CI stops if splitting workspace commands would omit new build or test steps', () => {
  for (const [path, key] of [['packages/api/', 'build'], ['packages/web/', 'prepare:fixtures'],
    ['packages/web/', 'build:demo'], ['packages/query-engine/', 'postbuild'], ['packages/cli/', 'pretest'], ['', 'posttest']]) {
    assert.throws(() => checkPlan(dir => {
      const scripts = JSON.parse(readFileSync(dir + 'package.json')).scripts;
      if (dir === path) scripts[key] = 'node new-check.mjs';
      return scripts;
    }), /RECIPE_CHANGED/, path + key);
  }
});
