// Record only product pixels. The hosted journey harness supplies the local
// transport, synthetic workspace and offline AI provider used in J4.
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { seedOrders } from './orders.mjs';
import { assert, button, launchBrowser, routeBridge, runJourney, startHostedStack } from '../persona-journeys/harness.mjs';

const output = resolve(process.env.OPENSIGHT_TOUR ?? '.opensight/tour', 'shots');
const question = 'Which region led in revenue?';
const prompt = 'Build a sales overview';

await runJourney('marketing-tour', 'AI Assistant and dashboard authoring', async journey => {
  await mkdir(output, { recursive: true });
  const stack = await startHostedStack({ aiStub: true });
  journey.cleanup(stack.stop);
  await seedOrders(stack.fixture);
  const { browser } = await launchBrowser(journey);
  const context = await browser.newContext({
    viewport: { width: 1740, height: 1550 }, deviceScaleFactor: 3, locale: 'en-US',
    reducedMotion: 'reduce', serviceWorkers: 'block',
    extraHTTPHeaders: { Authorization: 'Bearer ' + (await stack.fixture.login()).token },
  });
  await routeBridge(context, stack, journey);
  const page = await context.newPage();
  page.setDefaultTimeout(45000);
  const frames = {};
  const capture = async (name, clip) => {
    await page.screenshot({ path: resolve(output, name + '.png'), clip, animations: 'disabled' });
    frames[name] = clip;
  };
  const detail = async (name, locator, pad = 0) => {
    const b = await locator.boundingBox();
    assert.ok(b, name + ' is missing');
    await capture(name, { x: Math.floor(b.x) - pad, y: Math.floor(b.y) - pad,
      width: Math.ceil(b.width) + 2 * pad, height: Math.ceil(b.height) + 2 * pad });
  };
  const type = async (key, input, value, clip) => {
    await input.click();
    await capture(key + 0, clip);
    for (let i = 0; i < value.length; i++) {
      await input.pressSequentially(value[i]);
      await capture(key + (i + 1), clip);
    }
    assert.equal(await input.inputValue(), value);
  };
  const park = () => page.mouse.move(1200, 110);
  const loaded = async selector => {
    await page.waitForFunction(s => document.querySelectorAll(s + ' .chart svg').length === 4, selector);
    await page.waitForTimeout(450); // Wait for chart layout and font metrics.
  };
  await page.goto(stack.origin + '/#/data');
  await button(page, 'Orders').click();
  await button(page, 'Generate analysis').click();
  await button(page, 'Assign revenue').waitFor();
  await page.getByLabel('Analysis title', { exact: true }).fill('Regional sales');
  await page.getByRole('button', { name: /^Ask a question about / }).click();
  const panel = page.locator('.q-side-panel');
  await panel.getByRole('switch', { name: 'Generative mode' }).check();
  const cut = (y, height) => ({ x: 1342, y, width: 398, height });
  await type('ask', panel.locator('#o-question'), question, cut(0, 210));
  await button(panel, 'Ask').click();
  await park();
  await panel.locator('.o-result .chart svg').waitFor();
  await panel.getByText(/9 of 10 credits left/).waitFor();
  assert.match(await panel.locator('.o-grounding').first().innerText(), /revenue.*region/);
  await capture('answer', cut(0, 965));
  const view = panel.locator('.o-result summary').filter({ hasText: 'View data' });
  await view.click();
  await park();
  const results = await panel.locator('.o-result tbody tr').evaluateAll(rows =>
    rows.map(r => [...r.cells].map(c => c.textContent)));
  assert.deepEqual(results, [['East', '44,000'], ['North', '25,580'], ['South', '19,520'], ['West', '33,670']]);
  await capture('proof', cut(0, 1220));
  await button(panel, 'Build a dashboard').click();
  await park();
  await capture('build', cut(0, 362));
  await type('plan', panel.getByLabel('Dashboard prompt'), prompt, cut(262, 44));
  await button(panel, 'Build dashboard').click();
  await park();
  await panel.getByText('4 tiles delivered', { exact: false }).waitFor();
  const cards = page.locator('.o-staging-grid article');
  await loaded('.o-staging-grid');
  assert.equal(await cards.count(), 4);
  await capture('proposed', cut(0, 892));
  await detail('approve', page.locator('.o-staging-banner'));
  for (const [index, key] of ['total', 'region', 'month', 'category'].entries()) {
    await detail(key, cards.nth(index).locator('.visual-card'));
  }
  await panel.locator('.o-plan-list li').nth(3).getByRole('button').first().click();
  await park();
  await capture('bar', cut(0, 892));
  await panel.getByLabel('Visual step').selectOption('pie');
  await cards.last().locator('.chart-kind').filter({ hasText: /^pie$/i }).waitFor();
  await loaded('.o-staging-grid');
  await capture('pie', cut(0, 892));
  await detail('breakdown', cards.last().locator('.visual-card'));
  await button(page, 'Add as new sheet').click();
  await loaded('.author-card');
  await button(page, 'Close AI Assistant').click();
  await park();
  await loaded('.author-card');
  await capture('editor', { x: 0, y: 0, width: 1740, height: 1390 });
  const month = page.locator('.author-card .visual-card').nth(2);
  await detail('trend', month);
  const chart = month.locator('.chart svg');
  const points = await chart.locator('path').evaluateAll(nodes => nodes.map(n => {
    const { x, y, width, height } = n.getBoundingClientRect();
    return { x: x + width / 2, y: y + height / 2, width, height };
  }).filter(b => b.width > 3 && b.width < 18 && Math.abs(b.width - b.height) < 1).sort((a, b) => a.x - b.x));
  const end = points.at(-1);
  assert.ok(end && Math.abs(end.x - frames.trend.x - 472) < 5 && Math.abs(end.y - frames.trend.y - 85) < 5,
    'Check the final point and update the pointer coordinates if the layout changed');
  await page.mouse.move(end.x, end.y);
  await page.waitForTimeout(450);
  await detail('peak', month);
  await park();
  await month.locator('summary').filter({ hasText: 'View data' }).click();
  const months = await month.locator('tbody tr').evaluateAll(rows => rows.map(r => [...r.cells].map(c => c.textContent)));
  assert.equal(months.length, 12);
  const revenue = row => Number(row[1].replaceAll(',', ''));
  assert.deepEqual(months.at(-1), ['2026-12', '14,230']);
  assert.ok(months.slice(0, -1).every(row => revenue(row) < revenue(months.at(-1))));
  assert.equal(months.reduce((total, row) => total + revenue(row), 0), 122770);
  await writeFile(resolve(output, 'shots.json'), JSON.stringify({ frames, question, prompt }, null, 2));
});
