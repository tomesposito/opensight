// #582. Use a local hosted fixture with no GitHub token, and the built offline demo.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { h8Fixture, serveH8 } from '../../api/test/h8-helpers.mjs';

const { chromium } = createRequire(resolve(process.env.OPENSIGHT_SCREENSHOT_TOOLS ?? '/home/hatch/workspace/tools/screenshots', 'package.json'))('playwright-core');
const output = resolve(process.env.OPENSIGHT_SCREENSHOT_OUTPUT ?? '/tmp/582-browser');
await mkdir(output, { recursive: true });
const cleanup = [], t = { after: fn => cleanup.push(fn) };
const browser = await chromium.launch({ executablePath: process.env.OPENSIGHT_CHROMIUM ?? '/opt/meta-chromium/chrome',
  args: ['--no-sandbox', '--disable-background-networking', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
const errors = [], external = [], reports = [];
page.on('pageerror', error => errors.push(error.message));
page.setDefaultTimeout(10000);
const button = name => page.getByRole('button', { name, exact: true });
async function shot(name, options = {}) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Horizontal overflow on ' + name);
  await page.screenshot({ path: resolve(output, name + '.png'), ...options });
}
try {
  const f = await h8Fixture(t), origin = f.env.OPENSIGHT_PUBLIC_ORIGIN;
  await f.db.transaction(async c => {
    await c.query("UPDATE h1_tenants SET display_name = 'Sample workspace' WHERE tenant_id = 'tenant-one'");
    await c.query("UPDATE h1_resources SET body = ? WHERE kind = 'user' AND resource_id = 'admin'",
      [JSON.stringify({ name: 'Sample administrator', role: 'administrator' })]);
  });
  const serving = await serveH8(t, f, { security: { authenticate: async () => ({ namespaceId: 'one', userId: 'admin' }) } });
  await page.route(/^https?:/, async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) { external.push(url.origin); return route.abort(); }
    if (url.pathname.startsWith('/api/')) {
      const headers = { ...req.headers() }; delete headers.host; delete headers['content-length'];
      const path = url.pathname.slice(4), body = req.postData() ? req.postDataJSON() : undefined;
      if (path === '/api/error-reports' && body) reports.push(body);
      const result = await serving.request(path, { method: req.method(), headers, body });
      return route.fulfill({ status: result.status, contentType: 'application/json', body: JSON.stringify(result.body) });
    }
    const file = new URL('../dist' + (url.pathname.startsWith('/assets/') ? url.pathname : '/index.html'), import.meta.url);
    return route.fulfill({ contentType: file.pathname.endsWith('.js') ? 'text/javascript' : file.pathname.endsWith('.css') ? 'text/css' : 'text/html', body: await readFile(file) });
  });
  await page.goto(origin + '/#/data', { waitUntil: 'networkidle' });
  const account = page.locator('.account-menu summary');
  await account.click();
  const action = button('Report a problem');
  await action.waitFor();
  const menu = { clip: { x: 920, y: 0, width: 360, height: 344 } };
  await shot('report-account-clean', menu);
  const highlight = await page.addStyleTag({ content: '.account-panel .report-problem { outline: 2px solid #2352ab; outline-offset: 2px; border-radius: 2px; }' });
  await shot('report-account', menu);
  await highlight.evaluate(node => node.remove());
  await action.click();
  await button('Send report').waitFor();
  await page.locator('.report-dialog dd').first().waitFor();
  assert.equal(reports.length, 0);
  const details = await page.locator('.report-dialog dd').allTextContents();
  await shot('report-preview', { clip: { x: 340, y: 105, width: 600, height: 590 } });
  await page.setViewportSize({ width: 390, height: 844 });
  await shot('report-mobile');
  await button('Send report').click();
  await page.getByText('Report saved. No public issue was filed.', { exact: true }).waitFor();
  await page.getByText('Report saved. No public issue was filed.', { exact: true }).waitFor({ state: 'hidden' });
  const { automatic, ...report } = reports[0];
  assert.equal(automatic, false);
  assert.deepEqual(details.sort(), Object.values(report).sort());
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(origin + '/#/admin/ai-settings');
  const check = page.getByLabel('Report errors automatically for this workspace');
  await check.waitFor();
  await page.getByText(/deployment|Query timeout/).first().waitFor();
  await page.waitForLoadState('networkidle');
  await shot('ai-provider-settings', { fullPage: true });
  await check.click();
  await page.getByText('Error reporting settings saved.').waitFor();
  await page.reload({ waitUntil: 'networkidle' });
  assert.equal(await check.isChecked(), false);
  await page.goto(origin + '/#/dashboards/missing-synthetic-dashboard');
  await page.locator('[role=alert] .report-problem').waitFor();
  assert.equal(reports.length, 1);
  await action.click();
  assert.equal(await page.locator('.report-dialog dd').first().textContent(), '/dashboards');
  await button('Cancel').click();
  await page.goto(origin + '/#/admin/ai-settings');
  await check.click();
  await page.getByText('Error reporting settings saved.').waitFor();
  await page.goto(origin + '/#/dashboards/missing-synthetic-dashboard');
  await page.locator('[role=alert] .report-problem').waitFor();
  await page.waitForLoadState('networkidle');
  assert.equal(reports.filter(report => report.automatic).length, 1);
  assert.doesNotMatch(JSON.stringify(reports), /missing-synthetic-dashboard|tenant-one|Sample administrator/);
  await page.goto(new URL('../dist/opensight-demo.html', import.meta.url).href + '#/data');
  await page.getByRole('tab', { name: 'Datasets' }).waitFor();
  await shot('demo-data');
  await account.click();
  assert.equal(await action.count(), 0);
  assert.deepEqual(errors, []); assert.deepEqual(external, []);
  console.log('Hosted desktop/mobile preview matched the sent report. Admin switch, automatic capture, banner, cancellation and offline absence passed. No external requests or browser errors.');
} catch (error) {
  console.log({ errors, external, reports });
  await page.screenshot({ path: resolve(output, 'failure.png'), fullPage: true });
  throw error;
} finally {
  await browser.close();
  for (const action of cleanup.reverse()) await action();
}
