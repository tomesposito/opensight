import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { create } from 'react-test-renderer';
import { orderRows } from '../scripts/marketing-tour/orders.mjs';
import { tourOrders } from '../build/test/tour-orders.js';
import { TourOrdersSample } from '../build/test/TourOrdersSample.js';
import { VisualCard } from '../build/test/VisualCard.js';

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

test('the sample waits for Ask, interprets editable questions and resets the whole answer', async t => {
  const oldAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let renderer;
  t.after(async () => {
    await act(() => renderer.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = oldAct;
  });
  await act(() => { renderer = create(createElement(TourOrdersSample)); });
  const root = renderer.root;
  assert.equal(root.findByProps({ className: 'tour-sample-actions' }).findByType('strong').props.children, 'AI Assistant · Orders tour sample');
  const input = () => root.findByProps({ id: 'o-question' });
  const click = name => act(() => root.findAllByType('button').find(b => b.props.children === name).props.onClick());
  const ready = () => {
    assert.equal(input().props.value, 'revenue by region');
    assert.equal(root.findAllByType(VisualCard).length, 0);
    assert.equal(root.findAllByProps({ role: 'switch' }).length, 0);
  };
  ready();
  await click('Ask');
  const rows = () => root.findByType(VisualCard).props.visual.rows;
  assert.deepEqual(rows(), [
    { region: 'East', 'O sum revenue': 44000 }, { region: 'North', 'O sum revenue': 25580 },
    { region: 'South', 'O sum revenue': 19520 }, { region: 'West', 'O sum revenue': 33670 },
  ]);
  assert.match(root.findByProps({ className: 'o-source' }).props.children, /Local query on synthetic Orders/);
  await act(() => root.findByProps({ 'aria-label': 'Aggregation step' }).props.onChange({ target: { value: 'COUNT' } }));
  assert.deepEqual(rows().map(row => row['O count revenue']), [12, 12, 12, 12]);
  await act(() => input().props.onChange({ target: { value: 'revenue by category' } }));
  assert.equal(root.findAllByType(VisualCard).length, 0);
  await click('Ask');
  assert.deepEqual(rows().map(row => row.category), ['Hardware', 'Services', 'Software', 'Support']);
  await click('Reset sample');
  ready();
});
