export const ORDER_SALES = { // Fictional orders in USD, one per region per month.
  East:  [1680,2420,2100,2940,3020,3760,3450,4100,4720,5120,4800,5890],
  North: [1900,1100,2600,1450,2030,1510,2790,1780,2200,2760,2520,2940],
  South: [920,1220,1890,720,1570,1930,1120,2030,2290,1760,1820,2250],
  West:  [1240,2230,2820,2610,2410,2790,3260,2700,3180,3380,3900,3150],
};

// The demo consumes the prepared rows. The hosted capture uploads the same
// values under the original "amount" heading to exercise the prep rename.
export const orderRows = Object.entries(ORDER_SALES).flatMap(([region, amounts]) =>
  amounts.map((revenue, i) => ({
    region, revenue,
    category: ['Software', 'Services', 'Hardware', 'Support', 'Software'][i % 5],
    order_date: '2026-' + String(i + 1).padStart(2, '0') + '-01',
  })));

export async function seedOrders(fixture) {
  // Reading the synthetic values in web tests doesn't require a built API.
  const { HostedData } = await import('../../../api/dist/hosted-data.js');
  const { HostedPrep } = await import('../../../api/dist/hosted-prep.js');
  const rows = ['region,amount,category,order_date'];
  for (const { region, revenue, category, order_date } of orderRows) {
    rows.push([region, revenue, category, order_date].join(','));
  }
  const source = await fixture.sources.upload(await fixture.context(), {
    config: { format: 'csv' }, base64: Buffer.from(rows.join('\n') + '\n').toString('base64'),
    policy: { rowLevel: false, rowRules: [] }, expiresAt: '2099-01-01T00:00:00.000Z',
  });
  const prep = new HostedPrep(new HostedData(fixture.sources, undefined, fixture.budgets));
  await prep.save(await fixture.context(), 'orders', {
    name: 'Orders', expectedVersion: 0,
    pipeline: { version: 1, input: source.id, steps: [{ id: 'rename', kind: 'rename', config: { column: 'amount', name: 'revenue' } }] },
  });
}
