import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planVisual } from '@opensight/query-engine/browser';
import { normalizeInsight, insightWells, topBottomMoversTimeColumn, InsightError } from '../build/test/insight-configuration.js';
import { compileVisual } from '../build/test/compiler.js';
import { activeSheet, authorReducer, emptyDraft, serializeVisual } from '../build/test/authoring.js';
import { buildAuthorVisual } from '../build/test/author-preview.js';

// Issue #367: the native planner emits movers dimensions in role order
// (category, then time) and rejects field IDs that differ only by case
// (its `unique` helper folds to lower case). The web projection must agree:
// insightWells projects movers dimensions in role order regardless of which
// computation supplies which field first, and case-only field-ID
// distinctions fail closed on the web path too, while original identifiers
// are preserved unchanged for export.

const fixtureRoot = fileURLToPath(new URL('../../../fixtures/renderable-sales/', import.meta.url));
const json = (name) => JSON.parse(readFileSync(join(fixtureRoot, name), 'utf8'));

function nativeRequest(computations) {
  const analysis = json('analysis.json');
  analysis.Definition.FilterGroups = [];
  analysis.Definition.Sheets[0].Visuals = [{ InsightVisual: { VisualId: 'insight-1', InsightConfiguration: { Computations: computations } } }];
  return { analysis, dataSet: json('describe-data-set.response.json'),
    dataSource: json('describe-data-source.response.json'), localData: json('local-data.json'), visualId: 'insight-1' };
}

// Native (API) field shapes, as the planner consumes them.
const nativeCat = (fieldId = 'region', columnName = 'region') => ({ CategoricalDimensionField: { FieldId: fieldId, Column: { DataSetIdentifier: 'sales_data', ColumnName: columnName } } });
const nativeDate = (fieldId = 'order_date', columnName = 'order_date') => ({ DateDimensionField: { FieldId: fieldId, Column: { DataSetIdentifier: 'sales_data', ColumnName: columnName }, DateGranularity: 'MONTH' } });
const nativeValue = (fieldId = 'revenue', columnName = 'revenue') => ({ NumericalMeasureField: { FieldId: fieldId, Column: { DataSetIdentifier: 'sales_data', ColumnName: columnName }, AggregationFunction: { SimpleNumericalAggregation: 'SUM' } } });
const nativeMovers = (id, body) => ({ TopBottomMovers: { ComputationId: id, Type: 'TOP', ...body } });

// Web field shapes, as the renderer consumes them.
const webCat = (fieldId = 'region', columnName = 'region') => ({ categoricalDimensionField: { fieldId, column: { columnName, dataSetIdentifier: 'sales_data' } } });
const webDate = (fieldId = 'order_date', columnName = 'order_date') => ({ dateDimensionField: { fieldId, column: { columnName, dataSetIdentifier: 'sales_data' }, dateGranularity: 'MONTH' } });
const webValue = (fieldId = 'revenue', columnName = 'revenue') => ({ numericalMeasureField: { fieldId, column: { columnName, dataSetIdentifier: 'sales_data' }, aggregationFunction: { simpleNumericalAggregation: 'SUM' } } });
const webMovers = (id, body) => ({ topBottomMovers: { computationId: id, type: 'TOP', ...body } });

// The Field list normalizeInsight consumes, derived from a projected well.
const fieldFromWell = (well) => {
  const [variant, f] = Object.entries(well)[0];
  return { id: f.fieldId, column: f.column.columnName, dataSet: f.column.dataSetIdentifier,
    ...(variant === 'dateDimensionField' ? { dateGranularity: f.dateGranularity } : {}) };
};
const measureFromWell = (well) => { const f = Object.values(well)[0]; return { id: f.fieldId, column: f.column.columnName, dataSet: f.column.dataSetIdentifier }; };

const splitOrders = [
  ['time supplied by the first computation, category by the second', {
    native: [nativeMovers('a', { Time: nativeDate(), Value: nativeValue() }), nativeMovers('b', { Category: nativeCat(), Value: nativeValue() })],
    web: [webMovers('a', { time: webDate(), value: webValue() }), webMovers('b', { category: webCat(), value: webValue() })],
  }],
  ['category supplied by the first computation, time by the second', {
    native: [nativeMovers('a', { Category: nativeCat(), Value: nativeValue() }), nativeMovers('b', { Time: nativeDate(), Value: nativeValue() })],
    web: [webMovers('a', { category: webCat(), value: webValue() }), webMovers('b', { time: webDate(), value: webValue() })],
  }],
];

