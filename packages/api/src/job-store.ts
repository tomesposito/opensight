import { digestPeriods } from './digest-computation.js';
import { MAX_DELIVERY_RETRY_SEQUENCES, MAX_DELIVERY_TOTAL_ATTEMPTS } from './digest-delivery.js';
import { randomUUID } from 'node:crypto';
import { resourceBytes } from './hosted-usage.js';
import { hasCapability, isRole, type Role } from '@opensight/query-engine';
import { checksum } from './metadata-operator.js';
import { MetadataError, missing, type Database, type SqlConnection } from './metadata-db.js';
import { identifier, type Scope } from './metadata-resources.js';
import { type TenantContext, TenantMetadata, type Revisions } from './metadata.js';
import type { ExecutionSettings } from './blaze.js';
import { object } from './metadata-resources.js';
import { appendMetadataEvent } from './metadata-outbox.js';
import { nextRun } from './schedule.js';
import { DurableDispatch, type EventInput } from './dispatch.js';
import { jobDueEvent, jobExecutionEvent } from './job-dispatch.js';
import { cancelJob, jobSpec, lockTenant, member, readJob, readOccurrence, revisions, scoped, scopeArgs, type Job, type JobSpec, type Occurrence } from './job-schema.js';

export class JobStore {
  constructor(readonly db: Database, readonly metadata: TenantMetadata, readonly clock = () => new Date(), readonly dispatch?: DurableDispatch) {}
  private async checkedOn<T>(c: SqlConnection, context: TenantContext, work: (c: SqlConnection, administrator: boolean) => Promise<T>): Promise<T> {
    await lockTenant(c, context); const user = await member(c, context, context.userId);
    if ((await revisions(c, context)).authorization !== context.authorizationRevision) throw new MetadataError('AUTHORIZATION_REVISED', 403);
    return work(c, user.role === 'administrator');
  }
  private async change<T>(context: TenantContext, jobId: string, request: unknown, work: (c: SqlConnection, administrator: boolean) => Promise<T>, occurrence = false, digest = false, deliverEvent?: (now: number) => EventInput[]): Promise<T> {
    if (!this.dispatch) return this.checked(context, work);
    const revisions = await this.metadata.revisions(context), key = randomUUID();
    const preparation = await this.dispatch.prepare(context, { kind: digest ? 'digest-write' : 'job-write', revisions, requestDigest: checksum([jobId, request]), idempotencyKey: key });
    let result!: T;
    await this.dispatch.commit(preparation, async (c, now) => {
      result = await this.checkedOn(c, context, work);
      const row = (await c.query(`SELECT * FROM h7_jobs WHERE ${scoped} AND job_id = ?`, [...scopeArgs(context), jobId]))[0];
      const job = row ? readJob(row) : undefined;
      // The only occurrence-producing caller is enqueue; read its durable ID after the SQL callback.
      const run = occurrence ? result as Occurrence : undefined;
      let events = deliverEvent ? deliverEvent(now) : run ? [jobExecutionEvent(run, now)] : job ? await jobDueEvent(c, this.dispatch!.deployment, job) : [];
      if (run && (await c.query(`SELECT event_id FROM sr_outbox WHERE deployment = ? AND ${scoped} AND owner_id = ? AND aggregate_id = ? AND aggregate_revision = ? AND kind = 'job-execute'`,
        [this.dispatch!.deployment, ...scopeArgs(context), context.userId, run.id, run.jobVersion])).length) events = [];
      return { receipt: { id: run?.id ?? jobId, revision: job?.version ?? 1 }, events };
    });
    try { await this.dispatch.dispatch(preparation); } catch { /* Prearmed recovery owns publication. */ }
    return result;
  }
  async context(s: Scope, userId: string): Promise<TenantContext> {
    await this.db.transaction(async c => { await lockTenant(c, s); await member(c, s, userId); });
    const context = await this.metadata.authenticate(null, async () => ({ namespaceId: s.namespaceId, userId }));
    if (context.tenantId !== s.tenantId) throw new MetadataError('JOB_PRINCIPAL_UNAVAILABLE', 403);
    return context;
  }
  async checked<T>(context: TenantContext, work: (c: SqlConnection, administrator: boolean) => Promise<T>): Promise<T> {
    this.metadata.assertContext(context);
    return this.db.transaction(c => this.checkedOn(c, context, work));
  }
  async find(c: SqlConnection, s: Scope, id: string): Promise<Job> {
    const row = (await c.query(`SELECT * FROM h7_jobs WHERE ${scoped} AND job_id = ?`, [...scopeArgs(s), identifier(id)]))[0];
    return row ? readJob(row) : missing();
  }
  async get(context: TenantContext, id: string): Promise<Job> {
    return this.checked(context, async (c, admin) => { const job = await this.find(c, context, id); if (!admin && job.ownerId !== context.userId) missing(); return job; });
  }
  async list(context: TenantContext): Promise<Job[]> {
    return this.checked(context, async (c, admin) => (await c.query(`SELECT * FROM h7_jobs WHERE ${scoped}${admin ? '' : ' AND owner_id = ?'} ORDER BY job_id`, [...scopeArgs(context), ...admin ? [] : [context.userId]])).map(readJob));
  }
  async recipients(context: TenantContext) {
    return this.checked(context, async c => {
      const user = await member(c, context, context.userId);
      if (!hasCapability(user.role as Role, 'build')) throw new MetadataError('JOB_WRITE_FORBIDDEN', 403);
      const rows = await c.query(`SELECT m.user_id, u.body, i.email FROM h2_memberships m JOIN h2_identities i ON i.subject = m.subject
        JOIN h1_resources u ON u.tenant_id = m.tenant_id AND u.namespace_id = m.namespace_id AND u.kind = 'user' AND u.owner_id = '' AND u.resource_id = m.user_id
        WHERE m.tenant_id = ? AND m.namespace_id = ? AND m.status = 'active' AND i.status = 'active' ORDER BY m.user_id`, scopeArgs(context));
      return rows.map(r => ({ id: String(r.user_id), name: String((JSON.parse(String(r.body)) as { name: string }).name), email: String(r.email) }));
    });
  }
  /** Commit a validated prepared execution setting and its owned schedule together.
   * The private H7 tables use the membership pool, never grants to tenant SQL. */
  async configurePrepared(context: TenantContext, id: string, settings: ExecutionSettings, expectedVersion: number, expected: Revisions): Promise<void> {
    await this.change(context, checksum(['prepared-refresh', context.userId, id]), { settings, expectedVersion, expected }, async c => {
      const user = await member(c, context, context.userId);
      if (!hasCapability(user.role as Role, 'build')) throw new MetadataError('JOB_WRITE_FORBIDDEN', 403);
      if (JSON.stringify(expected) !== JSON.stringify(await revisions(c, context))) throw new MetadataError('METADATA_REVISED', 403);
      const args = [...scopeArgs(context), context.userId, identifier(id)], predicate = `${scoped} AND kind = 'prepared-dataset' AND owner_id = ? AND resource_id = ?`;
      const r = (await c.query(`SELECT body, version FROM h1_resources WHERE ${predicate}`, args))[0];
      if (!r) missing(); if (Number(r.version) !== expectedVersion) throw new MetadataError('METADATA_CONFLICT');
      const before = this.metadata.usage ? await resourceBytes(c, context, this.metadata.tenantDialect) : 0;
      const body = object(JSON.parse(String(r.body)));
      await c.query(`UPDATE h1_resources SET body = ?, version = version + 1 WHERE ${predicate}`, [JSON.stringify({ ...body, execution: settings }), ...args]);
      await c.query(`UPDATE h1_revisions SET configuration = configuration + 1 WHERE ${scoped}`, scopeArgs(context));
      await this.metadata.usage?.storage(c, context, before);
      await appendMetadataEvent(c, context, 'prepared.execution.changed');
      const jobId = checksum(['prepared-refresh', context.userId, id]);
      const existing = (await c.query(`SELECT * FROM h7_jobs WHERE ${scoped} AND job_id = ?`, [...scopeArgs(context), jobId]))[0];
      await cancelJob(c, context, jobId, 'JOB_REVISED', this.clock().toISOString());
      if (settings.intervalMinutes === null) {
        if (existing) await c.query(`UPDATE h7_jobs SET stopped = 1, next_run = NULL, version = version + 1 WHERE ${scoped} AND job_id = ?`, [...scopeArgs(context), jobId]);
        return;
      }
      const spec: JobSpec = { kind: 'refresh', target: { kind: 'prepared-dataset', id }, enabled: true, schedule: { kind: 'interval', minutes: settings.intervalMinutes, timeZone: 'UTC' } };
      const next = nextRun(spec.schedule, this.clock());
      if (existing) await c.query(`UPDATE h7_jobs SET owner_id = ?, version = version + 1, spec = ?, next_run = ?, stopped = 0 WHERE ${scoped} AND job_id = ?`, [context.userId, JSON.stringify(spec), next, ...scopeArgs(context), jobId]);
      else await c.query('INSERT INTO h7_jobs (tenant_id, namespace_id, job_id, owner_id, version, spec, next_run) VALUES (?,?,?,?,1,?,?)', [...scopeArgs(context), jobId, context.userId, JSON.stringify(spec), next]);
    });
  }
  async put(context: TenantContext, id: string, raw: unknown, expectedVersion: number, authorize: (context: TenantContext, spec: JobSpec) => Promise<void>): Promise<Job> {
    identifier(id); const spec = jobSpec(raw);
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw new MetadataError('JOB_VERSION_REQUIRED', 400);
    // Reject non-authors and another owner's IDs before target/recipient lookup.
    await this.checked(context, async c => {
      const user = await member(c, context, context.userId);
      if (!(spec.kind === 'digest' ? isRole(user.role) : hasCapability(user.role as Role, 'build'))) throw new MetadataError('JOB_WRITE_FORBIDDEN', 403);
      if (spec.kind === 'digest' && spec.subscriberId !== context.userId) throw new MetadataError('DIGEST_SELF_ONLY', 403);
      const prior = (await c.query(`SELECT owner_id, version, spec FROM h7_jobs WHERE ${scoped} AND job_id = ?`, [...scopeArgs(context), id]))[0];
      if (prior && prior.owner_id !== context.userId) missing();
      if (prior && (spec.kind === 'digest' || jobSpec(JSON.parse(String(prior.spec))).kind === 'digest')) throw new MetadataError('DIGEST_IMMUTABLE', 409);
      if (Number(prior?.version ?? 0) !== expectedVersion) throw new MetadataError('JOB_VERSION_CONFLICT');
    });
    const rev = await this.metadata.revisions(context);
    await authorize(context, spec);
    return this.change(context, id, { spec, expectedVersion }, async c => {
      if (JSON.stringify(rev) !== JSON.stringify(await revisions(c, context))) throw new MetadataError('METADATA_REVISED', 403);
      const user = await member(c, context, context.userId);
      if (!(spec.kind === 'digest' ? isRole(user.role) : hasCapability(user.role as Role, 'build'))) throw new MetadataError('JOB_WRITE_FORBIDDEN', 403);
      const row = (await c.query(`SELECT * FROM h7_jobs WHERE ${scoped} AND job_id = ?`, [...scopeArgs(context), id]))[0];
      if (row && row.owner_id !== context.userId) missing();
      if (Number(row?.version ?? 0) !== expectedVersion) throw new MetadataError('JOB_VERSION_CONFLICT');
      if (spec.kind !== 'refresh') for (const id of spec.recipients) await member(c, context, id);
      const next = spec.enabled && spec.kind !== 'alert' ? nextRun(spec.schedule, this.clock()) : null;
      if (row) {
        await cancelJob(c, context, id, 'JOB_REVISED', this.clock().toISOString());
        await c.query(`UPDATE h7_jobs SET version = version + 1, spec = ?, next_run = ?, stopped = 0, alert_state = 'ok' WHERE ${scoped} AND job_id = ?`, [JSON.stringify(spec), next, ...scopeArgs(context), id]);
      } else await c.query('INSERT INTO h7_jobs (tenant_id, namespace_id, job_id, owner_id, version, spec, next_run) VALUES (?,?,?,?,1,?,?)', [...scopeArgs(context), id, context.userId, JSON.stringify(spec), next]);
      await appendMetadataEvent(c, context, row ? 'job.updated' : 'job.created');
      return this.find(c, context, id);
    }, false, spec.kind === 'digest');
  }
  async stop(context: TenantContext, id: string, expectedVersion: number): Promise<void> {
    await this.checked(context, async (c, admin) => {
      const job = await this.find(c, context, id); if (!admin && job.ownerId !== context.userId) missing();
      if (job.version !== expectedVersion) throw new MetadataError('JOB_VERSION_CONFLICT');
      await cancelJob(c, context, id, 'JOB_STOPPED', this.clock().toISOString());
      await c.query(`UPDATE h7_jobs SET stopped = 1, next_run = NULL, version = version + 1 WHERE ${scoped} AND job_id = ?`, [...scopeArgs(context), id]);
      await appendMetadataEvent(c, context, 'job.stopped');
    });
  }
  async history(context: TenantContext, id: string): Promise<Occurrence[]> {
    return this.checked(context, async (c, admin) => { const job = await this.find(c, context, id); if (!admin && job.ownerId !== context.userId) missing();
      return (await c.query(`SELECT * FROM h7_occurrences WHERE ${scoped} AND job_id = ? ORDER BY created_at, occurrence_id`, [...scopeArgs(context), id])).map(readOccurrence);
    });
  }
  async deliveries(context: TenantContext, id: string) {
    return this.checked(context, async (c, admin) => { const job = await this.find(c, context, id); if (!admin && job.ownerId !== context.userId) missing();
      return c.query(`SELECT delivery_id, occurrence_id, recipient_id, state, attempts, total_attempts, retry_sequences, error_code, sent_at FROM h7_deliveries WHERE ${scoped} AND job_id = ? ORDER BY delivery_id`, [...scopeArgs(context), id]);
    });
  }
  /** Operator retry of a dead-lettered delivery (#233): the SAME delivery row
   * starts a new bounded sequence — delivery identity (the dedupe key) never
   * changes and no new delivery row is created. This is a deliberate domain
   * action, distinct from dispatch replay, which never resets counters.
   * The sequence is not free (#252): the delivery's durable cumulative
   * budget (total attempts and operator retries, never reset) must still
   * have room, checked here inside the tenant-locked transaction before
   * any mutation or rearm, so a refused retry leaves the delivery dead,
   * its occurrence settled, the durable event terminal and its execution
   * record intact. Reopening grants only the remaining cumulative allowance:
   * both runners enforce it atomically on every attempt claim (#296).
   * The budget binds owner and administrator alike. */
  async retryDelivery(context: TenantContext, id: string, deliveryId: string) {
    identifier(deliveryId);
    const requested = await this.checked(context, async (c, admin) => {
      const job = await this.find(c, context, id); if (!admin && job.ownerId !== context.userId) missing(); return job;
    });
    let rearmed: { intentId: string; epoch: number } | undefined, needsEvent = false;
    const result = await this.change(context, id, { action: 'retry-delivery', deliveryId }, async (c, admin) => {
      const job = await this.find(c, context, id); if (!admin && job.ownerId !== context.userId) missing();
      const row = (await c.query(`SELECT * FROM h7_deliveries WHERE ${scoped} AND job_id = ? AND delivery_id = ?`, [...scopeArgs(context), id, deliveryId]))[0];
      if (!row) missing();
      if (String(row.state) !== 'dead') throw new MetadataError('DELIVERY_NOT_DEAD', 409);
      if (Number(row.retry_sequences) >= MAX_DELIVERY_RETRY_SEQUENCES || Number(row.total_attempts) >= MAX_DELIVERY_TOTAL_ATTEMPTS)
        throw new MetadataError('DELIVERY_RETRY_BUDGET_EXHAUSTED', 409);
      const occurrence = (await c.query(`SELECT * FROM h7_occurrences WHERE ${scoped} AND occurrence_id = ?`, [...scopeArgs(context), String(row.occurrence_id)]))[0];
      if (!occurrence) missing();
      const run = readOccurrence(occurrence);
      if (job.stopped) throw new MetadataError('JOB_STOPPED', 409);
      if (!job.spec.enabled || job.version !== run.jobVersion || job.ownerId !== run.ownerId) throw new MetadataError('JOB_REVISED', 403);
      await c.query(`UPDATE h7_deliveries SET state = 'pending', attempts = 0, retry_sequences = retry_sequences + 1, next_attempt = ?, error_code = NULL, message = NULL WHERE ${scoped} AND delivery_id = ?`, [this.clock().toISOString(), ...scopeArgs(context), deliveryId]);
      await c.query(`UPDATE h7_occurrences SET state = 'delivering', error_code = NULL, finished_at = NULL WHERE ${scoped} AND occurrence_id = ? AND state = 'failed' AND error_code = 'JOB_DELIVERY_EXHAUSTED'`, [...scopeArgs(context), run.id]);
      await appendMetadataEvent(c, job, 'job.delivery.retried');
      if (this.dispatch) {
        const outbox = (await c.query(`SELECT event_id, intent_id, control_epoch, state FROM sr_outbox WHERE deployment = ? AND ${scoped} AND owner_id = ? AND aggregate_id = ? AND aggregate_revision = ? AND kind = 'job-deliver'`,
          [this.dispatch.deployment, ...scopeArgs(context), job.ownerId, deliveryId, run.jobVersion]))[0];
        if (outbox && String(outbox.state) === 'terminal') {
          // The original event cannot be re-appended (outbox uniqueness), so
          // rearm it in place with a fresh window; deleting the execution
          // claim record (attempts are CHECK-bound to 1..5) lets the next
          // claim start a fresh bounded sequence for the same event. The
          // rearm itself was already charged to the delivery's cumulative
          // retry budget above (#252), so this cannot repeat without bound.
          const now = this.clock().getTime();
          await c.query(`UPDATE sr_outbox SET state = 'pending', due_at = ?, expires_at = ? WHERE deployment = ? AND event_id = ?`, [now, now + 86400000, this.dispatch.deployment, String(outbox.event_id)]);
          await c.query(`DELETE FROM sr_execution WHERE deployment = ? AND event_id = ?`, [this.dispatch.deployment, String(outbox.event_id)]);
          rearmed = { intentId: String(outbox.intent_id), epoch: Number(outbox.control_epoch) };
        } else if (!outbox) needsEvent = true;
      }
      return { delivery_id: deliveryId, occurrence_id: run.id, recipient_id: String(row.recipient_id), state: 'pending', attempts: 0, total_attempts: Number(row.total_attempts), retry_sequences: Number(row.retry_sequences) + 1, error_code: null, sent_at: null };
    }, false, requested.spec.kind === 'digest',
      now => needsEvent ? [{ aggregateId: deliveryId, aggregateRevision: requested.version, kind: 'job-deliver', dueAt: now, expiresAt: now + 86400000 }] : []);
    if (rearmed) await this.dispatch!.flush(rearmed.intentId, rearmed.epoch);
    return result;
  }
  async enqueue(context: TenantContext, id: string): Promise<Occurrence> {
    const requested = await this.checked(context, async (c, admin) => {
      const job = await this.find(c, context, id); if (!admin && job.ownerId !== context.userId) missing(); return job;
    });
    const owner = requested.ownerId === context.userId ? context : await this.context(context, requested.ownerId);
    return this.change(owner, id, { action: 'enqueue', initiatedBy: context.userId, version: requested.version }, c => this.checkedOn(c, context, async (c, admin) => {
      const job = await this.find(c, context, id); if (!admin && job.ownerId !== context.userId) missing();
      if (job.ownerId !== owner.userId) throw new MetadataError('JOB_REVISED', 403);
      if (job.spec.kind === 'alert') throw new MetadataError('JOB_REFRESH_REQUIRED', 409);
      return this.claim(c, job, `manual:${randomUUID()}`, context.userId);
    }), true, requested.spec.kind === 'digest');
  }
  async claim(c: SqlConnection, job: Job, due: string, initiatedBy = job.ownerId): Promise<Occurrence> {
    if (job.spec.kind === 'digest') due = digestPeriods(job.spec.cadence, due.startsWith('manual:') ? this.clock() : new Date(due)).current.end;
    if (job.stopped || !job.spec.enabled) throw new MetadataError('JOB_STOPPED', 409);
    await member(c, job, job.ownerId);
    const pending = (await c.query(`SELECT * FROM h7_occurrences WHERE ${scoped} AND job_id = ? AND state IN ('queued','running','delivering')`, [...scopeArgs(job), job.id]))[0];
    if (pending) return readOccurrence(pending);
    const id = checksum([job.tenantId, job.namespaceId, job.id, job.version, due]), now = this.clock().toISOString();
    await c.query(`INSERT INTO h7_occurrences VALUES (?,?,?,?,?,?,?,?,?,?,'queued',NULL,?,NULL) ON CONFLICT (tenant_id,namespace_id,job_id,job_version,due) DO NOTHING`,
      [...scopeArgs(job), id, job.id, job.ownerId, initiatedBy, job.version, due, JSON.stringify(job.spec), JSON.stringify(await revisions(c, job)), now]);
    await appendMetadataEvent(c, job, 'job.queued');
    return readOccurrence((await c.query(`SELECT * FROM h7_occurrences WHERE ${scoped} AND occurrence_id = ?`, [...scopeArgs(job), id]))[0]!);
  }
  async checkRun(c: SqlConnection, run: Occurrence): Promise<Job> {
    await lockTenant(c, run); const owner = await member(c, run, run.ownerId);
    const job = await this.find(c, run, run.jobId);
    if (job.stopped || !job.spec.enabled || job.version !== run.jobVersion || job.ownerId !== run.ownerId) throw new MetadataError('JOB_REVISED', 403);
    // Shared digests resolve current membership/policies at each attempt. Their
    // rendered revision snapshot is fenced again at SMTP handoff.
    if (!(run.spec.kind === 'digest' && run.spec.destination === 'shared') && JSON.stringify(run.revisions) !== JSON.stringify(await revisions(c, run))) throw new MetadataError('JOB_AUTHORIZATION_REVISED', 403);
    if (!(run.spec.kind === 'digest' ? isRole(owner.role) : hasCapability(owner.role as Role, 'build'))) throw new MetadataError('JOB_OWNER_FORBIDDEN', 403);
    const row = (await c.query(`SELECT state FROM h7_occurrences WHERE ${scoped} AND occurrence_id = ?`, [...scopeArgs(run), run.id]))[0];
    if (!row || !['queued', 'running', 'delivering'].includes(String(row.state))) throw new MetadataError('JOB_CANCELLED', 403);
    return job;
  }
  async recheck(run: Occurrence): Promise<void> { await this.db.transaction(c => this.checkRun(c, run)); }
}
