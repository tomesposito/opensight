import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement as h } from 'react';
import { create } from 'react-test-renderer';
import { interpretQuestion } from '@opensight/o-interpreter';
import { AccessProvider } from '../build/test/access.js';
import { Analyses, HostedAnalyses } from '../build/test/Analyses.js';
import { EmbeddedAnalysis, embeddedAnalysisDraft } from '../build/test/EmbeddedAnalysis.js';
import { createApiClient, ApiError } from '../build/test/api-client.js';
import { parseRoute, routeHash } from '../build/test/app-navigation.js';
import { createDraftStore, draftStorageKey } from '../build/test/local-drafts.js';
import { activeSheet, authorReducer, dataFields, emptyDraft, unresolvedFieldDiagnostics } from '../build/test/authoring.js';
import { importBundle, importedFilterProblem, upgradeLegacyReport, withInheritedParameterFilters } from '../build/test/bundle-authoring.js';
import { hostedAnalysisInput } from '../build/test/hosted-publish.js';
import { validateAnalysisDefinition } from '../build/test/analysis-validation.js';
import { editOInterpretation, oPlanItems, prepareOPlan } from '../build/test/o-dashboard.js';
import { revisionSeedProblem } from '../build/test/ORevision.js';

const access = { mode: 'hosted', session: { id: 'u1', namespaceId: 'n1', name: 'User', role: 'author' } };

async function mount(t, content) {
  const before = globalThis.IS_REACT_ACT_ENVIRONMENT; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let ui; await act(() => { ui = create(h(AccessProvider, { access }, content)); });
  t.after(async () => { await act(() => ui.unmount()); globalThis.IS_REACT_ACT_ENVIRONMENT = before; });
  return ui;
}

test('hosted analyses list (#471): items render as editor routes, failure is not an empty state', async t => {
  const ui = await mount(t, h(HostedAnalyses, { navigate() {}, client: { async listHostedAnalyses() { return [{ kind: 'analysis', id: 'saved-1', name: 'Saved One' }]; } } }));
  const link = ui.root.findAllByType('a').find(n => n.props.children === 'Saved One');
  assert.ok(link, JSON.stringify(ui.toJSON()));
  assert.equal(link.props.href, '#/analyses/author/saved-1');
  assert.deepEqual(parseRoute(link.props.href), { page: 'author', analysisId: 'saved-1' });
  assert.equal(routeHash(parseRoute(link.props.href)), link.props.href);
  const failed = await mount(t, h(HostedAnalyses, { navigate() {}, client: { async listHostedAnalyses() { throw new Error('AUTH_EXPIRED'); } } }));
  assert.match(JSON.stringify(failed.toJSON()), /AUTH_EXPIRED/);
  assert.doesNotMatch(JSON.stringify(failed.toJSON()), /No hosted analyses/);
});

test('hosted analyses client (#471): paged list and validated reopen record', async () => {
  const calls = [];
  const record = { id: 'saved-1', name: 'Saved One', version: 4, definition: { dataSetIdentifierDeclarations: [], sheets: [] }, datasetBindings: {}, schemas: {} };
  const api = createApiClient('/', async (url, options) => {
    calls.push({ url, headers: options.headers });
    if (url.endsWith('/reopen')) return Response.json(record);
    return Response.json({ items: [{ kind: 'analysis', id: calls.length === 1 ? 'one' : 'two', name: 'A' }], nextCursor: calls.length === 1 ? 'next' : null });
  });
  const items = await api.listHostedAnalyses();
  assert.deepEqual(items.map(i => i.id), ['one', 'two']); assert.equal(calls[1].headers.Cursor, 'next');
  assert.deepEqual(await api.getHostedAnalysis('saved-1'), record);
  assert.equal(calls.at(-1).url, '/api/v1/analyses/saved-1/reopen');
  const bad = createApiClient('/', async () => Response.json({ ...record, version: 0 }));
  await assert.rejects(bad.getHostedAnalysis('saved-1'), error => error instanceof ApiError && /ANALYSIS_RESPONSE_INVALID/.test(error.message));
  const forged = createApiClient('/', async () => Response.json({ ...record, datasetBindings: { sales: { kind: 'prepared-dataset', id: 'x', ownerId: 'someone-else' } } }));
  await assert.rejects(forged.getHostedAnalysis('saved-1'), /ANALYSIS_RESPONSE_INVALID/);
});

