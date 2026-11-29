import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { create } from 'react-test-renderer';
import { rowsToCsv, tableToCsv, tableToSpreadsheetMl, storeVisualTable, storeVisualRows, getVisualTable, getVisualRows, clearVisualRows, exportVisualCsv, exportVisualExcel } from '../build/test/visual-export.js';
import { compileVisual } from '../build/test/compiler.js';
import { authorReducer, emptyDraft, activeSheet, serializeVisual } from '../build/test/authoring.js';
import { AuthorCard } from '../build/test/Author.js';
import { LiveAuthorVisual } from '../build/test/LiveAuthorVisual.js';
import { buildAuthorPreview } from '../build/test/author-preview.js';

test('issue reproduction: formula-prefixed string is text-marked', () => {
  assert.equal(rowsToCsv([{ region: '=1+1', revenue: 100 }]), "region,revenue\r\n'=1+1,100\r\n");
});

test('all OWASP formula prefixes are defused on strings', () => {
  const rows = [{
    a: '=1+1',
    b: '+1+1',
    c: '-1+1',
    d: '@SUM(A1)',
    e: '\tcmd',
    f: '\rcmd',
  }];
  assert.equal(
    rowsToCsv(rows),
    "a,b,c,d,e,f\r\n'=1+1,'+1+1,'-1+1,'@SUM(A1),'\tcmd,\"'\rcmd\"\r\n"
  );
});

test('formula prefix combined with delimiter/quote escaping', () => {
  assert.equal(
    rowsToCsv([{ cell: '=SUM("a",b)' }]),
    "cell\r\n\"'=SUM(\"\"a\"\",b)\"\r\n"
  );
});

test('actual numeric types are preserved, not defused', () => {
  // A real -5 is data, not a formula: numbers pass through verbatim.
  assert.equal(rowsToCsv([{ n: -5, label: 'ok' }]), "n,label\r\n-5,ok\r\n");
  assert.equal(rowsToCsv([{ n: 1e6 }]), "n\r\n1000000\r\n");
  assert.equal(rowsToCsv([{ b: true }]), "b\r\ntrue\r\n");
});

test('a string "-5" is treated as text, not a formula', () => {
  assert.equal(rowsToCsv([{ n: '-5' }]), "n\r\n'-5\r\n");
});

test('formula-prefixed headers are defused', () => {
  assert.equal(rowsToCsv([{ '=h': 1 }]), "'=h\r\n1\r\n");
});

test('ordinary strings pass through unchanged', () => {
  assert.equal(
    rowsToCsv([{ region: 'East', note: 'a,b "c"\nline2' }]),
    "region,note\r\nEast,\"a,b \"\"c\"\"\nline2\"\r\n"
  );
});

test('null, undefined and empty rows', () => {
  assert.equal(rowsToCsv([]), '');
  assert.equal(rowsToCsv([{ a: null, b: undefined }]), "a,b\r\n,\r\n");
});

// Issue #314: author exports emit the compiled data-view table, not raw rows.
const selectedVisual = draft => activeSheet(draft).visuals.find(v => v.id === activeSheet(draft).selectedId);
const chartConfig = definition => Object.values(definition)[0].chartConfiguration;
const authorInput = (kind, rows) => {
  const visual = selectedVisual(authorReducer(authorReducer(emptyDraft(), { type: 'add', kind }), { type: 'assign', field: 'region' }));
  return { source: 'bundle', path: '$.export314', bindings: {}, rows, definition: serializeVisual(visual) };
};

test('issue #314 example: descending measure sort + one-category limit reach the CSV export', () => {
  const input = authorInput('bar', [{ region: 'A', revenue: 10 }, { region: 'B', revenue: 50 }, { region: 'C', revenue: 20 }]);
  const config = chartConfig(input.definition);
  config.sortConfiguration = {
    categorySort: [{ aggregationSort: { fieldId: 'region', direction: 'DESC',
      column: { columnName: 'revenue', dataSetIdentifier: 'sales_data' },
      aggregationFunction: { numericalAggregationFunction: { simpleNumericalAggregation: 'SUM' } } } }],
    categoryItemsLimit: { itemsLimit: 1, otherCategories: 'INCLUDE' },
  };
  const compiled = compileVisual(input);
  storeVisualTable('issue-314-bar', { columns: compiled.table.columns, rows: compiled.table.rows });
  // The display shows B=50 and Other=30; the download must contain exactly that, in that order.
  assert.equal(tableToCsv(getVisualTable('issue-314-bar')), 'region,revenue\r\nB,50\r\nOther,30\r\n');
  clearVisualRows('issue-314-bar');
});

test('issue #314: table visual row ordering reaches the export', () => {
  const input = authorInput('table', [{ region: 'C', revenue: 20 }, { region: 'A', revenue: 10 }, { region: 'B', revenue: 50 }]);
  chartConfig(input.definition).sortConfiguration = {
    rowSort: [{ fieldSort: { fieldId: 'revenue', direction: 'DESC' } }],
  };
  const compiled = compileVisual(input);
  assert.equal(tableToCsv({ columns: compiled.table.columns, rows: compiled.table.rows }), 'region,revenue\r\nB,50\r\nC,20\r\nA,10\r\n');
});

test('issue #314: Excel export carries the transformed table in order with numeric typing', () => {
  const xml = tableToSpreadsheetMl({ columns: ['region', 'revenue'], rows: [['B', 50], ['Other', 30]] }, 'Sales');
  assert.ok(xml.indexOf('>B<') < xml.indexOf('>Other<'));
  assert.ok(xml.includes('<Data ss:Type="Number">50</Data>'));
  assert.ok(xml.includes('<Data ss:Type="Number">30</Data>'));
});

