import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Issue #237: the sitemap lists placement pages only. /demo/ is a bare app
// shell and https://app.getopensight.org/ is a login shell on another host,
// so neither is a sitemap entry; the demo artifact serves noindex instead.
const root = dirname(fileURLToPath(import.meta.url));
const sitemap = readFileSync(resolve(root, 'sitemap.xml'), 'utf8');
const locations = [...sitemap.matchAll(/<url>\s*<loc>([^<]+)<\/loc>\s*<\/url>/g)].map(m => m[1]);

test('sitemap does not list the /demo/ app shell', () => {
  assert.ok(!locations.includes('https://getopensight.org/demo/'));
});

test('sitemap does not list the cross-host app subdomain', () => {
  assert.ok(!locations.includes('https://app.getopensight.org/'));
  assert.ok(locations.every(url => url.startsWith('https://getopensight.org/')),
    'every sitemap entry must be on getopensight.org');
});

test('sitemap still lists the marketing pages', () => {
  for (const url of ['https://getopensight.org/', 'https://getopensight.org/pricing/',
    'https://getopensight.org/docs/']) {
    assert.ok(locations.includes(url), `sitemap missing ${url}`);
  }
});

// Issue #476: the branded 404 page carries the #237 noindex treatment,
// stays out of the sitemap, and links to the pages that matter.
const notFound = readFileSync(resolve(root, '404.html'), 'utf8');

test('404 page carries noindex and is not in the sitemap', () => {
  assert.ok(notFound.includes('<meta name="robots" content="noindex, follow">'));
  assert.ok(!locations.some(url => url.includes('404')));
});

test('404 page links to home, pricing, QuickSight alternative, migration guide and docs', () => {
  for (const link of ['<a href="/">Home</a>', '<a href="/pricing/">Pricing</a>',
    '<a href="/alternatives/quicksight/">QuickSight alternative</a>',
    '<a href="/docs/migrating-from-quicksight/">Migration guide</a>',
    '<a href="/docs/">Docs</a>']) {
    assert.ok(notFound.includes(link), `404 page missing link: ${link}`);
  }
});

test('the demo build injects the noindex, follow robots meta', () => {
  const builder = readFileSync(resolve(root, '../packages/web/scripts/build-demo.mjs'), 'utf8');
  assert.ok(builder.includes('<meta name="robots" content="noindex, follow" />'));
});

test('the shared app shell source carries no robots meta', () => {
  // The noindex belongs to the deploy-time demo artifact only; the local and
  // hosted apps build from this same index.html and are not changed by #237.
  const shell = readFileSync(resolve(root, '../packages/web/index.html'), 'utf8');
  assert.ok(!/name="robots"/.test(shell));
});

// Issue #452: homepage feature highlights — AI Assistant leads the feature section,
// governed metrics follows it, Blaze is demoted below data prep and embedding,
// and the Built for agents block sits between Speaks QuickSight and the
// Apache-2.0 band. Copy is Tom-approved word-for-word; whitespace is
// normalized before comparing so line wrapping stays free.
const homepage = readFileSync(resolve(root, 'index.html'), 'utf8');
const flat = homepage.replace(/\s+/g, ' ');

test('homepage feature cards run AI Assistant, governed metrics, data prep, embedding, Blaze', () => {
  const order = ['<h3>AI Assistant</h3>', '<h3>Governed metrics</h3>', '<h3>Visual data prep</h3>',
    '<h3>Embedding SDK</h3>', '<h3>Blaze in-memory engine</h3>'];
  const positions = order.map(heading => flat.indexOf(heading));
  assert.ok(positions.every(p => p >= 0), 'every feature card heading is present');
  assert.deepEqual([...positions].sort((a, b) => a - b), positions,
    'feature cards appear in the #452 order');
});

test('homepage carries the approved AI Assistant and governed metrics copy', () => {
  assert.ok(flat.includes('Ask a question in plain words — "revenue by region," "returns last quarter" — and get the chart and the number, built on your data. The AI Assistant shows its work: the fields it used and how confident it is, so an answer you cannot check is never the final word.'));
  assert.ok(flat.includes('Define revenue, margin, or churn once, in one place. Every dashboard, analysis, and AI Assistant answer built on that metric uses the same definition, so two people never argue over two different numbers with the same name. Change the definition and every view built on it follows, on the record. A measure whose join could fan out is refused with a named error, never silently doubled.'));
});

test('Built for agents block sits between Speaks QuickSight and Apache-2.0, with the approved copy', () => {
  const compat = flat.indexOf('<h2>Speaks QuickSight</h2>');
  const agents = flat.indexOf('<h2>Built for agents, too</h2>');
  const oss = flat.indexOf('<h2>Apache-2.0. Really open.</h2>');
  assert.ok(compat >= 0 && agents > compat && oss > agents,
    'agents block is after compatibility and before the open-source band');
  assert.ok(flat.includes('OpenSight ships an MCP server with 60 tools, plus an API, an SDK, and a CLI — all under the same permissions and governance as the app itself. Connect your own AI and it can build dashboards, run analyses, and check numbers inside the rules you set, with every action on the record. No raw warehouse SQL and no hoping it got the metric right.'));
});

// The #93 tour must work before enhancement and stay still until motion
// preferences are known. The browser check exercises the decoded media.
const hero = homepage.match(/<section class="hero">([\s\S]*?)<\/section>/)[1];
test('tour starts with a first-party poster and native controls, without automatic media loads', () => {
  const tag = hero.match(/<video\b[^>]*>/)[0];
  for (const attr of ['controls', 'muted', 'loop', 'playsinline', 'preload="none"', 'poster="assets/hero-poster.jpg"']) {
    assert.ok(tag.includes(attr), attr);
  }
  assert.doesNotMatch(tag, /\bautoplay\b/);
  assert.match(hero, /class="tour-controls" hidden/);
  assert.match(hero, /<img src="assets\/hero-poster.jpg" alt="[^"]+"/);
  assert.doesNotMatch(hero, /<img[^>]+\.gif/);
  for (const format of ['mp4', 'webm']) {
    assert.ok(hero.includes('<source src="assets/hero.' + format + '" type="video/' + format + '">'));
  }
});

test('tour chapters correspond to a written walkthrough that distinguishes the AI example from the demo', () => {
  const cues = [...hero.matchAll(/<button type="button" data-start="(\d+)"/g)].map(match => Number(match[1]));
  assert.deepEqual(cues, [0, 6, 11, 17]);
  const transcript = hero.match(/<div id="tour-description">([\s\S]*?)<\/div>/)[1];
  assert.match(hero, /aria-describedby="tour-description"/);
  assert.equal(transcript.split('<li>').length - 1, cues.length);
  assert.match(transcript, /synthetic orders and simulated AI responses/);
  assert.match(transcript, /“revenue by region” on the same synthetic orders/);
  assert.match(transcript, /built-in interpreter runs in your browser without AI/);
  assert.match(transcript, /publishing them require a hosted workspace/);
  assert.match(transcript, /East earned \$44,000/);
  assert.match(transcript, /December had the most revenue at \$14,230/);
});

test('the fixed Orders link is available outside the player and transcript alongside the general demo', () => {
  const besidePlayer = hero.slice(hero.indexOf('</video>'), hero.indexOf('<details class="tour-notes">'));
  assert.match(besidePlayer, /<\/div>\s*<\/div>\s*<div class="tour-question">\s*<a [^>]*href="demo\/#\/sample\/tour-orders">Try this question<\/a>/);
  assert.match(hero, /href="demo\/">Try the live demo<\/a>/);
  assert.doesNotMatch(hero, /different sample dataset/);
});