test('non-embed reopen (#471): the saved revision opens as a draft linked for the next hosted save', async t => {
  const values = new Map();
  const oldWindow = globalThis.window;
  globalThis.window = { localStorage: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) } };
  t.after(() => { globalThis.window = oldWindow; });
  const draft = { ...emptyDraft(), title: 'Existing', dataset: { id: 'prepared', name: 'Prepared', columns: [{ name: 'amount', type: 'INTEGER' }] } };
  const input = hostedAnalysisInput(draft);
  const record = { id: 'saved-1', name: 'Existing', version: 4, ...input, schemas: { sales_data: { columns: draft.dataset.columns } } };
  let route;
  const client = { async getHostedAnalysis(id) { assert.equal(id, 'saved-1'); return record; } };
  const ui = await mount(t, h(EmbeddedAnalysis, { id: 'saved-1', navigate: r => { route = r; }, client }));
  assert.equal(route.page, 'author'); assert.ok(route.draftId, JSON.stringify(ui.toJSON()));
  // The draft the editor will open carries the record, and the hosted link
  // pins the exact revision that was saved, so the next save is an update
  // at revision 4, not a new analysis.
  const store = createDraftStore(() => window.localStorage, access);
  const opened = store.peek(route.draftId);
  assert.equal(opened.title, 'Existing'); assert.equal(opened.dataset.id, 'prepared');
  assert.deepEqual(JSON.parse(values.get(`${draftStorageKey(access)}:hosted:${route.draftId}`)), { analysisId: 'saved-1', revision: 4 });
  assert.deepEqual(embeddedAnalysisDraft(record).title, 'Existing');
});

function savedOverview(editCategory = false) {
  const dataset = { id: 'orders', name: 'Orders', columns: [
    { name: 'region', type: 'STRING' }, { name: 'category', type: 'STRING' },
    { name: 'order_date', type: 'DATETIME' }, { name: 'revenue', type: 'DECIMAL' },
  ] };
  const draft = { ...emptyDraft(), dataset };
  const questions = ['sum revenue', 'sum revenue by region', 'sum revenue by order_date per month', 'sum revenue by category'];
  const tiles = questions.map(question => ({ question, status: 'ok', result: interpretQuestion(question, dataFields([], dataset)) }));
  const plan = prepareOPlan({ sheetTitle: 'Sales overview', delivered: tiles.length, tiles }, draft);
  if (editCategory) plan.tiles[3].interpretation = editOInterpretation(plan.tiles[3].interpretation, { suggestedVisualType: 'pie' });
  const added = authorReducer(draft, { type: 'o-add-many', target: { kind: 'new-sheet', name: plan.sheetTitle }, items: oPlanItems(plan, draft) });
  assert.equal(activeSheet(added).visuals.length, 4);
  assert.deepEqual(unresolvedFieldDiagnostics(added), []);
  const record = { id: 'saved', version: 1, ...hostedAnalysisInput(added), schemas: { sales_data: { columns: dataset.columns } } };
  assert.deepEqual(record.definition.dataSetIdentifierDeclarations, [{ identifier: 'sales_data', dataSetArn: 'opensight:dataset:orders' }]);
  assert.deepEqual(record.definition.calculatedFields, [{ dataSetIdentifier: 'sales_data', name: 'O sum revenue', expression: 'sum({revenue})' }]);
  return { added, record };
}

test('hosted publish (#483): the unchanged AI Assistant overview is executable and retains every revision seed', () => {
  const { added, record } = savedOverview();
  const checked = validateAnalysisDefinition(record.definition, new Map(Object.entries(record.schemas)));
  assert.deepEqual(checked.Errors, []);
  const visuals = checked.definition.sheets[1].visuals;
  assert.deepEqual(visuals.map(v => Object.keys(v)[0]), ['kpiVisual', 'barChartVisual', 'lineChartVisual', 'barChartVisual']);
  assert.deepEqual(visuals.map(v => Object.values(v)[0].opensightO), activeSheet(added).visuals.map(v => v.o));
  const reopened = embeddedAnalysisDraft({ ...record, definition: checked.definition });
  for (const visual of reopened.sheets[1].visuals) assert.equal(revisionSeedProblem(visual, reopened), undefined);
});

test('hosted publish (#483): invalid provenance and unknown execution properties still block the affected visual', () => {
  const { record } = savedOverview();
  const visuals = record.definition.sheets[1].visuals;
  visuals[0].kpiVisual.opensightO.interpretation.confidence = 'high';
  visuals[1].barChartVisual.futureQuery = {};
  const { Errors } = validateAnalysisDefinition(record.definition, new Map(Object.entries(record.schemas)));
  assert.deepEqual(Errors.map(e => e.errorCode), ['ANALYSIS_VISUAL_NOT_EXECUTABLE', 'ANALYSIS_VISUAL_NOT_EXECUTABLE']);
  assert.match(Errors[0].message, /invalid AI Assistant provenance/);
  assert.match(Errors[1].message, /futureQuery: unsupported property/);
});

test('hosted publish (#483): AI Assistant revision filters are metadata, independent of execution filters', () => {
  const { record } = savedOverview();
  const visual = record.definition.sheets[1].visuals[0].kpiVisual;
  visual.opensightO.interpretation.filters = [{ field: 'region', operator: 'equals', value: 'East' }];
  assert.deepEqual(validateAnalysisDefinition(record.definition, new Map(Object.entries(record.schemas))).Errors, []);
});

