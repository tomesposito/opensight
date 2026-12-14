import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
const [kind, target] = process.argv.slice(2);
if (!['runtime', 'frontend'].includes(kind) || !target?.startsWith('/') || resolve(target) === process.cwd()) throw Error('PACKAGE_ARGUMENT_INVALID');
await mkdir(target, { recursive: true });
if (kind === 'frontend') await cp('packages/web/dist', target, { recursive: true,
  filter: path => path !== 'packages/web/dist/embed-app-assets' && path !== 'packages/web/dist/opensight-embed-app.html' });
else {
  for (const file of ['package.json', 'package-lock.json', 'LICENSE', 'node_modules']) await cp(file, join(target, file), { recursive: true, verbatimSymlinks: true });
  // Workspace shims that are not Node runtime packages (no dist to ship).
  const nonRuntime = new Set(['headless-sdk-python']);
  for (const name of await readdir('packages')) {
    if (nonRuntime.has(name)) continue;
    await mkdir(join(target, 'packages', name), { recursive: true });
    await cp(join('packages', name, 'package.json'), join(target, 'packages', name, 'package.json'));
    // npm may install a different SDK version inside a workspace. Preserve
    // its post-prune resolution order instead of assuming every package hoists.
    const modules = join('packages', name, 'node_modules');
    if ((await readdir(join('packages', name))).includes('node_modules')) {
      await cp(modules, join(target, modules), { recursive: true, verbatimSymlinks: true });
    }
    if (name === 'web') {
      await cp('packages/web/build/server', join(target, 'packages/web/build/server'), { recursive: true });
      await mkdir(join(target, 'packages/web/dist'));
      for (const file of await readdir('packages/web/dist')) if (/^opensight-embed.*\.html$/.test(file)) await cp(join('packages/web/dist', file), join(target, 'packages/web/dist', file));
      const assets = 'packages/web/dist/embed-app-assets';
      const manifest = await readFile(join(assets, 'manifest.json'), 'utf8');
      await mkdir(join(target, assets));
      // Incremental web builds may have left older content-hashed chunks here.
      for (const name of JSON.parse(manifest)) {
        if (typeof name !== 'string' || !/^[A-Za-z0-9_-]+\.(?:js|css)$/.test(name)) throw Error('EMBED_ASSET_NAME_INVALID');
        await cp(join(assets, name), join(target, assets, name));
      }
      await writeFile(join(target, assets, 'manifest.json'), manifest);
    } else await cp(join('packages', name, 'dist'), join(target, 'packages', name, 'dist'), { recursive: true });
  }
  await mkdir(join(target, 'ops/serverless'), { recursive: true });
  await cp('ops/serverless/rds-ca.pem', join(target, 'ops/serverless/rds-ca.pem'));
}
const files = {};
async function inventory(dir, prefix = '') {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const relative = join(prefix, entry.name), path = join(dir, entry.name);
    if (entry.isDirectory()) await inventory(path, relative);
    else if (entry.isFile()) files[relative] = createHash('sha256').update(await readFile(path)).digest('hex');
  }
}
await inventory(target);
await writeFile(join(target, 'manifest.json'), JSON.stringify({ version: 1, kind, platform: kind === 'runtime' ? 'linux/arm64' : 'browser', node: process.version, files }, null, 2) + '\n');
