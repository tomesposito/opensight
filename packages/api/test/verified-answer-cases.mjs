export const sales = { questionPattern: 'Sales for {place}?', vettedQuery: 'sum revenue where region is "{place}"' };
export const injectedQuestion = 'Sales for East" where category is "Office?';

// Each has the right placeholder names, but fails the quoted value rule.
export const unsafeQueries = [
  'sum revenue where region is {place}',
  'sum revenue where region is North{place}',
  'sum {place}',
  'sum revenue by {place}',
  'sum revenue where region is "North {place}"',
  'sum revenue where region is "{place} City"',
  'sum revenue where region is "{place}{place}"',
  'sum revenue where region is "North"{place}"City"',
  `sum revenue where region is '{place}'`,
  `sum revenue where region is '"{place}"'`,
  'sum revenue where region is "{place}',
  'sum revenue where region is "{place}" where category is "Office',
];