for (const category of ['pie', 'bar']) {
  test(`hosted reopen (#482): AI Assistant keeps the shared calculation and revision steps with a ${category} category chart`, () => {
    const { added, record } = savedOverview(category === 'pie');
    const reopened = embeddedAnalysisDraft(record);
    const visuals = reopened.sheets.find(s => s.name === 'Sales overview').visuals;
    assert.deepEqual(visuals.map(v => v.kind), ['kpi', 'bar', 'line', category]);
    assert.equal(visuals[3].o.interpretation.suggestedVisualType, category);
    assert.deepEqual(visuals.map(v => v.o), activeSheet(added).visuals.map(v => v.o));
    assert.deepEqual(unresolvedFieldDiagnostics(reopened), []);
    assert.deepEqual(reopened.calculatedFields, [{ name: 'O sum revenue', expression: 'sum({revenue})', role: 'measure' }]);
    for (const visual of visuals) assert.equal(revisionSeedProblem(visual, reopened), undefined, visual.title);
    const savedAgain = hostedAnalysisInput(reopened);
    assert.deepEqual(savedAgain.definition.calculatedFields, record.definition.calculatedFields);
    assert.deepEqual(savedAgain.definition.sheets[1].visuals, record.definition.sheets[1].visuals);
  });
}

test('hosted reopen (#482): a removed calculation stays missing even with a revenue column', () => {
  const { record } = savedOverview();
  record.definition.calculatedFields = [];
  const reopened = embeddedAnalysisDraft(record);
  const sheet = reopened.sheets[1];
  assert.deepEqual(unresolvedFieldDiagnostics(reopened), sheet.visuals.map(v => ({
    sheetId: sheet.id, visualId: v.id, location: 'measures', fieldName: 'O sum revenue', reason: 'missing from dataset',
  })));
});

test('bundle upload (#482): a native ARN alone cannot bind visuals or calculations', () => {
  const { record } = savedOverview();
  const resource = { resourceType: 'analysis', analysisId: record.id, name: record.name, definition: record.definition };
  const uploaded = importBundle({ members: [{ path: 'analysis/saved.json', resource }] });
  assert.deepEqual(uploaded.calculatedFields, []);
  assert.deepEqual(uploaded.sheets[1].visuals.map(v => v.imported.local), [false, false, false, false]);
});

test('hosted reopen (#482): import and legacy report rebuild use the prepared schema, even for sample column names', () => {
  const { record } = savedOverview();
  const field = { name: 'profit', expression: 'sum({revenue}) * 0.1' };
  record.definition.calculatedFields.push({ dataSetIdentifier: 'sales_data', ...field });
  const reopened = embeddedAnalysisDraft(record);
  assert.deepEqual(reopened.calculatedFields[1], { ...field, role: 'measure' });
  const legacy = structuredClone(reopened);
  legacy.bundle.report = legacy.bundle.report.map(({ path, name, messages }) => ({ path, name, messages }));
  assert.deepEqual(upgradeLegacyReport(legacy).bundle.report, reopened.bundle.report);
});

test('hosted reopen (#482): the verified declaration binds controls and all-sheet parameter filters', () => {
  const { record } = savedOverview();
  const column = { dataSetIdentifier: 'sales_data', columnName: 'region' };
  record.definition.parameterDeclarations = [{ stringParameterDeclaration: {
    name: 'Region', parameterValueType: 'SINGLE_VALUED', defaultValues: { staticValues: ['East'] },
  } }];
  record.definition.sheets[0].parameterControls = [{ dropdown: {
    parameterControlId: 'regions', sourceParameterName: 'Region', selectableValues: { linkToDataSetColumn: column },
  } }];
  record.definition.filterGroups = [{ filterGroupId: 'regions', status: 'ENABLED', crossDataset: 'SINGLE_DATASET', scopeConfiguration: { allSheets: {} },
    filters: [{ categoryFilter: { filterId: 'region', column, configuration: {
      customFilterConfiguration: { parameterName: 'Region', matchOperator: 'EQUALS', nullOption: 'NON_NULLS_ONLY' },
    } } }],
  }];
  const reopened = embeddedAnalysisDraft(record);
  assert.equal(reopened.sheets[0].controls[0].source.local, true);
  const updated = authorReducer(reopened, { type: 'add', kind: 'kpi' });
  const sheet = activeSheet(updated), visual = sheet.visuals[0];
  assert.equal(importedFilterProblem(updated, sheet, visual), undefined);
  assert.equal(withInheritedParameterFilters(updated, sheet, visual).filters[0].parameterName, 'Region');
});

test('hosted My analyses (#471): New analysis action survives an empty local draft store', async t => {
  const values = new Map();
  const oldWindow = globalThis.window;
  globalThis.window = { localStorage: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) } };
  t.after(() => { globalThis.window = oldWindow; });
  const ui = await mount(t, h(Analyses, { navigate() {}, client: { async listHostedAnalyses() { return []; } } }));
  const rendered = JSON.stringify(ui.toJSON());
  assert.match(rendered, /No hosted analyses are saved/);
  assert.ok(ui.root.findAllByType('a').some(n => n.props.children === 'New analysis'), rendered);
});

test('non-embed reopen (#471): without a hosted session client the opener still fails closed', async t => {
  let route;
  const ui = await mount(t, h(EmbeddedAnalysis, { id: 'saved-1', navigate: r => { route = r; } }));
  assert.equal(route, undefined);
  assert.match(JSON.stringify(ui.toJSON()), /HOSTED_API_REQUIRED/);
});
