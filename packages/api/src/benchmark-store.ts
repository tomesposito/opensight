import { randomUUID } from 'node:crypto';
import { benchmarkInput, benchmarkRecord, benchmarkRunRecord, type BenchmarkDataset, type BenchmarkSet } from './benchmark-model.js';
import { MetadataError, missing, type SqlConnection, type SqlRow } from './metadata-db.js';
import { identifier, insertResource } from './metadata-resources.js';
import type { BenchmarkResult } from './benchmark-scoring.js';
import type { Revisions, TenantContext } from './metadata.js';

export interface BenchmarkPage { offset: number; limit: number }
function page<T>(rows: SqlRow[], { offset, limit }: BenchmarkPage, view: (row: SqlRow) => T) {
  return { items: rows.slice(0, limit).map(view),
    nextCursor: rows.length > limit ? Buffer.from(JSON.stringify({ offset: offset + limit })).toString('base64') : null };
}
const scoped = 'tenant_id = ? AND namespace_id = ? AND owner_id = ?';
const setKey = scoped + " AND kind = 'benchmark' AND resource_id = ?";

/** Only used inside a checked metadata transaction. Both the dataset link
 * and the owner matter: prepared datasets can share an id across authors. */
export class BenchmarkStore {
  private readonly scope: string[];
  constructor(private readonly db: SqlConnection, private readonly context: TenantContext, private readonly dataset: BenchmarkDataset, private readonly stamp: Revisions) {
    this.scope = [context.tenantId, context.namespaceId, context.userId];
  }
  private set(row: SqlRow): BenchmarkSet {
    const record = benchmarkRecord(JSON.parse(String(row.body)));
    if (record.datasetId !== this.dataset.datasetId || record.datasetKind !== this.dataset.datasetKind) missing();
    return { id: String(row.resource_id), version: Number(row.version), ...record };
  }
  async get(id: string, version?: number): Promise<BenchmarkSet> {
    const [row] = await this.db.query(`SELECT * FROM h1_resources WHERE ${setKey}`, [...this.scope, identifier(id)]);
    if (!row) missing();
    const set = this.set(row);
    if (version !== undefined && version !== set.version) throw new MetadataError('BENCHMARK_VERSION_CONFLICT', 409);
    return set;
  }
  async list({ offset, limit }: BenchmarkPage) {
    // A definition can approach 1 MiB. Bound the bodies loaded per page.
    limit = Math.min(limit, 20);
    const rows = await this.db.query(`SELECT * FROM h1_resources WHERE ${scoped} AND kind = 'benchmark'
      AND resource_id IN (SELECT resource_id FROM h1_links WHERE ${scoped} AND kind = 'benchmark'
        AND target_kind = ? AND target_id = ? AND target_owner = ?)
      ORDER BY resource_id LIMIT ? OFFSET ?`, [...this.scope, ...this.scope, this.dataset.datasetKind, this.dataset.datasetId,
      this.dataset.datasetKind === 'prepared-dataset' ? this.context.userId : '', limit + 1, offset]);
    return page(rows, { offset, limit }, row => {
      const { questions, ...set } = this.set(row);
      return { ...set, total: questions.length };
    });
  }
  async create(raw: unknown): Promise<BenchmarkSet> {
    const id = randomUUID(), record = { ...this.dataset, ...benchmarkInput(raw) };
    await insertResource(this.db, this.context, { kind: 'benchmark', id, ownerId: this.context.userId }, record);
    return { id, version: 1, ...record };
  }
  async update(id: string, version: number, raw: unknown): Promise<BenchmarkSet> {
    await this.get(id, version);
    const record = { ...this.dataset, ...benchmarkInput(raw) };
    await this.db.query(`UPDATE h1_resources SET body = ?, version = version + 1 WHERE ${setKey}`, [JSON.stringify(record), ...this.scope, id]);
    return { id, version: version + 1, ...record };
  }
  async remove(id: string, version: number) {
    await this.get(id, version);
    await this.db.query(`DELETE FROM h1_resources WHERE ${scoped} AND kind = 'benchmark-run' AND resource_id IN
      (SELECT resource_id FROM h1_links WHERE ${scoped} AND kind = 'benchmark-run' AND target_kind = 'benchmark' AND target_id = ?)`,
      [...this.scope, ...this.scope, id]);
    await this.db.query(`DELETE FROM h1_resources WHERE ${setKey}`, [...this.scope, id]);
    return { deleted: true };
  }

  async saveRun(result: BenchmarkResult) {
    const { authorization, policy } = this.stamp;
    // No metadata lock spans provider I/O. Recheck the original definition
    // under the tenant write lock before attaching the completed run.
    await this.get(result.setId, result.setVersion);
    if (result.datasetKind !== this.dataset.datasetKind || result.datasetId !== this.dataset.datasetId) missing();
    const id = `${Date.parse(result.timestamp)}-${randomUUID()}`;
    await insertResource(this.db, this.context, { kind: 'benchmark-run', id, ownerId: this.context.userId }, { ...result, authorization, policy });
    return { id, ...result };
  }
  async history(setId: string | undefined, { offset, limit }: BenchmarkPage) {
    if (setId !== undefined) await this.get(setId);
    limit = Math.min(limit, 5);
    const target = setId !== undefined ? ['benchmark', setId, this.context.userId] :
      [this.dataset.datasetKind, this.dataset.datasetId, this.dataset.datasetKind === 'prepared-dataset' ? this.context.userId : ''];
    const rows = await this.db.query(`SELECT resource_id, body FROM h1_resources WHERE ${scoped} AND kind = 'benchmark-run'
      AND resource_id IN (SELECT resource_id FROM h1_links WHERE ${scoped} AND kind = 'benchmark-run'
        AND target_kind = ? AND target_id = ? AND target_owner = ?)
      ORDER BY resource_id DESC LIMIT ? OFFSET ?`, [...this.scope, ...this.scope, ...target, limit + 1, offset]);
    return page(rows, { offset, limit }, row => {
      const { authorization, policy, outcomes, ...run } = benchmarkRunRecord(JSON.parse(String(row.body)));
      if (run.datasetKind !== this.dataset.datasetKind || run.datasetId !== this.dataset.datasetId || setId && run.setId !== setId) missing();
      // A fresh schema check can't authorize previously returned cells after
      // a change to group membership, row predicates or column grants.
      const evidence = this.stamp.authorization === authorization && this.stamp.policy === policy
        ? { outcomes } : { errorCode: 'BENCHMARK_ACCESS_CHANGED' };
      return { id: String(row.resource_id), ...run, ...evidence };
    });
  }
}
