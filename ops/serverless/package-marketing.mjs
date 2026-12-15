import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest } from './release-manifest.mjs';
import { siteArchive, siteFiles } from './marketing-release.mjs';

// Assemble from the bounded inventory. Never sweep the checkout or include the demo.
export function packageMarketing(site, output, env) {
  site = resolve(site);
  output = resolve(output);
  const stage = join(output,'content'), archive = join(output,'marketing.tar.gz'), files = {};
  mkdirSync(output);
  for (const name of siteFiles) {
    const source = join(site, name.slice('marketing/'.length));
    for (let dir=dirname(source); ; dir=dirname(dir)) {
      if (!lstatSync(dir).isDirectory()) throw Error('MARKETING_SOURCE_UNSAFE');
      if (dir === site) break;
    }
    const stat = lstatSync(source);
    if (!stat.isFile() || !stat.size || stat.size > 16 * 1024 * 1024) throw Error('MARKETING_SOURCE_UNSAFE');
    const bytes = readFileSync(source);
    files[name] = digest(bytes);
    mkdirSync(dirname(join(stage,name)),{recursive:true});
    writeFileSync(join(stage,name),bytes,{flag:'wx'});
  }
  execFileSync('tar',['--format=ustar','-czf',archive,'-C',stage,...siteFiles],
    {env:{...process.env,COPYFILE_DISABLE:'1'}});
  const bytes = readFileSync(archive);
  const manifest = { version: 1, kind: 'marketing', source: env.GITHUB_SHA, base: env.MARKETING_BASE,
    repository: env.GITHUB_REPOSITORY, runId: env.GITHUB_RUN_ID, workflow: '.github/workflows/ci.yml',
    ref: 'refs/heads/master', files, artifacts: { 'marketing.tar.gz': digest(bytes) } };
  siteArchive(manifest, bytes);
  writeFileSync(join(output,'release.json'), JSON.stringify(manifest,null,2) + '\n');
  return manifest;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  packageMarketing(resolve('site'), resolve('release'), process.env);
  console.log('Marketing archive and inventory verified.');
}
