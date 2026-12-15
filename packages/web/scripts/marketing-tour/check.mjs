// Smoke-test the actual homepage and encoded media, offline, in Chromium.
import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const { chromium } = createRequire(resolve(process.env.OPENSIGHT_SCREENSHOT_TOOLS ?? '.', 'package.json'))('playwright-core');
const browser = await chromium.launch({ executablePath: process.env.OPENSIGHT_CHROMIUM, args: ['--disable-background-networking'] });
const errors = [];
async function open(options = {}, init) {
  const page = await browser.newPage(options);
  page.setDefaultTimeout(7000);
  page.on('pageerror', e => errors.push(e.message));
  await page.route(/^https?:/, route => route.abort());
  if (init) await page.addInitScript(init);
  await page.goto(pathToFileURL(resolve('site/index.html')).href);
  return page;
}
const playing = page => page.waitForFunction(() => {
  const video = document.querySelector('video');
  return !video.paused && video.currentTime > 0 && video.readyState >= 2;
});
const paused = page => page.waitForFunction(() => document.querySelector('video').paused);
const scroll = async (page, down) => {
  await page.evaluate(bottom => window.scrollTo({ top: bottom ? document.body.scrollHeight : 0, behavior: 'instant' }), down);
  await page.waitForTimeout(200);
};
try {
  const page = await open();
  const toggle = page.locator('.tour-toggle');
  await playing(page);
  const movie = await page.locator('video').evaluate(v => [v.muted, v.loop, v.playsInline, v.controls, Math.round(v.duration)]);
  assert.deepEqual(movie, [true, true, true, false, 28]);
  await scroll(page, true);
  await paused(page);
  await scroll(page, false);
  await playing(page);
  await toggle.press('Space');
  await paused(page);
  await scroll(page, true);
  await scroll(page, false);
  assert.ok(await page.locator('video').evaluate(v => v.paused), 'respect manual pause on scroll');
  const chapters = page.locator('.tour-controls [data-start]');
  for (const i of [2, 3, 1, 0]) {
    const chapter = chapters.nth(i);
    const target = Number(await chapter.getAttribute('data-start'));
    await chapter.press('Enter');
    await page.waitForFunction(t => {
      const video = document.querySelector('video');
      return !video.paused && !video.seeking && video.currentTime >= t && video.currentTime < t + 2
        && Number(document.querySelector('[aria-current="step"]').dataset.start) === t;
    }, target);
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await paused(page);
  await page.locator('video').click();
  await playing(page);
  await toggle.click();
  await paused(page);
  const expand = page.locator('.tour-expand');
  if (await expand.isVisible()) {
    await expand.click();
    await page.waitForFunction(() => document.fullscreenElement === document.querySelector('.tour'));
    await expand.click();
    await page.waitForFunction(() => !document.fullscreenElement);
  }
  console.log('PASS autoplay, visibility, deliberate pause, keyboard seeking, motion changes and fullscreen');
  await page.close();

  const reduced = await open({ reducedMotion: 'reduce' });
  for (const width of [320, 360, 390, 560, 561, 768, 920, 921, 1024, 1101, 1280, 1440]) {
    await reduced.setViewportSize({ width, height: 850 });
    const layout = await reduced.evaluate(() => {
      const video = document.querySelector('video');
      return [document.body.scrollWidth <= innerWidth, video.paused, video.readyState, document.querySelectorAll('.tour-controls button').length];
    });
    assert.deepEqual(layout, [true, true, 0, 6], 'layout and static fallback at ' + width);
  }
  await reduced.locator('[data-start="17"]').click();
  await playing(reduced);
  await reduced.waitForFunction(() => document.querySelector('video').currentTime >= 17);
  await reduced.close();
  const economical = await open({}, () => {
    Object.defineProperty(navigator, 'connection', { value: { saveData: true } });
  });
  await economical.waitForTimeout(400);
  assert.equal(await economical.locator('video').evaluate(v => v.readyState), 0);
  await economical.locator('.tour-toggle').click();
  await playing(economical);
  await economical.close();
  console.log('PASS phone through widescreen, reduced motion, cold seek and Save-Data');

  const blocked = await open({}, () => {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      HTMLMediaElement.prototype.play = play;
      return Promise.reject(new DOMException('Gesture required', 'NotAllowedError'));
    };
  });
  await blocked.waitForTimeout(400);
  assert.ok(await blocked.locator('video').evaluate(v => v.paused));
  await blocked.locator('.tour-toggle').click();
  await playing(blocked);
  await blocked.locator('video').evaluate(video => {
    video.querySelector('source').src = 'data:video/mp4,missing';
    video.load();
    return video.play();
  });
  await playing(blocked);
  assert.match(await blocked.locator('video').evaluate(v => v.currentSrc), /hero\.webm$/);
  await blocked.close();
  console.log('PASS gesture after blocked autoplay and WebM when MP4 fails');

  const native = await open({ javaScriptEnabled: false });
  assert.equal(await native.locator('video[controls][poster]').count(), 1);
  assert.equal(await native.locator('.tour-controls').isVisible(), false);
  await native.close();
  const failed = await open({ reducedMotion: 'reduce' });
  await failed.locator('video').evaluate(video => {
    video.querySelectorAll('source').forEach(source => { source.src = 'data:video/mp4,missing'; });
    video.load();
  });
  await failed.locator('.tour > img').waitFor();
  assert.equal(await failed.locator('.tour-controls').isVisible(), false);
  await failed.locator('.tour-notes summary').click();
  assert.match(await failed.locator('#tour-description').innerText(), /\$44,000/);
  console.log('PASS native controls, failed sources, poster and written alternative');
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