test('issue #314: table CSV keeps the formula-injection guard', () => {
  assert.equal(tableToCsv({ columns: ['note'], rows: [['=1+1']] }), "note\r\n'=1+1\r\n");
});

test('issue #314: registry distinguishes not-loaded, loaded-empty and cleared visuals', () => {
  assert.equal(getVisualTable('never-loaded'), undefined);
  storeVisualTable('loaded-null', null);
  assert.equal(getVisualTable('loaded-null'), null);
  storeVisualRows('raw-adapter', [{ region: 'East', revenue: 5 }]);
  assert.deepEqual(getVisualTable('raw-adapter'), { columns: ['region', 'revenue'], rows: [['East', 5]] });
  assert.deepEqual(getVisualRows('raw-adapter'), [{ region: 'East', revenue: 5 }]);
  clearVisualRows('raw-adapter');
  assert.equal(getVisualTable('raw-adapter'), undefined);
  clearVisualRows('loaded-null');
});

// Issue #363: the menu actions (exportVisualCsv / exportVisualExcel, called by
// AuthorToolbar) must work from the card that displays the visual — the fixture
// preview card registers its compiled table, and a live card whose compilation
// fails clears exportability instead of exporting raw rows.
const stubDownloads = t => {
  const downloads = [];
  const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL, originalDocument = globalThis.document;
  URL.createObjectURL = blob => { downloads.push(blob); return `blob:mock-${downloads.length}`; };
  URL.revokeObjectURL = () => {};
  globalThis.document = {
    createElement: () => ({ href: '', download: '', click() {}, remove() {} }),
    body: { appendChild() {}, append() {} },
  };
  t.after(() => { URL.createObjectURL = originalCreate; URL.revokeObjectURL = originalRevoke; globalThis.document = originalDocument; });
  return downloads;
};
const barVisual = () => selectedVisual(authorReducer(authorReducer(emptyDraft(), { type: 'add', kind: 'bar' }), { type: 'assign', field: 'region' }));

test('issue #363: a rendered fixture-preview card exports its displayed compiled table via both menu actions', async t => {
  const old = globalThis.IS_REACT_ACT_ENVIRONMENT; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const downloads = stubDownloads(t);
  const visual = barVisual();
  let renderer;
  await act(() => { renderer = create(createElement(AuthorCard, { visual, index: 0, count: 1, selected: true, dispatch() {}, calculations: [], parameters: [] })); });
  t.after(async () => { await act(() => renderer.unmount()); globalThis.IS_REACT_ACT_ENVIRONMENT = old; });
  const expected = compileVisual(buildAuthorPreview(visual));
  const expectedTable = { columns: expected.table.columns, rows: expected.table.rows };
  assert.deepEqual(getVisualTable(visual.id), expectedTable);
  assert.equal(exportVisualCsv(visual.id, visual.title), undefined);
  assert.equal(await downloads[0].text(), tableToCsv(expectedTable));
  assert.equal(exportVisualExcel(visual.id, visual.title), undefined);
  assert.equal(await downloads[1].text(), tableToSpreadsheetMl(expectedTable, visual.title || visual.id));
  assert.equal(downloads.length, 2);
});

test('issue #363: a rendered live card exports its compiled table via both menu actions', async t => {
  const old = globalThis.IS_REACT_ACT_ENVIRONMENT; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const downloads = stubDownloads(t);
  const visual = barVisual();
  const client = { queryDataset: async () => ({ rows: [{ region: 'B', revenue: 50 }, { region: 'A', revenue: 10 }] }) };
  let renderer;
  await act(() => { renderer = create(createElement(LiveAuthorVisual, { visual, calculations: [], parameters: [], client })); });
  t.after(async () => { await act(() => renderer.unmount()); globalThis.IS_REACT_ACT_ENVIRONMENT = old; });
  await act(async () => { await new Promise(setImmediate); });
  const table = getVisualTable(visual.id);
  assert.ok(table && table.rows.length, 'the live card registered a compiled table');
  assert.equal(exportVisualCsv(visual.id, visual.title), undefined);
  assert.equal(await downloads[0].text(), tableToCsv(table));
  assert.equal(exportVisualExcel(visual.id, visual.title), undefined);
  assert.equal(downloads.length, 2);
});

test('issue #363: a rendered live card that fails compilation clears exportability instead of exporting raw rows', async t => {
  const old = globalThis.IS_REACT_ACT_ENVIRONMENT; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const downloads = stubDownloads(t);
  const visual = barVisual();
  // 'bad' revenue makes compileVisual throw (see aggregation-sort tests); the
  // card shows the compile error, so neither menu action may export raw rows.
  const client = { queryDataset: async () => ({ rows: [{ region: 'A', revenue: 'bad' }] }) };
  let renderer;
  await act(() => { renderer = create(createElement(LiveAuthorVisual, { visual, calculations: [], parameters: [], client })); });
  t.after(async () => { await act(() => renderer.unmount()); globalThis.IS_REACT_ACT_ENVIRONMENT = old; });
  await act(async () => { await new Promise(setImmediate); });
  assert.equal(getVisualTable(visual.id), null);
  assert.equal(exportVisualCsv(visual.id, visual.title), 'This visual has no rows to export.');
  assert.equal(exportVisualExcel(visual.id, visual.title), 'This visual has no rows to export.');
  assert.equal(downloads.length, 0);
});
