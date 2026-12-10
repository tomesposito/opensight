import fs from 'node:fs/promises';
import { embedFailure } from './embed-sessions.js';

const dist = new URL('../../web/dist/', import.meta.url);
const assetPath = (name: string) => new URL(`embed-app-assets/${name}`, dist);
const notBuilt = (): never => embedFailure('EMBED_RENDERER_NOT_BUILT', 503);

async function assetNames(): Promise<string[]> {
  try {
    if (!(await fs.lstat(new URL('embed-app-assets', dist))).isDirectory()) return notBuilt();
    const names: unknown = JSON.parse(await fs.readFile(await assetFile('manifest.json'), 'utf8'));
    if (!Array.isArray(names) || !names.length || !names.every(name => typeof name === 'string' && /^[A-Za-z0-9_-]+\.(?:js|css)$/.test(name))) return notBuilt();
    return names;
  } catch { return notBuilt(); }
}

async function assetFile(name: string): Promise<URL> {
  const file = assetPath(name);
  const stat = await fs.lstat(file);
  if (!stat.isFile() || !stat.size) return notBuilt();
  return file;
}

export async function fullAppTemplate(assetBase: string): Promise<string> {
  const names = await assetNames();
  try {
    // Refuse an incomplete installation before the frame spends its bootstrap.
    await Promise.all(names.map(assetFile));
    const html = await fs.readFile(new URL('opensight-embed-app.html', dist), 'utf8');
    const scoped = html.replace(/(src|href)="\.\/embed-app-assets\/([^"]+)"/g, (_, attr, name: string) => {
      if (!names.includes(name)) return notBuilt();
      return `${attr}="${assetBase}${name}"`;
    });
    return scoped === html ? notBuilt() : scoped;
  } catch { return notBuilt(); }
}

export async function fullAppAsset(name: string): Promise<Buffer> {
  if (!(await assetNames()).includes(name)) return embedFailure('EMBED_ASSET_NOT_FOUND', 404);
  try { return await fs.readFile(await assetFile(name)); }
  catch { return notBuilt(); }
}
