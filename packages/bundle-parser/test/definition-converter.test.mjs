import test from 'node:test';
import assert from 'node:assert/strict';
import { convertDefinition, projectDefinition } from '../dist/definition-converter.js';

test('#483 AI Assistant provenance changes only its visual member name in either direction', () => {
  const provenance = {
    question: 'Sum revenue by region',
    interpretation: {
      measure: 'revenue', aggregation: 'SUM', dimensions: ['region'], filters: [], granularity: null,
      topN: null, suggestedVisualType: 'bar', confidence: 1, explanation: 'Showing revenue by region.',
      grounding: { fieldsUsed: ['revenue', 'region'], synonymsMatched: [{ term: 'Sales', field: 'revenue' }], unmatchedTerms: [] },
    },
  };
  const bytes = JSON.stringify(provenance);
  const bundle = { dataSetIdentifierDeclarations: [], sheets: [{ sheetId: 's', visuals: [
    { barChartVisual: { visualId: 'regions', opensightO: provenance } },
  ] }] };
  const api = { DataSetIdentifierDeclarations: [], Sheets: [{ SheetId: 's', Visuals: [
    { BarChartVisual: { VisualId: 'regions', OpenSightO: JSON.parse(bytes) } },
  ] }] };
  const projected = projectDefinition(bundle);
  assert.deepEqual(projected, api);
  assert.equal(JSON.stringify(projected.Sheets[0].Visuals[0].BarChartVisual.OpenSightO), bytes);
  const converted = convertDefinition(api);
  assert.deepEqual(converted, bundle);
  assert.equal(JSON.stringify(converted.sheets[0].visuals[0].barChartVisual.opensightO), bytes);
});
