import test from 'node:test';
import assert from 'node:assert/strict';
import { reportDetails } from '@opensight/web/error-report';
import { githubIssues } from '../dist/error-issues.js';

test('report allowlist reconstructs templates and rejects forged values even in permitted fields', () => {
  const forged = { errorCode: 'PRIVATE_OBJECT', route: '/dashboards/private', browserFamily: 'Chrome (private)',
    messageTemplate: 'SELECT private', user: 'private', stackFrames: ['index.js:1:2'], appVersion: 'private', reportId: 'private' };
  assert.deepEqual(reportDetails(forged), { errorCode: 'API_REQUEST_FAILED', messageTemplate: 'The request could not be completed.', route: '/', browserFamily: 'Other' });
  for (const errorCode of ['constructor', 'toString', '__proto__', ['QUERY_FAILED'], null]) assert.equal(reportDetails({ errorCode }).errorCode, 'API_REQUEST_FAILED');
  const report = reportDetails({ ...forged, errorCode: 'CLIENT_EXCEPTION', browserFamily: 'Firefox', route: '/notebooks',
    stackFrames: ['private.js:2:3', 'https://private/index.js:1:1', 'index.js:1:2\nprivate', 'index.js:2:3', ...Array(9).fill('index.js:4:5')] });
  assert.equal(report.stackFrames.length, 5);
  assert.equal(report.stackFrames[0], 'index.js:2:3');
  assert.doesNotMatch(JSON.stringify(report), /private/i);
});

test('GitHub client uses only the hosted token and fixed Issues endpoints, with no redirect or unverified issue state', async () => {
  assert.equal(githubIssues({ GITHUB_TOKEN: 'unrelated' }), undefined);
  const calls = [], responses = [{ number: 42 }, { number: 42, state: 'open' }, {}, { number: 42, state: 'closed' }, {}, null];
  const client = githubIssues({ OPENSIGHT_ERROR_REPORT_GITHUB_TOKEN: 'synthetic' }, async (url, options) => {
    calls.push({ url, options });
    const result = responses.shift();
    return result ? Response.json(result) : new Response('private', { status: 403 });
  });
  const input = { title: 'Example', body: 'Example', labels: ['app-error'] };
  assert.equal(await client.create(input), 42);
  assert.equal(await client.isOpen(42), true);
  await client.comment(42, 'Repeated');
  assert.equal(await client.isOpen(42), false);
  await assert.rejects(client.isOpen(42), /ERROR_REPORT_FILING_FAILED/);
  await assert.rejects(client.create(input), { message: 'ERROR_REPORT_FILING_FAILED' });
  const base = 'https://api.github.com/repos/tomesposito/opensight/issues';
  assert.deepEqual(calls.slice(0, 3).map(c => [c.url, c.options.method]), [[base, 'POST'], [base + '/42', 'GET'], [base + '/42/comments', 'POST']]);
  assert.deepEqual(JSON.parse(calls[0].options.body), input);
  assert.deepEqual(JSON.parse(calls[2].options.body), { body: 'Repeated' });
  for (const { options } of calls) {
    assert.equal(options.headers.Authorization, 'Bearer synthetic');
    assert.equal(options.redirect, 'error');
  }
});
