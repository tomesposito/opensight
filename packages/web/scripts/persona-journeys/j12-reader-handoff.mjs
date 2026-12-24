import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { endpoints, registration, upload } from '../../../api/test/source-helpers.mjs';
import { assert, button, connectHostedMcp, launchBrowser, navigate, output, runJourney, startHostedStack } from './harness.mjs';

const title = 'Regional sales', datasetName = 'Sales', authorName = 'Sales author';
const main = { analysisId: 'regional-sales', datasetId: 'sales' };
const other = { analysisId: 'other-regional-sales', datasetId: 'other-sales' };
const api = '/api/v1';

function analysis({ analysisId, datasetId }) {
  const regions = ['east', 'west'];
  const column = columnName => ({ dataSetIdentifier: 'sales', columnName });
  return { analysisId, name: title, datasetBindings: { sales: { kind: 'prepared-dataset', id: datasetId } },
    definition: {
      dataSetIdentifierDeclarations: [{ identifier: 'sales', dataSetArn: `opensight:dataset:${datasetId}` }],
      calculatedFields: [],
      parameterDeclarations: [{ stringParameterDeclaration: { name: 'Region', parameterValueType: 'MULTI_VALUED', defaultValues: { staticValues: regions } } }],
      filterGroups: [{ filterGroupId: 'regions', status: 'ENABLED', crossDataset: 'SINGLE_DATASET', scopeConfiguration: { allSheets: {} },
        filters: [{ categoryFilter: { filterId: 'region-filter', column: column('region'), configuration: {
          customFilterConfiguration: { parameterName: 'Region', matchOperator: 'EQUALS', nullOption: 'NON_NULLS_ONLY' },
        } } }] }],
      sheets: [{ sheetId: 'summary', name: 'Summary',
        parameterControls: [{ dropdown: { parameterControlId: 'region-control', sourceParameterName: 'Region', title: 'Region',
          type: 'MULTI_SELECT', selectableValues: { values: regions } } }],
        visuals: [{ kpiVisual: { visualId: 'total', chartConfiguration: { fieldWells: {
          values: [{ numericalMeasureField: { fieldId: 'value', column: column('amount'), aggregationFunction: { simpleNumericalAggregation: 'SUM' } } }],
        } } } }],
      }],
    } };
}

function good(response, status = 200) {
  assert.equal(response.status, status, JSON.stringify(response.body));
  return response.body;
}
async function signIn(stack, member) {
  const { token } = await member.login();
  const request = (path, method, body, headers) => stack.request(path, method, body, `Bearer ${token}`, headers);
  const session = good(await request('/api/session'));
  assert.equal(session.id, member.identity.userId);
  return { token, request, session };
}
async function assets(member, expected) {
  const { items, nextCursor } = good(await member.request(`${api}/assets`));
  assert.equal(nextCursor, null);
  assert.deepEqual(items.map(({ kind, id, name }) => [kind, id, name]), expected);
}
async function prepare(member, datasetId, input, name = datasetName) {
  good(await member.request(`/api/datasets/${datasetId}/prep`, 'PUT', {
    name, pipeline: { version: 1, input, steps: [] }, expectedVersion: 0,
  }));
}
async function grantEast(member, path, sourceId, columns) {
  const before = await member.request(path);
  assert.equal(good(before).status, 'INPUT_NOT_GRANTED');
  const input = { sourceId, columns, predicate: { column: 'region', operator: 'eq', value: 'east' } };
  const granted = await member.request(path, 'PUT', { inputs: [input] }, { 'If-Match': before.headers.etag });
  assert.equal(good(granted).status, 'GRANTED');
  assert.equal(good(await member.request(path)).status, 'GRANTED');
}
async function observe(page, path, action) {
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith(path), { timeout: 45000 }),
    action(),
  ]);
  return response;
}
async function showTotal(page, card, total) {
  const visual = page.locator(card);
  await visual.locator('summary').filter({ hasText: 'View data' }).click({ timeout: 45000 });
  assert.deepEqual(await visual.locator('tbody td').allTextContents(), [String(total)]);
}
async function dashboardQuery(page, path, action, expectedControls, expectedRows) {
  const response = await observe(page, path, action);
  const request = response.request().postDataJSON();
  assert.deepEqual(request, { controlValues: expectedControls });
  const result = await response.json();
  assert.equal(response.status(), 200, JSON.stringify(result));
  assert.deepEqual(result.rows, expectedRows);
  return { controlValues: request.controlValues, rows: result.rows };
}
async function hidden(member, path, method, body) {
  const result = await member.request(path, method, body);
  assert.equal(result.status, 404, path);
  assert.equal(result.body.errorCode, 'RESOURCE_NOT_FOUND', path);
}

