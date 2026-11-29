import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

const exactCell = '😀'.repeat(4096);
export const expectedCellRows = [
  { region: null, revenue: 1 }, { region: 'East', revenue: 2 },
  { region: '[cell too large]', revenue: 9 }, { region: exactCell, revenue: 3 },
];

/** Execute the grouped SQL and measure the actual text payloads before the wire harness encodes them. */
export function cellPayloadFixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec("ATTACH DATABASE ':memory:' AS public");
  db.exec('CREATE TABLE public.sales (region TEXT, revenue INTEGER)');
  const insert = db.prepare('INSERT INTO public.sales VALUES (?, ?)');
  const oversized = exactCell + 'x';
  for (const row of [[oversized, 4], [null, 1], ['East', 2], [exactCell, 3], [oversized, 5]]) insert.run(...row);
  return sql => {
    // SQLite stores this fixture in UTF-8. Adapt only MySQL's encoding and collation syntax.
    const statement = db.prepare(sql.replace('CONVERT(`region` USING utf8mb4)', '`region`')
      .replace(/COLLATE utf8mb4_(?:0900_)?bin/g, 'COLLATE BINARY'));
    statement.setReturnArrays(true);
    const rows = statement.all();
    assert.deepEqual(rows.map(([region]) => Buffer.byteLength(region ?? '')), [0, 4, 16, 16384]);
    return rows;
  };
}
