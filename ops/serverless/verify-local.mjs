// Operator-only. Never import CI results or mount the evidence store into a build.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, createReadStream, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkPlan } from './ci-workspaces.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 8 * 1024 ** 2 }).trimEnd();
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const day = 24 * 60 * 60 * 1000;

export function rootTotals(log) {
  const manifests = ['', ...readdirSync('packages').sort().map(name => 'packages/' + name + '/')];
  const commands = manifests.map(dir => {
    const { name, version } = JSON.parse(readFileSync(dir + 'package.json'));
    return name + '@' + version;
  });
  const headers = [...log.matchAll(/^> (\S+) test$/gm)].map(m => m[1]);
  // Python has its own mandatory runner. Each other workspace and root emit one Node report.
  const reports = [...log.matchAll(/^ℹ tests (\d+)\nℹ suites \d+\nℹ pass (\d+)\nℹ fail 0\nℹ cancelled 0\nℹ skipped (\d+)\nℹ todo 0\nℹ duration_ms [\d.]+$/gm)];
  if (JSON.stringify(headers) !== JSON.stringify(commands) || reports.length !== commands.length - 1 ||
      (log.match(/^ℹ tests /gm) ?? []).length !== reports.length || /^(?:✖|FAILED\b|npm error)/m.test(log)) {
    throw Error('LOCAL_SUITE_INCOMPLETE');
  }
  let passed = 0, skipped = 0;
  for (const [, tests, ok, skip] of reports) {
    if (+ok < 1 || +ok + +skip !== +tests) throw Error('LOCAL_SUITE_INCOMPLETE');
    passed += +ok;
    skipped += +skip;
  }
  const reasons = log.match(/^\s*﹣ .+$/gm) ?? [];
  if (reasons.length !== skipped || reasons.some(line => !/ # (DATABASE_URL is not set|live TLS PostgreSQL is not configured)$/.test(line))) {
    throw Error('LOCAL_UNEXPECTED_SKIP');
  }
  return { passed, failed: 0, skipped };
}

export function canReuse(receipt, inputs, log, now) {
  try {
    return receipt?.version === 1 && receipt.key === inputs.key && receipt.tree === inputs.tree &&
      receipt.imageId === inputs.imageId && receipt.exit === 0 &&
      Number.isSafeInteger(receipt.finished) && receipt.finished <= now && now - receipt.finished < day &&
      receipt.logSha256 === digest(log) && JSON.stringify(receipt.totals) === JSON.stringify(rootTotals(log));
  } catch { return false; }
}

function owned(path, directory = false) {
  const s = lstatSync(path);
  if ((directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1) || s.uid !== process.getuid() ||
      s.mode & 0o077 || realpathSync(path) !== path) throw Error('LOCAL_PRIVATE_PATH_REQUIRED');
}

export function privateStore(path) {
  const dir = resolve(path), root = realpathSync('.');
  owned(dir, true);
  if (dir === root || dir.startsWith(root + sep)) throw Error('LOCAL_STORE_IN_REPO');
  return dir;
}

async function inputs(image, cache) {
  if (git('rev-parse', '--show-prefix') || git('status', '--porcelain', '--untracked-files=all')) throw Error('LOCAL_CLEAN_ROOT_REQUIRED');
  checkPlan();
  owned(cache);
  const hash = createHash('sha256');
  for await (const buf of createReadStream(cache)) hash.update(buf);
  const tree = git('rev-parse', 'HEAD^{tree}');
  const runtime = docker('image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}', image);
  if (!/^sha256:[0-9a-f]{64} linux\/arm64$/.test(runtime)) throw Error('LOCAL_BROWSER_IMAGE_REQUIRED');
  const key = digest(JSON.stringify({ tree, runtime, dependencies: hash.digest('hex'), recipe: 'npm test' }));
  return { tree, imageId: runtime.split(' ')[0], key };
}

// tar-fs is supplied by the pinned browser test stage. Extract only in a fresh tmpfs.
const extract = "process.stdin.pipe(require(require.resolve('tar-fs',{paths:['/browser/tool']})).extract(process.argv[1]))";
const verifyFiles = String.raw`
  const fs = require('node:fs'), {createHash} = require('node:crypto');
  for (const line of fs.readFileSync(0, 'utf8').split('\0').filter(Boolean)) {
    const match = /^100644 blob ([a-f0-9]{40})\t(.+)$/.exec(line);
    if (!match || !fs.lstatSync(match[2]).isFile()) throw Error('LOCAL_INPUT_TYPE');
    const bytes = fs.readFileSync(match[2]);
    const blob = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
    if (blob !== match[1]) throw Error('LOCAL_INPUT_CHANGED: ' + match[2]);
  }
`;

function independentRun({ imageId, tree }, cache, output) {
  const files = git('ls-tree', '-rz', tree);
  const archive = execFileSync('git', ['archive', '--format=tar', tree], { maxBuffer: 256 * 1024 ** 2 });
  const id = docker('run', '--pull=never', '--rm', '-d', '--network=none', '--tmpfs', '/src:rw,exec,size=1800m',
    '--tmpfs', '/scratch:rw,exec,size=2048m', '-w', '/src', '-e', 'TZ=UTC', '-e', 'LANG=C.UTF-8',
    '-e', 'TMPDIR=/scratch', '-e', 'TEMP=/scratch', '-e', 'TMP=/scratch', '--entrypoint', 'sleep', imageId, '7200');
  try {
    const node = (code, args, options) => execFileSync('docker', ['exec', '-i', id, 'node', '-e', code, ...args], options);
    node(extract, ['/src'], { input: archive });
    const fd = openSync(cache, 'r');
    try { node(extract, ['/scratch/cache/_cacache'], { stdio: [fd, 'inherit', 'inherit'] }); }
    finally { closeSync(fd); }
    execFileSync('docker', ['exec', id, 'npm', 'ci', '--offline', '--no-audit', '--no-fund', '--cache=/scratch/cache'], { stdio: 'inherit' });
    node(verifyFiles, [], { input: files });
    const log = openSync(output, 'wx', 0o600);
    try { execFileSync('docker', ['exec', id, 'npm', 'test'], { stdio: ['ignore', log, log] }); }
    finally { closeSync(log); }
    node(verifyFiles, [], { input: files });
  } finally { docker('stop', '--timeout', '2', id); }
}

async function verify(image, path, fresh) {
  const store = privateStore(path), cache = join(store, 'cache.tar');
  const first = await inputs(image, cache);
  const receipt = join(store, first.key + '.json'), log = join(store, first.key + '.log');
  const lock = join(store, first.key + '.lock');
  mkdirSync(lock, { mode: 0o700 });
  try {
    if (!fresh) {
      let prior, text;
      try {
        owned(receipt); owned(log);
        prior = JSON.parse(readFileSync(receipt, 'utf8'));
        text = readFileSync(log, 'utf8');
      } catch (e) {
        if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
      }
      if (canReuse(prior, first, text, Date.now())) {
        if ((await inputs(image, cache)).key !== first.key) throw Error('LOCAL_INPUT_CHANGED');
        if (Date.now() - prior.finished < day) return { ...prior, reused: true, log };
      }
    }
    // A failed or interrupted rerun cannot leave an older success eligible.
    const run = join(store, randomUUID());
    writeFileSync(run, '{}', { flag: 'wx', mode: 0o600 });
    renameSync(run, receipt);
    console.error('Fresh independent npm test. Log:', run);
    independentRun(first, cache, run);
    const text = readFileSync(run, 'utf8'), totals = rootTotals(text);
    if ((await inputs(image, cache)).key !== first.key) throw Error('LOCAL_INPUT_CHANGED');
    const result = { version: 1, ...first, exit: 0, finished: Date.now(), logSha256: digest(text), totals };
    renameSync(run, log);
    writeFileSync(run, JSON.stringify(result) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(run, receipt);
    return { reused: false, log, ...result };
  } finally { rmdirSync(lock); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [image, store, flag, ...extra] = process.argv.slice(2);
  if (!image || image.startsWith('-') || !store || (flag !== undefined && flag !== '--fresh') || extra.length) {
    throw Error('Usage: verify-local.mjs <local-browser-image> <private-store> [--fresh]');
  }
  console.log(JSON.stringify(await verify(image, store, flag === '--fresh')));
}
