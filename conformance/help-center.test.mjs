import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildHelp, parseGuide, validateHistory } from '../site/build-help.mjs';
import { helpPages, helpTasks, marketingFiles, requireMarketing } from '../ops/serverless/frontend-policy.mjs';
import { releaseRecord } from '../ops/serverless/help-receipt.mjs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const sample = read('docs/help/sample.md');
const history = JSON.parse(read('docs/help/releases.json'));

test('#554 public inventory contains only reviewed static pages and local search', () => {
  buildHelp(true);
  assert.equal(new Set(marketingFiles).size, marketingFiles.length);
  const content = helpPages.map(path => read('site/' + path)).join('\n');
  assert.doesNotMatch(content, /\/api\/|data:image|analytics\.js|\/admin\/|\bon\w+=|<style|style="/i);
  for (const path of helpPages) {
    assert.ok(marketingFiles.includes('marketing/' + path));
    assert.ok(read('site/' + path).includes('rel="canonical" href="https://getopensight.org/' + path.slice(0, -10) + '"'));
  }
  const script = read('site/help/help.js');
  assert.doesNotMatch(script, /fetch|XMLHttpRequest|location|sendBeacon|Storage|innerHTML|postMessage|cookie|WebSocket/i);
  assert.doesNotMatch(read('site/help/help.css'), /url\(|@import/i);
  assert.equal(helpTasks.length, new Set(helpTasks).size);
  const files = Object.fromEntries(marketingFiles.map(k => [k, 'a'.repeat(64)]));
  requireMarketing(files, true);
  delete files['marketing/help/index.html'];
  assert.throws(() => requireMarketing(files, true), /MARKETING_BUNDLE_REQUIRED/);
});

test('#555 Markdown rejects private, unsafe or incomplete material before rendering', () => {
  assert.equal(parseGuide('sample', sample).steps.length, 5);
  for (const [from, to] of [
    ['"public"', '"admin"'], ['"ask",', '"unknown",'], ['"ask",', '"sample",'], ['"ask",', '"connect-data",'],
    ['"v1"', '"bad date"'], ['start.png', '../private.png'], ['start.png', 'unknown.png'],
    ['(/demo/)', '(javascript:alert)'], ['(/demo/)', '(/api/admin/help)'], ['**Enter**', '<img src=x>'],
  ]) {
    const changed = sample.replace(from, to);
    assert.notEqual(changed, sample);
    assert.throws(() => parseGuide('sample', changed));
  }
  assert.throws(() => parseGuide('sample', sample.replace('"ask",', '').replace('"connect-data",', '')));
});

test('#554 deployment dates are independent of edits, builds and subsequent deployments', () => {
  const dates = validateHistory(history);
  for (const slug of helpTasks) {
    const guide = parseGuide(slug, read('docs/help/' + slug + '.md'));
    const date = dates.get(slug + '@' + guide.revision);
    const html = read('site/help/' + slug + '/index.html');
    assert.equal(html.includes('Pending release verification'), !date);
  }
  const first = history[0], second = history[1];
  assert.throws(() => validateHistory([first, { ...second, receipt: first.receipt }]));
  assert.throws(() => validateHistory([first, { ...second, revisions: first.revisions }]));
  assert.throws(() => validateHistory([{ ...first, changes: [] }]));
  assert.throws(() => validateHistory([{ ...first, changes: [{ group: 'New', text: 'Private', task: 'private' }] }]));
  const record = { id: 'c'.repeat(64), source: 'a'.repeat(40), completedAt: 1000, configuration: 'private' };
  const review = { source: record.source, completed: new Date(1000).toISOString(), changes: first.changes, revisions: [] };
  const projected = releaseRecord(record, review);
  assert.ok(!JSON.stringify(projected).includes('private'));
  assert.throws(() => releaseRecord(record, { ...review, source: 'b'.repeat(40) }));
  assert.throws(() => releaseRecord({ ...record, completedAt: 2000 }, review));
  assert.throws(() => releaseRecord({ ...record, marketing: { source: 'd'.repeat(40) } }, review));
  assert.throws(() => releaseRecord(record, { ...review, changes: [{ group: 'New', text: 'Added', private: true }] }));
});

test('#468 pending help copy is validated and cannot appear in deployment history or date an article', () => {
  const draft = { pending: true, changes: [{ group: 'New', task: 'embed', text: 'Try a prepared dashboard.' }] };
  assert.equal(validateHistory([draft]).size, 0);
  assert.throws(() => validateHistory([{ ...draft, revisions: ['embed@v2'] }]));
  assert.throws(() => validateHistory([{ ...draft, changes: [{ group: 'New', text: '<unsafe>' }] }]));
  const published = read('site/help/releases/index.html');
  const verified = history.filter(item => !item.pending);
  assert.equal(published.match(/<section class="timeline"/g)?.length, verified.length);
  for (const item of verified) assert.ok(published.includes('id="release-' + item.receipt.slice(0, 12) + '"'));
});