await runJourney('j12-reader-handoff', 'Author + Reader', async j => {
  const stack = await startHostedStack({ seedContent: false, sourceEndpoints: endpoints, aiStub: true });
  j.cleanup(stack.stop);
  const f = stack.fixture;
  let owner, foreignOwner, author, foreign, reader, sourceId, otherDashboard, draft;
  await j.step('clean-workspaces', null, async () => {
    const invite = { email: 'sales-author@example.test', name: authorName, role: 'author' };
    await f.provisioning.inviteMember('sales-author', f.tenant.tenantId, invite);
    owner = await f.enroll(invite.email);
    const administrator = { email: 'other-author@example.test', name: authorName };
    const tenant = await f.provisioning.provision('other-workspace', { name: 'Other workspace', displayName: 'Other workspace', administrator });
    foreignOwner = await f.enroll(administrator.email, tenant.tenantId);
    author = await signIn(stack, owner);
    foreign = await signIn(stack, foreignOwner);
    assert.equal(author.session.role, 'author');
    assert.equal(author.session.name, authorName);
    assert.equal(foreign.session.name, authorName);
    assert.notEqual(author.session.id, foreign.session.id);
    assert.notEqual(author.session.tenantId, foreign.session.tenantId);
    for (const member of [author, foreign]) {
      await assets(member, []);
      assert.deepEqual(good(await member.request('/api/sources')), []);
    }
    return 'Two empty workspaces with distinct users named Sales author. The fixture invited a new reader at role reader and skipped the embed seed.';
  });
  await j.step('one-upload-and-colliding-assets', null, async () => {
    const source = good(await author.request('/api/uploads', 'POST', upload()), 201);
    assert.equal(source.rowCount, 3);
    sourceId = source.id;
    // The other tenant only needs a schema. Register a local connector through
    // the product and save real assets against it without loading another file.
    const connector = good(await foreign.request('/api/sources/other-source', 'PUT', registration()), 201);
    // Source creation changes policy revisions. Use fresh built-in auth sessions.
    author = await signIn(stack, owner);
    foreign = await signIn(stack, foreignOwner);
    reader = await signIn(stack, f.reader);
    assert.equal(reader.session.role, 'reader');
    assert.equal(reader.session.tenantId, author.session.tenantId);
    assert.notEqual(reader.session.id, author.session.id);
    await assets(reader, []);
    assert.deepEqual(good(await reader.request('/api/sources')), []);
    await prepare(author, main.datasetId, sourceId);
    await prepare(foreign, other.datasetId, connector.id);
    const saved = await foreign.request(`${api}/analyses`, 'POST', analysis(other));
    assert.deepEqual(good(saved, 201).Errors, []);
    otherDashboard = good(await foreign.request(`${api}/analyses/${other.analysisId}/publish`, 'POST', {}, { 'If-Match': saved.headers.etag }), 201).DashboardId;
    await assets(foreign, [['analyses', other.analysisId, title], ['dashboards', otherDashboard, title], ['datasets', other.datasetId, datasetName]]);
    return { uploadedRows: source.rowCount, datasetName, analysisName: title, otherTenant: 'Registered PostgreSQL schema only, prepared dataset and published analysis via hosted HTTP.' };
  });
  await j.step('agent-saves-analysis', null, async () => {
    const connection = await connectHostedMcp(stack, author.token);
    j.cleanup(connection.stop);
    const call = async (name, args = {}, status = 200) => {
      const result = await connection.client.callTool({ name, arguments: args });
      assert.ok(!result.isError, JSON.stringify(result.structuredContent));
      assert.equal(result._meta?.status, status);
      return result.structuredContent;
    };
    const datasets = await call('list_datasets');
    assert.deepEqual(datasets.items.map(d => [d.id, d.name]), [[main.datasetId, datasetName]]);
    assert.equal(datasets.nextCursor, null);
    draft = await call('create_analysis', { body: analysis(main), idempotencyKey: randomUUID() }, 201);
    assert.equal(draft.AnalysisId, main.analysisId);
    assert.deepEqual(draft.Errors, []);
    assert.deepEqual(await call('describe_analysis', { id: draft.AnalysisId }), draft);
    assert.deepEqual((await call('list_dashboards')).items, []);
    return { tool: 'create_analysis', analysisId: draft.AnalysisId, datasetId: main.datasetId, published: false };
  });

  const browser = await launchBrowser(j);
  async function freshPage(token) {
    const page = await browser.page(stack, token);
    page.setDefaultTimeout(45000);
    return page;
  }
  const editor = await freshPage(author.token);
  const analysisPath = `${api}/analyses/${draft.AnalysisId}`;
  await j.step('author-opens-agent-analysis', editor, async () => {
    await editor.goto(stack.origin);
    await editor.locator('.app-shell').waitFor();
    await navigate(editor, 'analyses');
    const saved = editor.getByRole('region', { name: 'Hosted analyses' }).getByRole('link', { name: title, exact: true });
    const response = await observe(editor, `${analysisPath}/reopen`, () => saved.click());
    assert.equal(response.status(), 200);
    const opened = await response.json();
    assert.equal(opened.id, draft.AnalysisId);
    assert.equal(opened.version, 1);
    assert.deepEqual(opened.datasetBindings, analysis(main).datasetBindings);
    assert.equal(await editor.getByLabel('Analysis title', { exact: true }).inputValue(), title);
    await showTotal(editor, '.author-card', 60);
    return { via: 'My analyses in a new browser context', analysisId: opened.id, revision: opened.version, displayedTotal: 60 };
  });
  let dashboardId, version;
  await j.step('author-publishes', editor, async () => {
    const response = await observe(editor, `${analysisPath}/publish`, () => button(editor, 'PUBLISH').click());
    const published = await response.json();
    assert.equal(response.status(), 201, JSON.stringify(published));
    assert.deepEqual(published.Errors, []);
    dashboardId = published.DashboardId;
    version = published.Version;
    assert.equal(version, 1);
    assert.notEqual(dashboardId, otherDashboard);
    await editor.locator('.toolbar-notice').filter({ hasText: `Published “${title}” · version ${version}` }).waitFor();
    const { items } = good(await author.request(`${api}/dashboards`));
    assert.deepEqual(items.map(d => [d.id, d.sourceAnalysisId]), [[dashboardId, draft.AnalysisId]]);
    return { analysisId: draft.AnalysisId, dashboardId, version };
  });
  const dashboardPath = `${api}/dashboards/${dashboardId}`, versionPath = `${dashboardPath}/versions/${version}`;
  const queryPath = `${versionPath}/visuals/total/query`, grantPath = `${versionPath}/input-grants/user/${reader.session.id}`;
  const open = page => page.getByRole('link', { name: title, exact: true }).click();
  await j.step('owner-dashboard-total', editor, async () => {
    await navigate(editor, 'my-stuff');
    await editor.getByRole('navigation', { name: 'Your collections' }).getByRole('link', { name: 'Dashboards', exact: true }).click();
    const total = await dashboardQuery(editor, queryPath, () => open(editor), {}, [{ value: 60 }]);
    await showTotal(editor, '.dashboard-grid', 60);
    await hidden(reader, dashboardPath);
    return { ...total, beforeShare: 'Reader gets 404 for the published dashboard.' };
  });

  // Only the administrator has the Dashboard access form. The publisher
  // retains the author role throughout and grants the input separately.
  const administrator = await signIn(stack, f);
  const admin = await freshPage(administrator.token);
  await j.step('admin-shares-dashboard', admin, async () => {
    await admin.goto(stack.origin);
    await open(admin);
    await admin.getByText('Dashboard access', { exact: true }).click();
    await admin.getByLabel('Viewer', { exact: true }).selectOption({ label: reader.session.name });
    const shared = await observe(admin, `${dashboardPath}/shares/user/${reader.session.id}`, () => button(admin, 'Grant dashboard access').click());
    assert.equal(shared.status(), 200);
    assert.equal((await shared.json()).Role, 'viewer');
    await admin.getByText('Dashboard viewing access granted. Dataset permissions are unchanged.', { exact: true }).waitFor();
    good(await reader.request(dashboardPath));
    const denied = await reader.request(queryPath, 'POST', {});
    assert.equal(denied.status, 403);
    assert.equal(denied.body.errorCode, 'DASHBOARD_DATASET_ACCESS_DENIED');
    return 'Dashboard access UI granted viewer. The reader can open the definition but the query still returns 403 DASHBOARD_DATASET_ACCESS_DENIED.';
  });
  await j.step('author-grants-east-input', null, async () => {
    await grantEast(author, grantPath, sourceId, ['region', 'amount']);
    return 'The sharing form has no input grant. The author used the hosted v1 input-grants API (#459) for this version, allowing region and amount on east rows only.';
  });

  await j.step('tenant-isolation', null, async () => {
    await assets(author, [['analyses', draft.AnalysisId, title], ['dashboards', dashboardId, title], ['datasets', main.datasetId, datasetName]]);
    await assets(reader, [['dashboards', dashboardId, title]]);
    await hidden(author, `${api}/analyses/${other.analysisId}/reopen`);
    await hidden(author, `${api}/datasets/${other.datasetId}`);
    for (const member of [author, reader]) await hidden(member, `${api}/dashboards/${otherDashboard}`);
    await hidden(foreign, `${analysisPath}/reopen`);
    await hidden(foreign, `${api}/datasets/${main.datasetId}`);
    await hidden(foreign, dashboardPath);
    await hidden(foreign, queryPath, 'POST', {});
    await hidden(foreign, `${dashboardPath}/exports`, 'POST', { format: 'csv' });
    await hidden(reader, `/api/sources/${sourceId}`);
    return 'Catalogs contain only the expected local IDs. Both tenants reject foreign asset IDs with 404, including query and export. The dashboard grant leaves the upload private.';
  });

  const page = await freshPage(reader.token);
  const control = page.locator('.published-dashboard').getByRole('listbox', { name: 'Region', exact: true });
  await j.step('reader-opens-fresh-browser', page, async () => {
    assert.notEqual(page.context(), editor.context());
    assert.notEqual(page.context(), admin.context());
    await page.goto(stack.origin);
    await page.locator('.app-shell').waitFor();
    assert.equal(await page.locator('#product-navigation').getByRole('link', { name: /^(Analyses|Data)$/ }).count(), 0);
    const total = await dashboardQuery(page, queryPath, () => open(page), {}, [{ value: 40 }]);
    await page.getByRole('heading', { name: title, exact: true }).waitFor();
    assert.deepEqual(await control.evaluate(el => Array.from(el.selectedOptions, option => option.value)), ['east', 'west']);
    await showTotal(page, '.dashboard-grid', 40);
    return { dashboardId, version, ...total, detail: 'The grant limits the total before the reader changes either default selection.' };
  });
  await j.step('reader-west-empty', page, async () => {
    const west = await dashboardQuery(page, queryPath, () => control.selectOption('west'), { 'region-control': ['west'] }, []);
    await page.locator('.dashboard-grid').getByText('No results', { exact: true }).waitFor();
    return west;
  });
  let east;
  await j.step('reader-filters-east', page, async () => {
    east = await dashboardQuery(page, queryPath, () => control.selectOption('east'), { 'region-control': ['east'] }, [{ value: 40 }]);
    await showTotal(page, '.dashboard-grid', 40);
    return east;
  });
  await j.step('reader-downloads-csv', page, async () => {
    // PublishedDashboard has no download button. Fetch the product's attachment
    // in this reader context through the same /api bridge as the visual.
    const download = await page.evaluate(async ({ path, body }) => {
      const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: response.status, type: response.headers.get('content-type'), disposition: response.headers.get('content-disposition'),
        csv: await response.text() };
    }, { path: `/api${dashboardPath}/exports`, body: { format: 'csv', version, controlValues: east.controlValues } });
    assert.equal(download.status, 200, download.csv);
    assert.match(download.type, /^text\/csv/);
    assert.equal(download.disposition, `attachment; filename="${dashboardId}-v${version}.csv"`);
    assert.equal(download.csv, `amount\r\n${east.rows[0].value}\r\n`);
    const file = `${j.journey}.csv`;
    await writeFile(resolve(output, file), download.csv);
    return { via: 'Reader browser POST to the dashboard exports API', file, controlValues: east.controlValues, csv: download.csv };
  });

  for (const previous of [editor, admin, page]) await previous.context().close();
  await askOHandoff(j, stack, freshPage, administrator, owner);
});

