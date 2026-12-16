import { assert, button, launchBrowser, runJourney, startStaticSite } from './harness.mjs';

const tableRows = page => page.locator('.o-result tbody tr').evaluateAll(rows => rows.map(r => [...r.cells].map(c => c.textContent)));
const storage = page => page.evaluate(() => ({ ...localStorage }));

async function tryTourQuestion(j, stack, page, phone) {
  const device = phone ? 'phone' : 'keyboard';
  const link = page.getByRole('link', { name: 'Try this question', exact: true });
  const input = page.locator('#o-question');
  const view = page.locator('.o-result summary').filter({ hasText: 'View data' });
  const posts = j.analytics.posts.length, loads = j.analytics.arrayJsLoads;
  const unexpected = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.origin === stack.origin && (request.method() !== 'GET' || url.pathname.startsWith('/api/'))) {
      unexpected.push([request.method(), url.pathname]);
    }
  });
  if (phone) {
    // Exercise both local editors before returning as a repeat visitor.
    await page.goto(stack.origin + '/demo/#/data/preparation');
    await page.getByLabel('Dataset name', { exact: true }).fill('Existing dataset');
    await page.waitForFunction(() => localStorage.getItem('opensight-prep-draft')?.includes('Existing dataset'));
    await page.goto(stack.origin + '/demo/#/analyses/author');
    await page.getByLabel('Analysis title', { exact: true }).fill('Existing analysis');
    await button(page, 'Save draft').click();
    await page.waitForFunction(() => localStorage.getItem('opensight.author.drafts.v1.demo')?.includes('Existing analysis'));
    await page.setViewportSize({ width: 320, height: 720 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.route(/\/assets\/hero\.(mp4|webm)$/, route => route.abort());
  }
  await j.step('tour-home-' + device, page, async () => {
    await page.goto(stack.origin);
    if (phone) {
      await link.scrollIntoViewIfNeeded();
      await page.locator('.tour > img').waitFor();
    } else {
      assert.ok(await page.locator('.hero-video').evaluate(v => matchMedia('(prefers-reduced-motion: reduce)').matches && v.paused && !v.readyState));
      for (let i = 0; i < 40 && !await link.evaluate(a => a === document.activeElement); i++) await page.keyboard.press('Tab');
      assert.ok(await link.evaluate(a => a === document.activeElement), 'Tab reaches Try this question');
    }
    assert.equal(await link.getAttribute('href'), 'demo/#/sample/tour-orders');
    assert.ok(await link.isVisible());
  });
  const before = await storage(page);
  if (phone) {
    assert.match(before['opensight-prep-draft'], /Existing dataset/);
    assert.match(before['opensight.author.drafts.v1.demo'], /Existing analysis/);
  }
  await j.step('try-question-' + device, page, async () => {
    if (phone) await link.click(); else await page.keyboard.press('Enter');
    await input.waitFor();
    assert.equal(page.url(), stack.origin + '/demo/#/sample/tour-orders');
    assert.equal(await input.inputValue(), 'revenue by region');
    assert.equal(await page.locator('.o-answer').count(), 0);
    assert.deepEqual(await storage(page), before);
    const copy = await page.locator('main').innerText();
    assert.match(copy, /Orders tour sample/);
    assert.match(copy, /built-in interpreter runs locally without AI or credits/);
    assert.match(copy, /AI dashboard generation and publishing require a hosted workspace/);
    if (phone) await button(page, 'Ask').click(); else await page.keyboard.press('Enter');
    // Wait for four filled bars, excluding zero-height grid lines.
    await page.waitForFunction(() => [...document.querySelectorAll('.o-result .chart svg path')]
      .filter(path => path.getBBox().width > 0 && path.getBBox().height > 0 && path.getAttribute('fill') !== 'none').length >= 4);
    assert.match(await page.locator('.o-source').innerText(), /Local query on synthetic Orders/);
    await view.press('Enter');
    assert.deepEqual(await tableRows(page), [['East', '44,000'], ['North', '25,580'], ['South', '19,520'], ['West', '33,670']]);
  });
  await j.step('edit-question-' + device, page, async () => {
    await input.fill('revenue by category');
    await input.press('Enter');
    await page.getByLabel('Visual step').selectOption('pie');
    await page.locator('.o-result .chart-kind').filter({ hasText: /^pie$/i }).waitFor();
    await view.press('Enter');
    assert.deepEqual(await tableRows(page), [['Hardware', '20,020'], ['Services', '31,820'], ['Software', '50,820'], ['Support', '20,110']]);
    assert.equal(page.url(), stack.origin + '/demo/#/sample/tour-orders');
    assert.deepEqual(await storage(page), before);
  });
  await j.step('reset-and-leave-' + device, page, async () => {
    await button(page, 'Reset sample').press('Enter');
    assert.equal(await input.inputValue(), 'revenue by region');
    assert.equal(await page.locator('.o-answer').count(), 0);
    assert.deepEqual(await storage(page), before);
    await page.getByRole('link', { name: 'Leave sample' }).press('Enter');
    await page.locator('.home-page .chart svg').first().waitFor();
    assert.deepEqual(await storage(page), before);
    assert.deepEqual(unexpected, []);
    assert.equal(j.analytics.arrayJsLoads - loads, 1);
    assert.equal(j.analytics.posts.length - posts, 1, 'Only the homepage sends a pageview');
  });
  await j.step(phone ? 'reject-question-in-hash' : 'fixed-sample-selector', null, async () => {
    const suffix = phone ? '?question=ignored' : '/extra';
    await page.goto(stack.origin + '/demo/#/sample/tour-orders' + suffix);
    await page.getByRole('heading', { name: 'Page not found' }).waitFor();
    assert.equal(await input.count(), 0);
    assert.deepEqual(await storage(page), before);
  });
}

await runJourney('j1-discover', 'Evaluator', async j => {
  const stack = await startStaticSite(); j.cleanup(stack.stop);
  const browser = await launchBrowser(j), page = await browser.page(stack);
  await j.step('homepage', page, async () => {
    const response = await page.goto(stack.origin);
    assert.equal(await response.headerValue('content-security-policy'), stack.csp);
    const hero = await page.locator('.hero').innerText();
    assert.match(hero, /open.source/i);
    if (!/QuickSight/i.test(hero)) j.gap('hero-quicksight-proposition', 'The hero states the QuickSight-compatible proposition.', hero);
    else assert.match(hero, /QuickSight/i);
    await page.locator('.hero').getByRole('link', { name: 'Try the live demo', exact: true }).waitFor();
    await page.getByRole('link', { name: 'Login', exact: true }).waitFor();
    assert.ok(await page.locator('a[href="https://github.com/tomesposito/opensight"]').count());
  });
  await j.step('crawler-files', page, async () => {
    for (const [path, pattern] of [['/robots.txt', /User-agent:/], ['/sitemap.xml', /<urlset/]]) {
      const result = await page.evaluate(async path => { const r = await fetch(path); return { status: r.status, type: r.headers.get('content-type'), text: await r.text() }; }, path);
      assert.equal(result.status, 200); assert.match(result.type, /text|xml/); assert.match(result.text, pattern); assert.doesNotMatch(result.text, /<!doctype html>/i);
    }
    return 'Repo-side static serving returns actual robots.txt and sitemap.xml (#149); no deployed-host claim.';
  });
  const access = page.getByRole('link', { name: /request access|waitlist/i }).or(page.getByRole('button', { name: /request access|waitlist/i }));
  if (!await access.count()) j.gap('request-access', 'On-site request access with confirmation and manual provisioning expectations (D-79).', 'D-79 request access has no on-site entry point');
  else await j.step('request-access-entry', page, async () => { await access.first().waitFor(); return await access.allTextContents(); });
  const homepagePosts = j.analytics.posts.length;
  await j.step('live-demo', page, async () => {
    await page.locator('.hero').getByRole('link', { name: 'Try the live demo', exact: true }).click();
    await page.locator('.chart svg').first().waitFor();
    assert.ok(await page.locator('.chart svg path').count(), 'Dashboard SVG has drawable content');
  });
  await j.step('ask-o-sample', page, async () => {
    await page.getByRole('button', { name: /^Ask a question about / }).click();
    await page.locator('#o-question').fill('revenue by region'); await page.locator('#o-question').press('Enter');
    await page.locator('.o-result .chart svg').waitFor();
    await page.locator('.o-result summary').filter({ hasText: 'View data' }).click();
    assert.deepEqual(await tableRows(page), [['East', '500'], ['West', '400']]);
    assert.match(await page.locator('.o-source').innerText(), /Offline demo/);
    return 'The supported sample question recomputes synthetic sales: East 500, West 400.';
  });
  await j.step('analytics-pageview', null, () => {
    const { arrayJsLoads, posts } = j.analytics;
    assert.equal(arrayJsLoads, 1, 'one array.js load across the homepage and demo');
    assert.equal(homepagePosts, 1, 'one analytics POST on the homepage');
    assert.equal(posts.length, 1, 'no additional POST from the demo');
    const pageviews = posts.filter(p => p.method === 'POST' && p.host === 'us.i.posthog.com'
      && p.event === '$pageview' && p.hasToken).length;
    assert.equal(pageviews, 1, 'one $pageview with a project token at the approved host');
    return { arrayJsLoads, $pageview: pageviews };
  });
  await tryTourQuestion(j, stack, await browser.page(stack), false);
  await tryTourQuestion(j, stack, await browser.page(stack), true);
});
