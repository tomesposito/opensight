// Run against the actual packaged app in the network-disabled browser stage.
// Hold both responses until the forms are usable. No sleeps based on service latency.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromiumPage } from '../../packages/web/test/chromium.mjs';
import { frontendFiles } from './release-safety.mjs';
import { digest } from './release-manifest.mjs';
import { frontendMetadata } from './frontend-policy.mjs';

const dir = process.argv[2];
const files = frontendFiles(JSON.parse(readFileSync(join(dir, 'manifest.json'))), true);
const session = { id: 'author', tenantId: 'fixture', namespaceId: 'default', name: 'Test author', role: 'author' };
const source = { id: 'orders', connectorId: 'snowflake', available: true, columns: [{ name: 'city', type: 'STRING' }] };
const gates = { 'prep-datasets': [], 'prep-sources': [] };
const counts = { 'prep-datasets': 0, 'prep-sources': 0 };
const unexpected = [];
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  const name = path === '/' ? 'index.html' : path.slice(1);
  const json = (value, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
  if (req.method === 'GET' && Object.hasOwn(files, name) && !name.startsWith('marketing/')) {
    const bytes = readFileSync(join(dir, name));
    assert.equal(digest(bytes), files[name], 'Packaged asset mismatch');
    if (name === 'index.html') res.setHeader('Set-Cookie', 'opensight-session-hint=1; Path=/; SameSite=Strict');
    res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'");
    res.writeHead(200, { 'Content-Type': frontendMetadata(name).ContentType }).end(bytes);
    return;
  }
  if (req.method === 'POST' && path === '/api/api/startup') return json({ state: 'ready' });
  if (req.method === 'POST' && path === '/api/api/auth/restore') {
    return json({ tenantId: session.tenantId, token: 'offline', expiresAt: Date.now() + 600000 });
  }
  if (req.method === 'GET' && req.headers.authorization === 'Bearer offline') {
    if (path === '/api/api/session') return json(session);
    for (const key of Object.keys(gates)) {
      if (path === '/api/api/' + key) {
        counts[key]++;
        gates[key].push(json);
        return;
      }
    }
  }
  unexpected.push(req.method + ' ' + path);
  json({}, 404);
});
const browser = await chromiumPage();
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await browser.setViewportSize({ width: 1440, height: 960 });
  await browser.evaluate(url => location.assign(url), 'http://127.0.0.1:' + server.address().port + '/#/data/sources');
  async function until(label, predicate, arg) {
    const end = Date.now() + 10000;
    do {
      assert.deepEqual(unexpected, []);
      if (await browser.evaluate(predicate, arg)) return;
      await delay(25);
    } while (Date.now() < end);
    const state = await browser.evaluate(() => [document.title, document.querySelector('dialog[open] h2')?.innerText,
      [...document.querySelectorAll('[data-connector-icon]')].map(icon => icon.dataset.connectorIcon)]);
    throw Error('Connector preflight timed out at ' + label + ' ' + JSON.stringify({ counts, state }));
  }
  const button = (text, root = 'dialog[open]') => until(text, ([text, root]) => {
    const el = [...document.querySelectorAll(root + ' button')].find(b => b.innerText.trim() === text && !b.disabled && b.checkVisibility());
    if (el) { el.click(); return true; }
  }, [text, root]);

  async function pending(round) {
    for (let i = 0; i < 400 && !Object.values(gates).every(q => q.length); i++) await delay(25);
    assert.deepEqual(counts, { 'prep-datasets': round, 'prep-sources': round });
  }
  await button('Create data source', '.data-tools');
  const engines = ['mysql', 'postgresql', 'mariadb', 'redshift-manual', 'athena', 'snowflake'];
  for (const id of engines) {
    await until(id + ' tile', id => {
      const icon = document.querySelector('dialog[open] .data-connector-tile svg[data-connector-icon="' + id + '"]');
      if (icon?.checkVisibility() && icon.childElementCount) { icon.closest('label').click(); return true; }
    }, id);
    await button('Next');
    await until(id + ' setup', id => {
      const form = document.querySelector('dialog[open] .db-setup form');
      const field = id === 'snowflake' ? 'account' : id === 'athena' ? 'region' : 'host';
      const dialog = form?.closest('dialog');
      return form?.elements[field]?.checkVisibility() && !form.elements[field].disabled &&
        dialog.querySelector('header svg[data-connector-icon="' + id + '"]')?.checkVisibility() &&
        form.querySelector('input[type="password"]')?.checkVisibility() &&
        form.elements.consent?.required && !form.elements.consent.checked &&
        dialog.innerText.includes('Checking saved sources') && dialog.innerText.includes('Test connection');
    }, id);
    if (id !== 'snowflake') await button('Back');
  }
  await pending(1);
  await browser.evaluate(() => {
    const field = document.querySelector('.db-setup input[name=account]');
    field.value = 'example-account';
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const datasets = { datasets: [], persistence: 'durable' };
  gates['prep-datasets'].shift()(datasets);
  gates['prep-sources'].shift()({}, 500);
  await button('Retry');
  await until('retry requests', () => document.querySelector('.db-setup [role=status]')?.innerText.includes('Checking saved sources'));
  await pending(2);
  gates['prep-sources'].shift()([source]);
  gates['prep-datasets'].shift()(datasets);
  await until('saved choices', () => document.querySelector('.db-modes')?.innerText.includes('Saved sources'));
  assert.equal(await browser.evaluate(() => document.querySelector('.db-setup input[name=account]')?.value), 'example-account');
  await button('Saved sources');
  await until('saved table', () => document.querySelector('.db-setup select option[value=orders]')?.textContent === 'orders');
  assert.deepEqual(counts, { 'prep-datasets': 2, 'prep-sources': 2 });
  assert.deepEqual(unexpected, []);
  console.log('Packaged hosted UI passed: six forms before discovery, one catalog load and one explicit retry.');
} finally {
  server.close();
  server.closeAllConnections();
  await browser.close();
}
