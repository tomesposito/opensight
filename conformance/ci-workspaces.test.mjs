import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, statSync } from 'node:fs';
import { apiGroups, checkPlan } from '../ops/serverless/ci-workspaces.mjs';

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
