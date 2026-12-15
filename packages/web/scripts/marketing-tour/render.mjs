// Offline edit of the captured states. No site JS or rendering dependency
// is needed by viewers. Review stills before encoding the full loop.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { install } from './scene.mjs';

const dir = resolve(process.env.OPENSIGHT_TOUR ?? '.opensight/tour');
const shots = resolve(dir, 'shots');
const { frames, question, prompt } = JSON.parse(await readFile(resolve(shots, 'shots.json'), 'utf8'));
const { chromium } = createRequire(resolve(process.env.OPENSIGHT_SCREENSHOT_TOOLS ?? '.', 'package.json'))('playwright-core');
const browser = await chromium.launch({ executablePath: process.env.OPENSIGHT_CHROMIUM, args: ['--disable-background-networking'] });
const fps = 30;
const portrait = process.argv.includes('--portrait');
try {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  await page.route(/^https?:/, route => route.abort());
  const files = {};
  for (const name of Object.keys(frames)) {
    files[name] = 'data:image/png;base64,' + (await readFile(resolve(shots, name + '.png'))).toString('base64');
  }
  const svg = (await readFile('site/assets/favicon.svg', 'utf8')).replace('width="32" height="32"', 'width="256" height="256"');
  files.brand = 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
  await page.evaluate(install, { files, question, prompt, portrait });
  const render = async (time, still = false) => Buffer.from(await page.evaluate(
    ([t, png]) => window.drawFrame(t, png), [time, still]), 'base64');
  const samples = process.argv.slice(2).filter(arg => arg !== '--portrait');
  const stills = resolve(dir, portrait ? 'portrait' : 'review');
  if (samples.length) {
    await mkdir(stills, { recursive: true });
    for (const sample of samples) {
      await writeFile(resolve(stills, Number(sample).toFixed(2) + '.png'), await render(Number(sample), true));
    }
  } else {
    const movie = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'image2pipe', '-framerate', String(fps),
      '-vcodec', 'mjpeg', '-i', '-', '-an', '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p',
      '-colorspace', 'bt709', '-color_trc', 'bt709', '-color_primaries', 'bt709', '-c:v', 'libx264', '-preset', 'fast',
      '-crf', portrait ? '20' : '14', '-movflags', '+faststart',
      resolve(dir, portrait ? 'OpenSight-portrait.mp4' : 'OpenSight.mp4')], { stdio: ['pipe', 'inherit', 'inherit'] });
    const closed = once(movie, 'close');
    try {
      for (let i = 0; i < 28 * fps; i++) {
        if (i % (fps * 4) === 0) console.log('Rendering second', i / fps);
        if (!movie.stdin.write(await render(i / fps))) await once(movie.stdin, 'drain');
      }
    } finally { movie.stdin.end(); }
    if ((await closed)[0]) throw new Error('Video encoding failed');
  }
} finally { await browser.close(); }