// The administrator can generate and share a proposal. The original sales
// author stays in the same workspace with no grant to this second dashboard.
async function askOHandoff(j, stack, freshPage, uploader, unsharedMember) {
  const f = stack.fixture, name = 'Orders overview', sheet = 'Sales overview';
  const columns = ['region', 'revenue', 'category', 'order_date'];
  const csv = [columns.join(','), 'east,10,Hardware,2026-01-08', 'west,20,Support,2026-03-04',
    'east,30,Services,2026-02-12', 'east,5,Hardware,2026-02-20'].join('\n') + '\n';
  const source = good(await uploader.request('/api/uploads', 'POST', { ...upload(), base64: Buffer.from(csv).toString('base64') }), 201);
  assert.equal(source.rowCount, 4);
  const publisher = await signIn(stack, f);
  await prepare(publisher, 'orders', source.id, 'Orders');
  const editor = await freshPage(publisher.token);
  await editor.setViewportSize({ width: 1740, height: 1550 });
  const kinds = ['kpi', 'bar', 'line', 'bar'];
  await j.step('ask-o-build-overview', editor, async () => {
    await editor.goto(stack.origin + '/#/data');
    await button(editor, 'Orders').click();
    await button(editor, 'Generate analysis').click();
    await button(editor, 'Assign revenue').waitFor();
    await editor.getByLabel('Analysis title', { exact: true }).fill(name);
    await editor.getByRole('button', { name: /^Ask a question about / }).click();
    const panel = editor.locator('.q-side-panel');
    await panel.getByRole('switch', { name: 'Generative mode' }).check();
    await button(panel, 'Build a dashboard').click();
    await panel.getByLabel('Dashboard prompt').fill('Build a sales overview');
    const plan = await observe(editor, '/api/o/plan', () => button(panel, 'Build dashboard').click());
    assert.equal(plan.status(), 200);
    assert.equal((await plan.json()).delivered, 4);
    await editor.waitForFunction(() => document.querySelectorAll('.o-staging-grid .chart svg').length === 4, undefined, { timeout: 90000 });
    await button(editor, 'Add as new sheet').click();
    await button(editor, 'Close AI Assistant').click();
    await editor.getByRole('tab', { name: sheet, selected: true }).waitFor();
    await editor.waitForFunction(() => document.querySelectorAll('.author-card .chart svg').length === 4, undefined, { timeout: 90000 });
    assert.deepEqual(await editor.locator('.author-card .chart-kind').allTextContents(), kinds);
    assert.match(await editor.locator('.author-card .chart svg').first().textContent(), /65/);
    return { provider: 'test stub', kinds, total: 65 };
  });

  let published, analysisId, bodies;
  await j.step('ask-o-publish-unchanged', editor, async () => {
    const [save, publish] = await Promise.all([
      editor.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`${api}/analyses`)),
      editor.waitForResponse(r => r.url().endsWith('/publish')),
      button(editor, 'PUBLISH').click(),
    ]);
    assert.equal(save.status(), 201);
    const saved = await save.json();
    assert.deepEqual(saved.Errors, []);
    analysisId = saved.AnalysisId;
    const definition = save.request().postDataJSON().definition;
    bodies = definition.sheets.find(s => s.name === sheet).visuals.map(v => Object.values(v)[0]);
    assert.deepEqual(bodies.map(b => b.opensightO.interpretation.suggestedVisualType), kinds);
    assert.ok(bodies.every(b => b.opensightO.question.length > 0));
    assert.ok(publish.url().endsWith(`${api}/analyses/${analysisId}/publish`));
    assert.equal(publish.request().headers()['if-match'], save.headers().etag);
    published = await publish.json();
    assert.equal(publish.status(), 201, JSON.stringify(published));
    assert.equal(published.Version, 1);
    assert.deepEqual(published.Errors, []);
    await editor.locator('.toolbar-notice').filter({ hasText: `Published “${name}” · version 1` }).waitFor();
    return { analysisId, dashboardId: published.DashboardId, version: published.Version, diagnostics: published.Errors };
  });

  const path = `${api}/dashboards/${published.DashboardId}`, version = `${path}/versions/${published.Version}`;
  const queries = bodies.map(b => `${version}/visuals/${b.visualId}/query`);
  const reader = await signIn(stack, f.reader);
  await j.step('ask-o-share-east-only', null, async () => {
    await hidden(reader, path);
    const current = await publisher.request(path);
    good(current);
    const shared = await publisher.request(`${path}/shares/user/${reader.session.id}`, 'PUT', { role: 'viewer' }, { 'If-Match': current.headers.etag });
    assert.equal(good(shared).Role, 'viewer');
    const denied = await reader.request(queries[0], 'POST', {});
    assert.equal(denied.status, 403);
    assert.equal(denied.body.errorCode, 'DASHBOARD_DATASET_ACCESS_DENIED');
    await grantEast(publisher, `${version}/input-grants/user/${reader.session.id}`, source.id, columns);
    const other = await signIn(stack, unsharedMember);
    assert.equal(other.session.tenantId, reader.session.tenantId);
    await hidden(other, path);
    await hidden(other, version);
    for (const query of queries) await hidden(other, query, 'POST', {});
    return 'Viewer needs a separate east-only input grant. An unshared member gets 404 for the dashboard, version and all four queries.';
  });

  const viewer = await freshPage(reader.token);
  await viewer.setViewportSize({ width: 1440, height: 1550 });
  await j.step('ask-o-reader-overview', viewer, async () => {
    await viewer.goto(stack.origin);
    const opened = await observe(viewer, path, () => viewer.getByRole('link', { name, exact: true }).click());
    assert.equal(opened.status(), 200);
    const dashboard = await opened.json();
    assert.equal(dashboard.DashboardId, published.DashboardId);
    assert.equal(dashboard.SourceAnalysisId, analysisId);
    assert.equal(dashboard.Version, published.Version);
    assert.deepEqual(dashboard.Errors, []);
    const visuals = dashboard.Definition.Sheets.find(s => s.Name === sheet).Visuals;
    assert.deepEqual(visuals.map(v => Object.values(v)[0].OpenSightO), bodies.map(b => b.opensightO));
    const [results] = await Promise.all([
      Promise.all(queries.map(query => viewer.waitForResponse(r => r.url().endsWith(query), { timeout: 90000 }))),
      button(viewer, sheet).click(),
    ]);
    const expected = [
      [{ 'O sum revenue': 45 }],
      [{ region: 'east', 'O sum revenue': 45 }],
      [{ month: '2026-01', 'O sum revenue': 10 }, { month: '2026-02', 'O sum revenue': 35 }],
      [{ category: 'Hardware', 'O sum revenue': 15 }, { category: 'Services', 'O sum revenue': 30 }],
    ];
    for (const [i, result] of results.entries()) {
      const body = await result.json();
      assert.equal(result.status(), 200, JSON.stringify(body));
      assert.deepEqual(body.rows, expected[i]);
    }
    const cards = viewer.locator('.dashboard-grid .visual-card');
    await viewer.waitForFunction(() => document.querySelectorAll('.dashboard-grid .chart svg').length === 4);
    assert.deepEqual(await cards.locator('.chart-kind').allTextContents(), kinds);
    assert.match(await cards.first().locator('.chart svg').textContent(), /45/);
    for (const [i, rows] of expected.entries()) {
      const card = cards.nth(i), summary = card.locator('summary').filter({ hasText: 'View data' });
      await summary.click();
      const displayed = await card.locator('tbody tr').evaluateAll(trs => trs.map(row => [...row.cells].map(cell => cell.textContent)));
      assert.deepEqual(displayed, rows.map(row => Object.values(row).map(String)));
      await summary.click();
    }
    return { dashboardId: dashboard.DashboardId, version: dashboard.Version, kinds, rows: expected };
  });
}
