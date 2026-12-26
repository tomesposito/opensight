import test from 'node:test';
import assert from 'node:assert/strict';
import { matchVerifiedAnswer } from '../dist/verified-answer-match.js';
import { injectedQuestion, sales, unsafeQueries } from './verified-answer-cases.mjs';

const match = (questionPattern, question, vettedQuery = 'sum amount') => matchVerifiedAnswer({ questionPattern, vettedQuery }, question);
test('#521 exact patterns require the whole normalized question, including punctuation', () => {
  assert.equal(match(' What   SOLD? ', '\twhat\nsold? '), 'sum amount');
  for (const text of ['sold?', 'what sold', 'what sold? now', 'show what sold?', 'what sells?']) {
    assert.equal(match('What sold?', text), undefined);
  }
});
test('#521 template captures preserve case, are nonempty and substitute once by name in query order', () => {
  const pattern = '  [Revenue]+ in {place} for\t{year}? ';
  const query = 'sum revenue where year is "{year}" where region is "{place}"';
  assert.equal(match(pattern, ' [REVENUE]+  in North   West FOR 2024? ', query), 'sum revenue where year is "2024" where region is "North West"');
  assert.equal(match(pattern, '[Revenue]+ in $& {year} for 2024?', query), 'sum revenue where year is "2024" where region is "$& {year}"');
  for (const text of ['[Revenue]+ in   for 2024?', '[Revenue]+ in East for ?', '[Revenue]+ in East for 2024',
    '[Revenue]+ for 2024 in East?', 'more [Revenue]+ in East for 2024?', '[Revenue]+ in East for 2024? extra']) {
    assert.equal(match(pattern, text, query), undefined);
  }
  assert.equal(match('{x} to {y}', 'West to East', '"{y}" "{x}" "{x}"'), '"East" "West" "West"');
  assert.equal(match('{x} to {x}', 'East to WEST', '"{x}"'), undefined);
  assert.equal(match('{x} to {x}', 'East to EAST', '"{x}"'), '"East"');
  assert.equal(match('{a}{b}', '😄ok', '"{b}" "{a}"'), '"ok" "😄"');
  assert.equal(match('{x}.', 'a.b.', '"{x}"'), '"a.b"');
  assert.equal(match('{x}', '  ', '"{x}"'), undefined);
});
test('#521 repeated separators and a missing suffix fail without combinatorial wildcard backtracking', () => {
  assert.equal(match('{x}a'.repeat(20) + '!', 'a'.repeat(2000), '"{x}"'), undefined);
});

test('#564 double quotes in a captured value cannot add filters or end the quoted value', () => {
  assert.equal(matchVerifiedAnswer(sales, injectedQuestion), undefined);
  for (const value of ['"', '"East', 'East"', 'North"West', '"East"']) {
    assert.equal(matchVerifiedAnswer(sales, `Sales for ${value}?`), undefined);
  }
  assert.equal(matchVerifiedAnswer(sales, 'Sales for North West?'), 'sum revenue where region is "North West"');
  assert.equal(match('Sales for "{place}"?', `Sales for "O'Brien"?`, sales.vettedQuery), `sum revenue where region is "O'Brien"`);
});

test('#564 unsafe stored queries never match, even for fixed questions', () => {
  for (const vettedQuery of unsafeQueries) {
    assert.equal(match(sales.questionPattern, 'Sales for East?', vettedQuery), undefined, vettedQuery);
  }
  assert.equal(match('Sales?', 'Sales?', 'sum revenue"'), undefined);
});
