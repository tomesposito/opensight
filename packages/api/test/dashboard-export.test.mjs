import test from 'node:test';
import assert from 'node:assert/strict';
import { rectangularCsv } from '../dist/dashboard-export.js';

const visual = (visualId, columns, rows) => ({ sheetId: 's', visualId, table: { columns, rows } });

test('#540 rectangular CSV keeps each visual\u2019s measures when visuals share a dimension but differ in other columns', () => {
  const csv = rectangularCsv([
    visual('v1', ['region', 'revenue'], [['east', 10], ['west', 20]]),
    visual('v2', ['region', 'profit'], [['east', 4], ['west', 5]]),
  ]);
  assert.equal(csv, 'sheetId,visualId,region,revenue,profit\r\ns,v1,east,10,\r\ns,v1,west,20,\r\ns,v2,east,,4\r\ns,v2,west,,5\r\n');
});

test('#540 rectangular CSV maps values by column name when a visual\u2019s column order differs from the union order', () => {
  const csv = rectangularCsv([
    visual('v1', ['region', 'revenue'], [['east', 10]]),
    visual('v2', ['profit', 'region'], [[4, 'east']]),
  ]);
  assert.equal(csv, 'sheetId,visualId,region,revenue,profit\r\ns,v1,east,10,\r\ns,v2,east,,4\r\n');
});

test('#540 rectangular CSV single visual is exactly its own table', () => {
  assert.equal(rectangularCsv([visual('v1', ['region', 'revenue'], [['east', 10]])]), 'region,revenue\r\neast,10\r\n');
});
