import { queryPrepared } from '@opensight/query-engine/browser';
import type { QueryClient } from './author-query.js';
import type { AuthorDataset } from './authoring.js';
import rows from './tour-orders.generated.json' with { type: 'json' };

const dataset = {
  id: 'opensight:tour-orders', name: 'Orders',
  columns: [
    { name: 'region', type: 'STRING' },
    { name: 'revenue', type: 'INTEGER' },
    { name: 'category', type: 'STRING' },
    { name: 'order_date', type: 'DATETIME' },
  ],
} as const satisfies AuthorDataset;

/** Only the synthetic rows from the tour are addressable by this client. */
export const tourOrders = {
  dataset,
  async queryDataset(id, query, signal) {
    signal?.throwIfAborted();
    if (id !== dataset.id) throw new Error('DATASET_UNAVAILABLE: This sample only includes Orders.');
    return queryPrepared(dataset.columns, rows.length, (r, c) => rows[r]![dataset.columns[c]!.name], query);
  },
} satisfies QueryClient;
