import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { prepareFixtures } from './prepare-fixtures.mjs';

// API builds reach the full-app entry before the web workspace prepares fixtures.
// Regenerate the pinned inputs even when ignored outputs from an earlier build exist.
await writeFile(new URL('../src/fixtures.generated.json', import.meta.url), `${JSON.stringify(await prepareFixtures(), null, 2)}\n`);

// Only the FullApp renderer needs external chunks to fit the gateway envelope.
const root = fileURLToPath(new URL('../', import.meta.url));
const dist = new URL('../dist/', import.meta.url);
const assetDirectory = 'embed-app-assets';
const maxAssetBytes = 1024 * 1024;
// Neither fixed embed mounts the editor, AI Assistant, data prep, operator console or
// onboarding. Include their standalone child selectors as well as the roots
// so new app styles don't consume the gateway budget for the chart renderer.
const appCss = await readFile(new URL('../src/style.css', import.meta.url), 'utf8');
const appOnly = new Set(Array.from(appCss.matchAll(/\.((?:app|section-nav|dataset-picker|draft|fixture|toast|analysis|builder|idea|ideas|job|automation|bundle|import|prep|operator|connector|notebook|notebooks|first-run|dataset-picker|create-analysis|author|sheet|property|properties|action-panel|o)-[\w-]+)/g), m => m[1]));
await mkdir(dist, { recursive: true });
for (const [entry, filename] of [['embed.html', 'opensight-embed.html'], ['embed-session.html', 'opensight-embed-session.html'], ['embed-preview.html', 'opensight-embed-preview.html'], ['embed-app.html', 'opensight-embed-app.html']]) {
  const fullApp = entry === 'embed-app.html';
  const result = await build({
    root, configFile: false, base: './',
    // Keep the fixed session shell within the gateway limit at 64 origins.
    css: entry === 'embed-session.html' || entry === 'embed.html' ? { lightningcss: {
      unusedSymbols: [
        ...appOnly, 'toast', 'app', 'section-nav', 'global-search', 'command-palette',
        'data-prep', 'data-sources', 'admin-settings',
        'analysis-file-dialog', 'analysis-settings-dialog', 'calculation-dialog', 'create-analysis-dialog', 'shortcuts-dialog',
        'author-menu', 'dataset-picker-table', 'local-drafts', 'q-side-panel',
      ],
    } } : undefined,
    build: {
      write: false, cssCodeSplit: false, modulePreload: false,
      assetsDir: fullApp ? assetDirectory : 'assets',
      rolldownOptions: { input: new URL(`../${entry}`, import.meta.url).pathname, output: {
        codeSplitting: fullApp ? { groups: [{ name: 'chunk', maxSize: maxAssetBytes }] } : false,
        strictExecutionOrder: fullApp, comments: { legal: true },
      } },
    },
  });
  if (Array.isArray(result) || !('output' in result)) throw new Error('Expected a single demo bundle');
  const scripts = result.output.filter(item => item.type === 'chunk');
  const styles = result.output.filter(item => item.type === 'asset' && item.fileName.endsWith('.css'));
  const document = result.output.find(item => item.type === 'asset' && item.fileName === entry);
  if (scripts.filter(s => s.isEntry).length !== 1 || (!fullApp && scripts.length !== 1)
      || styles.length !== 1 || !document || result.output.length !== scripts.length + 2) {
    throw new Error('Expected one entry script, one stylesheet and one HTML document; only FullApp may have additional chunks');
  }
  let html = String(document.source);
  if (fullApp) {
    const files = [...scripts, ...styles].map(item => {
      const name = basename(item.fileName), bytes = item.type === 'chunk' ? item.code : item.source;
      if (item.fileName !== `${assetDirectory}/${name}` || !/^[A-Za-z0-9_-]+\.(?:js|css)$/.test(name)) throw new Error(`Unexpected FullApp asset: ${item.fileName}`);
      if (Buffer.byteLength(bytes) > maxAssetBytes) throw new Error(`FullApp asset ${name} is ${Buffer.byteLength(bytes)} bytes (limit ${maxAssetBytes})`);
      return { name, bytes };
    });
    const directory = new URL(`${assetDirectory}/`, dist);
    await mkdir(directory, { recursive: true });
    for (const { name, bytes } of files) await writeFile(new URL(name, directory), bytes);
    await writeFile(new URL('manifest.json', directory), JSON.stringify(files.map(f => f.name)) + '\n');
  } else {
    html = html
      .replace(/<script\b[^>]*src="[^"]+"[^>]*><\/script>/, () => `<script type="module">${scripts[0].code.replace(/<\/script/gi, '<\\/script')}</script>`)
      .replace(/<link\b[^>]*rel="stylesheet"[^>]*>/, () => `<style>${String(styles[0].source).replace(/<\/style/gi, '<\\/style')}</style>`);
  }
  const output = new URL(filename, dist);
  await writeFile(output, html);
  console.log(`Embed entry: ${fileURLToPath(output)} (${Buffer.byteLength(html)} bytes)`);
}
