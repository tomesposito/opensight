import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canReuse, privateStore, rootTotals } from '../ops/serverless/verify-local.mjs';

const report = ['ℹ tests 1', 'ℹ suites 0', 'ℹ pass 1', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 0', 'ℹ todo 0', 'ℹ duration_ms 1'].join('\n');
const manifests = ['', ...readdirSync('packages').sort().map(dir => 'packages/' + dir + '/')];
const log = manifests.map(dir => {
  const { name, version } = JSON.parse(readFileSync(dir + 'package.json'));
  return '> ' + name + '@' + version + ' test\n' + (!dir || name.endsWith('-python') ? '' : report + '\n');
}).join('') + report + '\n';

test('local evidence requires exact inputs, a completed suite and an unexpired log', () => {
  const inputs = { key: 'recipe', tree: 'tree', imageId: 'runtime' };
  const now = Date.now(), day = 86400000;
  const receipt = { version: 1, ...inputs, exit: 0, finished: now, logSha256: createHash('sha256').update(log).digest('hex'),
    totals: { passed: manifests.length - 1, failed: 0, skipped: 0 } };
  assert.ok(canReuse(receipt, inputs, log, now + day - 1));
  for (const field of ['key', 'tree', 'imageId']) assert.equal(canReuse(receipt, { ...inputs, [field]: 'changed' }, log, now), false);
  for (const change of [{ finished: now + 1 }, { finished: now - day }, { exit: 1 }, { version: 0 }, { totals: {} }]) {
    assert.equal(canReuse({ ...receipt, ...change }, inputs, log, now), false);
  }
  assert.equal(canReuse(undefined, inputs, log, now), false);
  assert.equal(canReuse(receipt, inputs, log + 'edited', now), false);
  for (const partial of [log.slice(0, -10), log.replace(' test\n', '\n'), log.replace('pass 1', 'pass 0'),
    log.replace('fail 0', 'fail 1'), log.replace('cancelled 0', 'cancelled 1'), log.replace('todo 0', 'todo 1'), log + report]) {
    assert.throws(() => rootTotals(partial), /LOCAL_SUITE_INCOMPLETE/);
  }
});

test('only explicit PostgreSQL skips can await the separate integration run', () => {
  const skipped = log.replace('tests 1', 'tests 2').replace('skipped 0', 'skipped 1');
  assert.throws(() => rootTotals(skipped), /LOCAL_UNEXPECTED_SKIP/);
  assert.throws(() => rootTotals('﹣ case (1ms) # skipped\n' + skipped), /LOCAL_UNEXPECTED_SKIP/);
  assert.equal(rootTotals('﹣ case (1ms) # DATABASE_URL is not set\n' + skipped).skipped, 1);
});

test('operator evidence requires a private directory and rejects symbolic links', t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'local-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(privateStore(dir), dir);
  const link = join(dir, 'alias');
  symlinkSync(dir, link, 'dir');
  assert.throws(() => privateStore(link), /PRIVATE_PATH/);
  chmodSync(dir, 0o755);
  assert.throws(() => privateStore(dir), /PRIVATE_PATH/);
});

test('both standalone and matrix builds exercise the complete hosted frontend before runtime packaging', () => {
  const dockerfile = readFileSync('ops/serverless/Dockerfile', 'utf8');
  const stage = dockerfile.split('FROM prepared AS test\n')[1].split('FROM test AS production')[0];
  assert.match(stage, /RUN --network=none node ops\/serverless\/package-sites\.mjs .+ \/frontend\nRUN --network=none node ops\/serverless\/connector-preflight\.mjs \/frontend\n/);
});
