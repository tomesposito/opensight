import test from 'node:test';
import assert from 'node:assert/strict';
import { orderRows } from '../scripts/marketing-tour/orders.mjs';
import { tourOrders } from '../build/test/tour-orders.js';

test('the browser queries all four columns of the same 48 orders used for the hosted tour', async () => {
  const { dataset, queryDataset } = tourOrders;
  const { rows } = await queryDataset(dataset.id, {
    dimensions: ['region', 'category', 'order_date'].map(name => ({
      fieldId: name, columnName: name, ...(name === 'order_date' ? { granularity: 'DAY' } : {}),
    })),
    measures: [{ fieldId: 'revenue', columnName: 'revenue', aggregation: 'SUM' }],
    filters: [],
  });
  assert.equal(rows.length, 48);
  const byRegionAndDate = (a, b) => a.region.localeCompare(b.region) || a.order_date.localeCompare(b.order_date);
  // The planner names a DAY-grained date column "day".
  const actual = rows.map(({ day, ...rest }) => ({ ...rest, order_date: day }));
  assert.deepEqual(actual.toSorted(byRegionAndDate), orderRows.toSorted(byRegionAndDate));
});

test('the tour client rejects other dataset IDs and cancelled queries', async () => {
  const query = { dimensions: [], measures: [{ fieldId: 'revenue', columnName: 'revenue', aggregation: 'SUM' }], filters: [] };
  await assert.rejects(tourOrders.queryDataset('sales', query), /DATASET_UNAVAILABLE/);
  await assert.rejects(tourOrders.queryDataset(tourOrders.dataset.id, query, AbortSignal.abort()), { name: 'AbortError' });
});
