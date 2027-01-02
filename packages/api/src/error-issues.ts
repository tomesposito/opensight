import type { PublicReport } from '@opensight/web/error-report';

export interface IssueClient {
  create(issue: { title: string; body: string; labels: string[] }): Promise<number>;
  isOpen(number: number): Promise<boolean>;
  comment(number: number, body: string): Promise<void>;
}

export function issueFor(report: PublicReport) {
  return { title: `[app-error] ${report.errorCode} on ${report.route}`,
    body: 'OpenSight error report\n\n```json\n' + JSON.stringify(report, null, 2) + '\n```', labels: ['app-error'] };
}

/** Hosted API only. A separate fine-grained token with Issues write on this
 * repository. No fallback to a developer credential or client-selected URL. */
export function githubIssues(env: NodeJS.ProcessEnv, fetcher: typeof fetch = fetch): IssueClient | undefined {
  const token = env.OPENSIGHT_ERROR_REPORT_GITHUB_TOKEN?.trim();
  if (!token) return;
  async function request(path: string, body?: object) {
    const response = await fetcher('https://api.github.com/repos/tomesposito/opensight/issues' + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(4000),
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'OpenSight' },
      ...(body && { body: JSON.stringify(body) }),
    });
    // Never propagate upstream error bodies into logs, storage or responses.
    if (!response.ok) throw new Error('ERROR_REPORT_FILING_FAILED');
    return await response.json() as Record<string, unknown>;
  }
  return {
    async create(issue) {
      const { number } = await request('', issue);
      if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) throw new Error('ERROR_REPORT_FILING_FAILED');
      return number;
    },
    async isOpen(number) {
      const issue = await request('/' + number);
      if (issue.number !== number || issue.pull_request || !['open', 'closed'].includes(String(issue.state))) throw new Error('ERROR_REPORT_FILING_FAILED');
      return issue.state === 'open';
    },
    async comment(number, body) { await request('/' + number + '/comments', { body }); },
  };
}
