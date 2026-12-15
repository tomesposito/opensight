import { seedOrders } from '../marketing-tour/orders.mjs';
import { assert, button, launchBrowser, navigate, runJourney, startHostedStack } from './harness.mjs';

const sheet = 'Sales overview';
const analyses = '/api/v1/analyses';
const calculation = { dataSetIdentifier: 'sales_data', name: 'O sum revenue', expression: 'sum({revenue})' };

async function viewData(card) {
  const summary = card.locator('summary').filter({ hasText: 'View data' });
  await summary.click();
  const rows = await card.locator('tbody tr').evaluateAll(rows => rows.map(row => [...row.cells].map(cell => cell.textContent)));
  await summary.click();
  return rows;
}

async function checkOverview(page, category) {
  await page.getByRole('tab', { name: sheet, selected: true }).waitFor();
  const cards = page.locator('.author-card .visual-card');
  // Four hosted queries can queue behind the plan previews on a busy runner.
  await page.waitForFunction(() => document.querySelectorAll('.author-card .chart svg').length === 4
    || document.querySelector('[aria-label="Unavailable fields"]'), undefined, { timeout: 90000 });
  const unavailable = await page.locator('[aria-label="Unavailable fields"] li').count();
  assert.doesNotMatch(await page.locator('.author-workspace').innerText(), /missing from (?:the )?dataset/i);
  assert.equal(unavailable, 0);
  assert.equal(await cards.count(), 4);
  for (const card of await cards.all()) await card.locator('.chart svg').waitFor();
  const kinds = await cards.locator('.chart-kind').allTextContents();
  assert.deepEqual(kinds, ['kpi', 'bar', 'line', category]);
  assert.match(await cards.first().locator('.chart svg').textContent(), /122,770/);
  const total = await viewData(cards.nth(0));
  const regions = await viewData(cards.nth(1));
  const months = await viewData(cards.nth(2));
  const categories = await viewData(cards.nth(3));
  assert.deepEqual(total, [['122,770']]);
  const east = regions.find(row => row[0] === 'East');
  assert.deepEqual(east, ['East', '44,000']);
  assert.equal(months.length, 12);
  assert.deepEqual(months.at(-1), ['2026-12', '14,230']);
  assert.deepEqual(categories.map(row => row[0]).sort(), ['Hardware', 'Services', 'Software', 'Support']);
  for (const rows of [regions, months, categories]) {
    assert.equal(rows.reduce((sum, row) => sum + Number(row[1].replaceAll(',', '')), 0), 122770);
  }
  return { kinds, total: total[0][0], east: east[1], months: months.length, categories: categories.length, unavailable };
}

await runJourney('j13-ask-o-reopen', 'Author', async j => {
  const stack = await startHostedStack({ aiStub: true });
  j.cleanup(stack.stop);
  await seedOrders(stack.fixture);
  const browser = await launchBrowser(j);
  async function freshPage() {
    // Source creation advances the policy revision, so sign in after seeding.
    const page = await browser.page(stack, (await stack.fixture.login()).token);
    await page.setViewportSize({ width: 1740, height: 1550 });
    page.setDefaultTimeout(45000);
    return page;
  }

  for (const category of ['pie', 'bar']) {
    const scenario = category === 'pie' ? 'edited' : 'unchanged';
    const title = `Regional sales (${scenario})`;
    const editor = await freshPage();
    await j.step(`${scenario}-ask-and-build`, editor, async () => {
      await editor.goto(stack.origin + '/#/data');
      await button(editor, 'Orders').click();
      await button(editor, 'Generate analysis').click();
      await button(editor, 'Assign revenue').waitFor();
      await editor.getByLabel('Analysis title', { exact: true }).fill(title);
      await editor.getByRole('button', { name: /^Ask a question about / }).click();
      const panel = editor.locator('.q-side-panel');
      await panel.getByRole('switch', { name: 'Generative mode' }).check();
      await panel.locator('#o-question').fill('Which region led in revenue?');
      await button(panel, 'Ask').click();
      await panel.locator('.o-result .chart svg').waitFor();
      const regions = await viewData(panel.locator('.o-result'));
      assert.deepEqual(regions.find(row => row[0] === 'East'), ['East', '44,000']);
      await button(panel, 'Build a dashboard').click();
      await panel.getByLabel('Dashboard prompt').fill('Build a sales overview');
      await button(panel, 'Build dashboard').click();
      await panel.getByText('4 tiles delivered', { exact: false }).waitFor();
      const last = editor.locator('.o-staging-grid article').nth(3);
      await last.locator('.chart-kind').filter({ hasText: /^bar$/i }).waitFor();
      if (category === 'pie') {
        await panel.locator('.o-plan-list li').nth(3).getByRole('button').first().click();
        await panel.getByLabel('Visual step').selectOption('pie');
        await last.locator('.chart-kind').filter({ hasText: /^pie$/i }).waitFor();
      }
      await button(editor, 'Add as new sheet').click();
      await button(editor, 'Close Ask O').click();
      return checkOverview(editor, category);
    });

    let saved;
    await j.step(`${scenario}-save`, editor, async () => {
      const [response] = await Promise.all([
        editor.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(analyses)),
        button(editor, 'Save analysis').click(),
      ]);
      assert.equal(response.status(), 201);
      const { AnalysisId, Errors } = await response.json();
      await editor.getByText('Analysis saved to this hosted workspace.', { exact: true }).first().waitFor();
      // The server planner reports opensightO provenance as unsupported for
      // execution. Keep those diagnostics visible alongside editor results.
      for (const error of Errors) {
        assert.equal(error.errorCode, 'ANALYSIS_VISUAL_NOT_EXECUTABLE');
        assert.match(error.message, /\.opensightO: unrecognized execution property$/);
      }
      const input = response.request().postDataJSON();
      assert.equal(AnalysisId, input.analysisId);
      assert.deepEqual(input.definition.calculatedFields, [calculation]);
      assert.equal(response.headers().etag, '"1"');
      saved = { id: AnalysisId, version: 1, input };
      return { version: saved.version, calculation, plannerDiagnostics: Errors };
    });
    await editor.context().close();

    // A new login and an empty browser context rule out a recovered local draft.
    const reopened = await freshPage();
    await j.step(`${scenario}-fresh-reopen`, reopened, async () => {
      await reopened.goto(stack.origin);
      await reopened.locator('.app-shell').waitFor();
      await navigate(reopened, 'analyses');
      const list = reopened.getByRole('region', { name: 'Hosted analyses' });
      const [response] = await Promise.all([
        reopened.waitForResponse(r => r.url().endsWith(`${analyses}/${saved.id}/reopen`)),
        list.getByRole('link', { name: title, exact: true }).click(),
      ]);
      assert.equal(response.status(), 200);
      const record = await response.json();
      assert.equal(record.id, saved.id);
      assert.equal(record.version, saved.version);
      assert.deepEqual(record.datasetBindings, saved.input.datasetBindings);
      assert.deepEqual(record.definition.calculatedFields, [calculation]);
      const visuals = definition => definition.sheets.find(s => s.name === sheet).visuals;
      assert.deepEqual(visuals(record.definition), visuals(saved.input.definition));
      await reopened.getByRole('tab', { name: sheet, exact: true }).click();
      return { via: 'My analyses in a fresh session', version: record.version, ...await checkOverview(reopened, category) };
    });
    await reopened.context().close();
  }
});
