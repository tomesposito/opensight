import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { reportDetails, type PublicReport, type ReportResult, type ReportStamp } from '@opensight/web/error-report';
import { digest, equal } from './auth-crypto.js';
import { issueFor, type IssueClient } from './error-issues.js';
import { MetadataError, type Database, type SqlConnection } from './metadata-db.js';
import type { TenantContext } from './metadata.js';

const { version: appVersion } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const day = 86_400_000;
export const errorReportTables = ['h8_error_reports', 'h8_error_fingerprints', 'h8_error_settings'] as const;
export async function initializeErrorReports(db: Database): Promise<void> {
  await db.transaction(async c => {
    // The workspace switch and daily counters are deliberately separate from
    // anonymous reports. No identity is stored on a report or fingerprint.
    await c.query(`CREATE TABLE IF NOT EXISTS h8_error_settings (
      tenant_id TEXT PRIMARY KEY, automatic INTEGER NOT NULL DEFAULT 1 CHECK (automatic IN (0,1)),
      filing_day BIGINT NOT NULL DEFAULT 0, filings INTEGER NOT NULL DEFAULT 0)`);
    await c.query(`CREATE TABLE IF NOT EXISTS h8_error_reports (
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL, issue_number BIGINT)`);
    await c.query('CREATE INDEX IF NOT EXISTS h8_error_by_fingerprint ON h8_error_reports (fingerprint, status)');
    await c.query(`CREATE TABLE IF NOT EXISTS h8_error_fingerprints (
      fingerprint TEXT PRIMARY KEY, occurrences BIGINT NOT NULL, last_seen BIGINT NOT NULL,
      issue_number BIGINT, pending_id TEXT, pending_until BIGINT)`);
  });
}

export async function limitErrorReports(db: Database, context: TenantContext, now: number): Promise<void> {
  const bucket = 'error-report:' + digest(JSON.stringify([context.tenantId, context.namespaceId, context.userId]));
  const allowed = await db.transaction(async c => {
    await c.query("DELETE FROM h2_attempts WHERE bucket LIKE 'error-report:%' AND window_start <= ?", [now - 600000]);
    const [row] = await c.query(`INSERT INTO h2_attempts VALUES (?,?,1) ON CONFLICT (bucket) DO UPDATE
      SET attempts = CASE WHEN h2_attempts.attempts < 21 THEN h2_attempts.attempts + 1 ELSE h2_attempts.attempts END RETURNING attempts`, [bucket, now]);
    return Number(row?.attempts) <= 20;
  });
  if (!allowed) throw new MetadataError('ERROR_REPORT_RATE_LIMITED', 429);
}

// The upsert locks the bucket until commit in both adapters. Empty tenant IDs
// are invalid for workspaces and reserved here for the deployment-wide cap.
async function bucket(c: SqlConnection, tenantId: string, today: number) {
  const [row] = await c.query(`INSERT INTO h8_error_settings (tenant_id, filing_day) VALUES (?,?)
    ON CONFLICT (tenant_id) DO UPDATE SET
      filings = CASE WHEN h8_error_settings.filing_day < excluded.filing_day THEN 0 ELSE h8_error_settings.filings END,
      filing_day = CASE WHEN h8_error_settings.filing_day < excluded.filing_day THEN excluded.filing_day ELSE h8_error_settings.filing_day END
    RETURNING automatic, filings`, [tenantId, today]);
  return { automatic: Number(row!.automatic) === 1, filings: Number(row!.filings) };
}

interface Claim { issueNumber?: number; occurrences: number }
export class ErrorReports {
  constructor(private readonly db: Database, private readonly signingKey: Buffer, private readonly issues?: IssueClient,
    private readonly clock = Date.now, private readonly caps = { workspace: 10, global: 100 }) {}

  async settings(tenantId: string) {
    const [row] = await this.db.transaction(c => c.query('SELECT automatic FROM h8_error_settings WHERE tenant_id = ?', [tenantId]));
    return { automatic: !row || Number(row.automatic) === 1 };
  }
  async configure(tenantId: string, automatic: unknown) {
    if (typeof automatic !== 'boolean') throw new MetadataError('ERROR_REPORT_SETTINGS_INVALID', 400);
    await this.db.transaction(c => c.query(`INSERT INTO h8_error_settings (tenant_id, automatic) VALUES (?,?)
      ON CONFLICT (tenant_id) DO UPDATE SET automatic = excluded.automatic`, [tenantId, Number(automatic)]));
    return { automatic };
  }

