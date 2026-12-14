import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSource, checkWorkspaceManifests } from '../ops/serverless/ci-check.mjs';
import { compatibility, validateManifest } from '../ops/serverless/release-manifest.mjs';

test('Lambda handlers cold-start with experimental module features disabled', () => {
  const result = execFileSync(process.execPath, ['--no-experimental-detect-module', '--no-experimental-require-module', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    const runtime = await import('./packages/api/dist/aws-lambda.js');
    for (const name of ['handler', 'scheduler', 'migration', 'administration']) assert.equal(typeof runtime[name], 'function');
    for (const name of ['platform-probe', 'lambda', 'scheduler-lambda', 'migration-lambda']) await import('./packages/api/dist/' + name + '.js');
    console.log('LAMBDA_MODULE_STARTUP_PASSED');
  `], { cwd: new URL('../', import.meta.url), env: {}, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.trim(), 'LAMBDA_MODULE_STARTUP_PASSED');
});

test('SR4c source checks reject credential-shaped material, private config and unsafe paths', () => {
  checkSource([{ path: 'docs/example.md', text: 'Synthetic configuration only.' }]);
  for (const path of ['.env', 'ops/prod.tfvars.json', 'state.tfplan', 'CON.md', 'bad:name', 'bad.']) assert.throws(() => checkSource([{ path, text: '' }]));
  assert.throws(() => checkSource([{ path: 'A.md', text: '' }, { path: 'a.md', text: '' }]));
  assert.throws(() => checkSource([{ path: 'docs/example.md', text: 'AK' + 'IA' + '0'.repeat(16) }]));
});
test('SR4c release manifests bind source, workflow, architecture and every artifact', () => {
  const m = { version: 1, platform: 'linux/arm64', repository: 'example/opensight', source: 'a'.repeat(40), runId: '123',
    workflow: '.github/workflows/ci.yml', ref: 'refs/heads/master', compatibility: 'b'.repeat(64), imageDigest: 'sha256:' + 'c'.repeat(64),
    licenses: 'e'.repeat(64),
    artifacts: Object.fromEntries(['runtime.oci.tar', 'frontend.tar.gz', 'runtime-sbom.json'].map(k => [k, 'd'.repeat(64)])) };
  assert.equal(validateManifest(m), m);
  for (const patch of [{ source: 'master' }, { ref: 'refs/pull/1/merge' }, { platform: 'linux/amd64' }, { artifacts: {} }, { imageDigest: 'latest' }, { licenses: 'zz' }]) assert.throws(() => validateManifest({ ...m, ...patch }));
  assert.equal(compatibility([['b', '2'], ['a', '1']]), compatibility([['a', '1'], ['b', '2']]));
  assert.notEqual(compatibility([['a', '1']]), compatibility([['a', '2']]));
});
test('release dependency installation includes every workspace before offline builds', () => {
  const paths = ['package.json', 'packages/api/package.json', 'packages/new-tool/package.json'];
  const copy = path => `COPY ${path} ${path}\n`;
  const start = 'FROM pinned-image AS dependencies\n';
  const install = 'RUN npm ci --no-audit --no-fund\n';
  checkWorkspaceManifests(paths, start + paths.slice(1).map(copy).join('') + install);
  assert.throws(() => checkWorkspaceManifests(paths, start + copy(paths[1]) + install), /WORKSPACE_MANIFEST_MISSING: packages\/new-tool/);
  assert.throws(() => checkWorkspaceManifests(paths, start + copy(paths[1]) + install + copy(paths[2])), /WORKSPACE_MANIFEST_MISSING/);
  assert.throws(() => checkWorkspaceManifests(paths, start + copy(paths[1]) + install + 'FROM dependencies AS test\n' + copy(paths[2])), /WORKSPACE_MANIFEST_MISSING/);
  assert.throws(() => checkWorkspaceManifests(paths, start + paths.slice(1).map(copy).join('')), /DEPENDENCY_INSTALL_REQUIRED/);
});

test('#473 runtime preserves workspace package resolution after production prune', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'opensight-runtime-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cwd = join(temp, 'build'), target = join(temp, 'runtime');
  async function file(name, contents = '{}') {
    await mkdir(dirname(join(cwd, name)), { recursive: true });
    await writeFile(join(cwd, name), contents);
  }
  for (const name of ['package.json', 'package-lock.json', 'LICENSE', 'ops/serverless/rds-ca.pem',
    'packages/engine/package.json', 'packages/hoisted/package.json', 'packages/engine/src/private.ts',
    'packages/headless-sdk-python/package.json']) await file(name);
  await file('node_modules/client/index.js', 'module.exports = "root"');
  await file('packages/engine/node_modules/client/index.js', 'module.exports = "local"');
  for (const name of ['engine', 'hoisted']) {
    await file(`packages/${name}/dist/main.mjs`, "import client from 'client'; console.log(client);");
  }
  const script = fileURLToPath(new URL('../ops/serverless/package.mjs', import.meta.url));
  execFileSync(process.execPath, [script, 'runtime', target], { cwd });
  for (const [name, expected] of [['engine', 'local'], ['hoisted', 'root']]) {
    const output = execFileSync(process.execPath, [`packages/${name}/dist/main.mjs`], { cwd: target, encoding: 'utf8' });
    assert.equal(output.trim(), expected);
  }
  const { files } = JSON.parse(await readFile(join(target, 'manifest.json'), 'utf8'));
  assert.match(files['packages/engine/node_modules/client/index.js'], /^[a-f0-9]{64}$/);
  assert.equal(files['packages/engine/src/private.ts'], undefined);
  assert.equal(files['packages/headless-sdk-python/package.json'], undefined);
});
