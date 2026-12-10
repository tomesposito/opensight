import test from 'node:test';
import assert from 'node:assert/strict';
import { embedOriginFilter, embedOriginAllowed } from '@opensight/embedding-sdk/origins';

const origins64 = Array.from({ length: 64 }, (_, i) => `https://shell450-${i}.a-very-long-customer-subdomain.example-company.com`);

test('#450 origin filter: fixed size, every configured origin passes at the maximum configuration', () => {
  const filter = embedOriginFilter(origins64);
  assert.equal(filter.length, 342);
  assert.equal(embedOriginFilter(['https://product.example']).length, 342);
  for (const origin of origins64) assert.equal(embedOriginAllowed(filter, origin), true, origin);
  assert.equal(embedOriginAllowed(embedOriginFilter(['https://product.example']), 'https://product.example'), true);
});

test('#450 origin filter: unlisted origins and malformed filters fail closed', () => {
  const filter = embedOriginFilter(origins64);
  for (const origin of ['https://evil.example', 'https://product.example', 'https://shell450-0.a-very-long-customer-subdomain.example-company.org', 'null', ''])
    assert.equal(embedOriginAllowed(filter, origin), false, origin);
  for (const malformed of [undefined, null, 42, '', 'not base64url!', filter.slice(1), `${filter}A`, filter.replace('A', '!')])
    assert.equal(embedOriginAllowed(malformed, origins64[0]), false, String(malformed));
  assert.equal(embedOriginAllowed(embedOriginFilter([]), origins64[0]), false);
  // Non-canonical padding: the final character's low four bits are padding
  // and must be zero — setting one rejects the filter even for a member.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const last = alphabet.indexOf(filter.at(-1));
  assert.equal(last & 15, 0, 'canonical filter has zero padding bits');
  assert.equal(embedOriginAllowed(filter.slice(0, -1) + alphabet[last + 1], origins64[0]), false);
});
