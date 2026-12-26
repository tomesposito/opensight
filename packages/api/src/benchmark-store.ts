import { randomUUID } from 'node:crypto';
import { benchmarkInput, benchmarkRecord, type BenchmarkDataset, type BenchmarkSet } from './benchmark-model.js';
import { MetadataError, missing, type SqlConnection, type SqlRow } from './metadata-db.js';
import { identifier, insertResource } from './metadata-resources.js';
import type { TenantContext } from './metadata.js';

export interface BenchmarkPage { offset: number; limit: number }
const scoped = 'tenant_id = ? AND namespace_id = ? AND owner_id = ?';
const setKey = scoped + " AND kind = 'benchmark' AND resource_id = ?";

/** Only used inside a checked metadata transaction. Both the dataset link
 * and the owner matter: prepared datasets can share an id across authors. */
export class BenchmarkStore {
  private readonly scope: string[];
  constructor(private readonly db: SqlConnection, private readonly context: TenantContext, private readonly dataset: BenchmarkDataset) {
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
    const rows = await this.db.query(`SELECT * FROM h1_resources WHERE ${scoped} AND kind = 'benchmark'
      AND resource_id IN (SELECT resource_id FROM h1_links WHERE ${scoped} AND kind = 'benchmark'
        AND target_kind = ? AND target_id = ? AND target_owner = ?)
      ORDER BY resource_id LIMIT ? OFFSET ?`, [...this.scope, ...this.scope, this.dataset.datasetKind, this.dataset.datasetId,
      this.dataset.datasetKind === 'prepared-dataset' ? this.context.userId : '', limit + 1, offset]);
    const items = rows.slice(0, limit).map(row => {
      const { questions, ...set } = this.set(row);
      return { ...set, total: questions.length };
    });
    return { items, nextCursor: rows.length > limit ? Buffer.from(JSON.stringify({ offset: offset + limit })).toString('base64') : null };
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
    await this.db.query(`DELETE FROM h1_resources WHERE ${setKey}`, [...this.scope, id]);
    return { deleted: true };
  }
}