for (const [label, { native, web }] of splitOrders) {
  test(`movers dimensions agree in role order when ${label} (issue #367)`, () => {
    const plan = planVisual(nativeRequest(native));
    assert.deepEqual(plan.dimensions.map(d => d.fieldId), ['region', 'order_date']);
    const wells = insightWells({ computations: web });
    // Role order, not first-appearance order — and the original field
    // definitions are preserved unchanged for export.
    assert.deepEqual(wells.category, [webCat(), webDate()]);
    assert.deepEqual(wells.values, [webValue()]);
    // The projection's own wells pass normalizeInsight's movers role check.
    const requests = normalizeInsight({ computations: web }, wells.category.map(fieldFromWell), wells.values.map(measureFromWell));
    assert.deepEqual(requests.map(r => r.kind), ['topBottomMovers', 'topBottomMovers']);
  });
}

test('case-only field-ID distinctions fail in both the planner and the web projection (issue #367)', () => {
  const cases = [
    // The same date field bound under two IDs differing only by case.
    {
      native: [
        { Forecast: { ComputationId: 'fc', Time: nativeDate(), Value: nativeValue() } },
        { PeriodOverPeriod: { ComputationId: 'pop', Time: nativeDate('ORDER_DATE'), Value: nativeValue() } },
      ],
      web: [
        { forecast: { computationId: 'fc', time: webDate(), value: webValue() } },
        { periodOverPeriod: { computationId: 'pop', time: webDate('ORDER_DATE'), value: webValue() } },
      ],
    },
    // A dimension ID and a measure ID differing only by case: the planner's
    // field-ID registry is shared across roles, and so is the projection's.
    {
      native: [
        { UniqueValues: { ComputationId: 'uv', Category: nativeCat('Revenue', 'region') } },
        { MaximumMinimum: { ComputationId: 'mm', Type: 'MAXIMUM', Time: nativeCat(), Value: nativeValue('REVENUE', 'revenue') } },
      ],
      web: [
        { uniqueValues: { computationId: 'uv', category: webCat('Revenue', 'region') } },
        { maximumMinimum: { computationId: 'mm', type: 'MAXIMUM', time: webCat(), value: webValue('REVENUE', 'revenue') } },
      ],
    },
  ];
  for (const { native, web } of cases) {
    assert.throws(() => planVisual(nativeRequest(native)), { code: 'INVALID_INPUT' });
    assert.throws(() => insightWells({ computations: web }),
      (e) => e instanceof InsightError && e.code === 'INSIGHT_FIELD_UNBOUND');
  }
  // Exact-case repeated bindings still deduplicate, preserving the first
  // original definition — the fold decides collisions, never renames.
  const wells = insightWells({ computations: [
    { forecast: { computationId: 'fc', time: webDate(), value: webValue() } },
    { periodOverPeriod: { computationId: 'pop', time: webDate(), value: webValue() } },
  ] });
  assert.deepEqual(wells.category, [webDate()]);
  assert.deepEqual(wells.values, [webValue()]);
});

test('movers time column is found on whichever computation supplies it (issue #367)', () => {
  const split = { computations: [
    webMovers('a', { value: webValue() }),
    webMovers('b', { time: webDate(), value: webValue() }),
    webMovers('c', { category: webCat(), value: webValue() }),
  ] };
  assert.equal(topBottomMoversTimeColumn(split), 'order_date');
  assert.equal(topBottomMoversTimeColumn({ computations: [webMovers('a', { category: webCat(), value: webValue() })] }), undefined);
});

test('uniqueValues category colliding with the planner carrier ID fails on both paths (issue #367)', () => {
  assert.throws(() => planVisual(nativeRequest([{ UniqueValues: { ComputationId: 'uv', Category: nativeCat('__UNIQUE_COUNT', 'region') } }])),
    { code: 'INVALID_INPUT' });
  assert.throws(() => insightWells({ computations: [{ uniqueValues: { computationId: 'uv', category: webCat('__UNIQUE_COUNT', 'region') } }] }),
    (e) => e instanceof InsightError && e.code === 'INSIGHT_FIELD_UNBOUND');
  // A non-carrier category ID is unaffected.
  assert.deepEqual(insightWells({ computations: [{ uniqueValues: { computationId: 'uv', category: webCat() } }] }).category, [webCat()]);
});

test('compiler rejects field IDs that differ only by case (issue #367)', () => {
  const v = { ...activeSheet(authorReducer(emptyDraft(), { type: 'add', kind: 'pivot' })).visuals[0], columns: ['category'] };
  const definition = serializeVisual(v);
  // The row dimension binds fieldId 'region'; a column well whose fieldId
  // is the same name in a different case is a duplicate under the folded
  // rule even though its column differs.
  definition.pivotTableVisual.chartConfiguration.fieldWells.pivotTableAggregatedFieldWells.columns =
    [{ categoricalDimensionField: { fieldId: 'REGION', column: { dataSetIdentifier: 'sales_data', columnName: 'category' } } }];
  assert.throws(() => compileVisual({ ...buildAuthorVisual(v), rows: [], definition }), /duplicate field IDs/);
});