  // A preview requests only this stamp. No page or error details leave the
  // browser until confirmation. Authenticate the random ID and timestamp so
  // neither can carry caller-chosen data into a public issue.
  preview(): ReportStamp {
    return this.stamp(new Date(this.clock()).toISOString(), randomBytes(12).toString('hex'));
  }
  private stamp(timestamp: string, nonce: string) {
    const tag = createHmac('sha256', this.signingKey).update(JSON.stringify(['error-report', timestamp, nonce, appVersion])).digest('hex').slice(0, 32);
    return { appVersion, timestamp, reportId: nonce + tag };
  }
  private sanitize(input: Record<string, unknown>, now: number): PublicReport {
    const details = reportDetails(input);
    if (input.automatic === false && typeof input.reportId === 'string' && /^[a-f0-9]{56}$/.test(input.reportId) && typeof input.timestamp === 'string') {
      const stamp = this.stamp(input.timestamp, input.reportId.slice(0, 24));
      if (!equal(input.reportId, stamp.reportId) || Math.abs(now - Date.parse(stamp.timestamp)) > 30 * 60000)
        throw new MetadataError('ERROR_REPORT_PREVIEW_EXPIRED', 409);
      return { ...details, ...stamp };
    }
    return { ...details, appVersion, timestamp: new Date(now).toISOString(), reportId: randomUUID() };
  }

  async submit(tenantId: string, input: Record<string, unknown>): Promise<ReportResult> {
    if (typeof input.automatic !== 'boolean' || typeof input.errorCode !== 'string' || !input.errorCode)
      throw new MetadataError('ERROR_REPORT_INVALID', 400);
    const now = this.clock(), report = this.sanitize(input, now);
    const fingerprint = digest(JSON.stringify([report.errorCode, report.route, report.stackFrames?.[0] ?? '']));
    // Never hold a database transaction over GitHub I/O. A concurrent repeat
    // waits briefly for the issue number. A stranded lease expires on its own.
    let claim: Claim | 'busy' | 'stored' | 'disabled';
    for (let attempt = 0; ; attempt++) {
      claim = await this.reserve(tenantId, input.automatic, report, fingerprint, now, attempt === 0);
      if (claim !== 'busy') break;
      if (attempt >= 8) return { status: 'stored' };
      await delay(Math.min(25 * 2 ** attempt, 500));
    }
    if (typeof claim === 'string') return { status: claim };
    let result: ReportResult;
    try {
      const { issueNumber, occurrences } = claim;
      if (issueNumber && await this.issues!.isOpen(issueNumber)) {
        await this.issues!.comment(issueNumber, `Occurrences: ${occurrences}. Latest version: ${appVersion}.`);
        result = { status: 'commented', issueNumber };
      } else {
        result = { status: 'filed', issueNumber: await this.issues!.create(issueFor(report)) };
      }
    } catch {
      result = { status: 'stored' };
    }
    const number = 'issueNumber' in result ? result.issueNumber : null;
    await this.db.transaction(async c => {
      await c.query('UPDATE h8_error_reports SET status = ?, issue_number = ? WHERE id = ?', [result.status, number, report.reportId]);
      await c.query(`UPDATE h8_error_fingerprints SET issue_number = COALESCE(?, issue_number), pending_id = NULL, pending_until = NULL
        WHERE fingerprint = ? AND pending_id = ?`, [number, fingerprint, report.reportId]);
    });
    return result;
  }

  private async reserve(tenantId: string, automatic: boolean, report: PublicReport, fingerprint: string, now: number, first: boolean)
    : Promise<Claim | 'busy' | 'stored' | 'disabled'> {
    return this.db.transaction(async c => {
      const today = Math.floor(now / day);
      const workspace = await bucket(c, tenantId, today);
      if (automatic && !workspace.automatic) return first ? 'disabled' : 'stored';
      const global = await bucket(c, '', today);
      if (first) {
        await c.query('INSERT INTO h8_error_reports (id, fingerprint, body, status) VALUES (?,?,?,?)',
          [report.reportId, fingerprint, JSON.stringify(report), 'stored']);
        const cutoff = now - 30 * day;
        await c.query(`INSERT INTO h8_error_fingerprints (fingerprint, occurrences, last_seen) VALUES (?,1,?)
          ON CONFLICT (fingerprint) DO UPDATE SET
            occurrences = CASE WHEN h8_error_fingerprints.last_seen < ? THEN 1 ELSE h8_error_fingerprints.occurrences + 1 END,
            issue_number = CASE WHEN h8_error_fingerprints.last_seen < ? THEN NULL ELSE h8_error_fingerprints.issue_number END,
            last_seen = CASE WHEN h8_error_fingerprints.last_seen < excluded.last_seen THEN excluded.last_seen ELSE h8_error_fingerprints.last_seen END`, [fingerprint, now, cutoff, cutoff]);
      }
      if (!this.issues || workspace.filings >= this.caps.workspace || global.filings >= this.caps.global) return 'stored';
      const [row] = await c.query(`UPDATE h8_error_fingerprints SET pending_id = ?, pending_until = ?
        WHERE fingerprint = ? AND (pending_id IS NULL OR pending_until <= ?) RETURNING issue_number, occurrences`,
        [report.reportId, now + 15000, fingerprint, now]);
      if (!row) return 'busy';
      await c.query("UPDATE h8_error_settings SET filings = filings + 1 WHERE tenant_id IN ('', ?)", [tenantId]);
      return { issueNumber: row.issue_number === null ? undefined : Number(row.issue_number), occurrences: Number(row.occurrences) };
    });
  }
}
