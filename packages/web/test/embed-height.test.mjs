import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EmbedFrame } from '../build/test/EmbedFrame.js';
import { observeEmbedHeight } from '../build/test/embed-height.js';
import { chromiumPage } from './chromium.mjs';

const styles = async names => (await Promise.all(names.map(name => readFile(new URL(`../src/${name}.css`, import.meta.url), 'utf8')))).join('\n');

for (const fullApp of [false, true]) {
  test(`#489 ${fullApp ? 'full app' : 'dashboard'} measures growth and shrinkage independently of viewport height`, async t => {
    const page = await chromiumPage();
    t.after(() => page.close());
    const css = await styles(fullApp ? ['style', 'app-chrome', 'embed-app-theme'] : ['style', 'embed']);
    const content = createElement('div', { id: 'result', style: { height: '100px' } });
    const html = fullApp
      ? `<div class="embed-theme"><div id="app"><div class="app-shell"><main>${renderToStaticMarkup(content)}</main></div></div></div>`
      : renderToStaticMarkup(createElement(EmbedFrame, { state: 'ready', title: 'Dashboard' }, content));
    await page.setViewportSize({ width: 1200, height: 900 });
    await page.setContent(`<style>${css}</style>${html}`);
    await page.evaluate(new Function(`
      window.heights = [];
      window.stopReporting = (${observeEmbedHeight})(document.querySelector('.embed-frame, #app'), h => heights.push(h));
    `));
    const read = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.heights)))));
    const [initial] = await read();
    assert.ok(initial >= 100 && initial < 900);
    await page.evaluate(() => { document.querySelector('#result').style.height = '1100px'; });
    assert.deepEqual(await read(), [initial, initial + 1000]);
    await page.setViewportSize({ width: 1200, height: initial + 1000 });
    assert.deepEqual(await read(), [initial, initial + 1000], 'applying the height must not echo it');
    assert.equal(await page.evaluate(() => document.scrollingElement.scrollHeight - innerHeight), 0, 'reported height must include outer padding');
    await page.evaluate(() => { document.querySelector('#result').style.height = '100px'; });
    assert.deepEqual(await read(), [initial, initial + 1000, initial]);
    await page.evaluate(() => {
      window.stopReporting();
      document.querySelector('#result').remove();
      window.dispatchEvent(new Event('resize'));
    });
    assert.deepEqual(await read(), [initial, initial + 1000, initial]);
  });
}

test('#489 without ResizeObserver, initial layout, fallback checks and resize share one change check and clean up', () => {
  const view = new EventTarget(), heights = [];
  let initial, poll, height = 0;
  Object.assign(view, {
    requestAnimationFrame(fn) { initial = fn; return 1; }, cancelAnimationFrame() { initial = undefined; },
    setInterval(fn) { poll = fn; return 2; }, clearInterval() { poll = undefined; },
  });
  const box = { ownerDocument: { defaultView: view }, classList: { contains: () => false }, getBoundingClientRect: () => ({ height }) };
  const stop = observeEmbedHeight(box, value => heights.push(value));
  initial(); poll();
  height = 123.25; poll();
  view.dispatchEvent(new Event('resize'));
  height = 90; view.dispatchEvent(new Event('resize'));
  stop();
  height = 120; view.dispatchEvent(new Event('resize'));
  assert.equal(poll, undefined);
  assert.deepEqual(heights, [0, 124, 90]);
});
