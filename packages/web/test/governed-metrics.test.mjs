import test from 'node:test';
import { buildAuthorVisual } from '../build/test/author-preview.js';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuthorCanvas } from '../build/test/Author.js';
import { dataFields, emptyDraft, authorReducer, serializeVisual, validateDraft } from '../build/test/authoring.js';
import { buildAuthorQuery } from '../build/test/author-query.js';
import { formatMetric, metricFormatting } from '../build/test/governed-metrics.js';
import { compileVisual } from '../build/test/compiler.js';
const metric = { id: 'margin', version: 2, name: 'Margin', expression: 'sum({profit}) / sum({revenue})', defaultAggregation: 'AVG', format: { style: 'percent', decimalPlaces: 1 }, description: '', synonyms: ['profit rate'] };
const dataset = { id: 'prepared', name: 'Sales', columns: [{ name: 'revenue', type: 'DECIMAL' }, { name: 'profit', type: 'DECIMAL' }], metrics: [metric] };
test('author previews pass available metric definitions to grouped KPI compilation (#313)', () => {
  const currentDataset = { ...dataset, columns: [...dataset.columns, { name: 'region', type: 'STRING' }], metrics: [{ ...metric, defaultAggregation: 'SUM', expression: 'sum({revenue})' }] };
  let draft = authorReducer({ ...emptyDraft(), dataset: currentDataset }, { type: 'assign-with-no-selection', field: '__metric_margin', well: 'values' });
  draft = authorReducer(draft, { type: 'kind', kind: 'kpi' });
  const visual = { ...draft.sheets[0].visuals[0], trendField: 'region' };
  const preview = buildAuthorVisual(visual, [], currentDataset);
  preview.rows = [{ region: 'East', __metric_margin: 10 }, { region: 'West', __metric_margin: 30 }];
  assert.deepEqual(compileVisual(preview).option.series[0].data, [10, 30]);
  assert.equal(compileVisual(preview).option.graphic[0].style.text, '4,000.0%');
  const ratio = buildAuthorVisual(visual, [], { ...currentDataset, metrics: [{ ...metric, defaultAggregation: 'SUM' }] });
  assert.throws(() => compileVisual({ ...ratio, rows: preview.rows }), /NONADDITIVE_MEASURE_COMBINATION/);
});
test('metric wells show current names and aggregation while assignments keep stable IDs', () => {
  let draft = authorReducer({ ...emptyDraft(), dataset }, { type: 'assign-with-no-selection', field: '__metric_margin', well: 'values' });
  draft = authorReducer(draft, { type: 'assign', field: 'revenue', well: 'values' });
  const renderWells = () => renderToStaticMarkup(createElement(AuthorCanvas, { draft, dispatch() {} })).match(/<div class="field-wells">([\s\S]*?)<\/fieldset><\/div>/)[1];
  assert.match(renderWells(), /AVG\(Margin\)/);
  assert.match(renderWells(), /aria-label="Remove Margin from Value"/);
  assert.match(renderWells(), /<option value="__metric_margin">Margin<\/option>/);
  assert.match(renderWells(), /aria-label="Move Margin measure earlier"/);
  draft = authorReducer(draft, { type: 'metrics', metrics: [{ ...metric, name: 'Net margin', defaultAggregation: 'MAX', version: 4 }] });
  assert.match(renderWells(), /MAX\(Net margin\)/);
  assert.deepEqual(draft.sheets[0].visuals[0].measures, ['__metric_margin', 'revenue']);
});
test('metric panel fields, assignment, serialization and queries retain stable references and defaults', () => {
  const field = dataFields([], dataset).find(f => f.metric);
  assert.equal(field.label, 'Margin'); assert.equal(field.name, '__metric_margin'); assert.equal(field.group, 'Governed metrics');
  let draft = { ...emptyDraft(), dataset };
  draft = authorReducer(draft, { type: 'assign-with-no-selection', field: field.name, well: 'values' });
  draft = authorReducer(draft, { type: 'kind', kind: 'kpi' });
  validateDraft(draft);
  const visual = draft.sheets[0].visuals[0], query = buildAuthorQuery(visual, [], [], dataset);
  assert.equal(query.measures[0].aggregation, 'AVG'); assert.equal(query.calculatedFields, undefined);
  const definition = serializeVisual(visual, true, [], dataset);
  const compiled = compileVisual({ source: 'bundle', definition, rows: [{ __metric_margin: .1234 }], bindings: {}, path: '$' });
  assert.equal(compiled.option.graphic[0].style.text, '12.3%');
  assert.equal(formatMetric(1.25, { style: 'currency', currency: 'USD', decimalPlaces: 2 }), '$1.25');
  assert.equal(formatMetric(1234, { style: 'number', decimalPlaces: 0 }), '1,234');
});

test('AI Assistant produces a stable metric reference without snapshotting a governed expression', async () => {
  const { oVocabulary, prepareOVisual } = await import('../build/test/o-authoring.js');
  const { interpretQuestion } = await import('@opensight/o-interpreter');
  const interpreted = interpretQuestion('profit rate', oVocabulary([], dataset)).interpretations[0];
  const prepared = prepareOVisual(interpreted, [], dataset);
  assert.equal(prepared.visual.measures[0], '__metric_margin');
  assert.deepEqual(prepared.calculatedFields, []);
  assert.equal(buildAuthorQuery(prepared.visual, [], [], dataset).measures[0].aggregation, 'AVG');
});


test('governed chart defaults format axis, label and tooltip without an explicit visual override', () => {
  const chartDataset = { ...dataset, columns: [...dataset.columns, { name: 'region', type: 'STRING' }] };
  let draft = { ...emptyDraft(), dataset: chartDataset };
  draft = authorReducer(draft, { type: 'assign-with-no-selection', field: '__metric_margin', well: 'values' });
  draft = authorReducer(draft, { type: 'assign', field: 'region', well: 'dimension' });
  const visual = draft.sheets[0].visuals[0];
  const compiled = compileVisual({ source: 'bundle', definition: serializeVisual(visual, true, [], chartDataset), rows: [{ region: 'East', __metric_margin: .1234 }], bindings: {}, path: '$' });
  const series = compiled.option.series[0];
  assert.equal(series.label.formatter({ value: .1234 }), '12.3%');
  assert.equal(series.tooltip.valueFormatter(.1234), '12.3%');
  assert.equal(compiled.option.yAxis.axisLabel.formatter(.1234), '12.3%');
});
test('metric formatting keys each publication under its exact reference (#358)', () => {
  const v1 = { ...metric, version: 1, name: 'Margin v1', format: { style: 'number', decimalPlaces: 2 } };
  const v2 = { ...metric, version: 2 };
  for (const metrics of [[v1, v2], [v2, v1]]) {
    const f = metricFormatting(undefined, metrics);
    assert.deepEqual(f.metricFormats['__metric_margin@v1'], v1.format);
    assert.deepEqual(f.metricFormats['__metric_margin@v2'], v2.format);
    assert.deepEqual(f.metricFormats['__metric_margin'], v2.format);
    assert.equal(f.names['__metric_margin@v1'], 'Margin v1');
    assert.equal(f.names['__metric_margin@v2'], 'Margin');
    assert.equal(f.names['__metric_margin'], 'Margin');
  }
});
