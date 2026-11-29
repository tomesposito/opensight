import { MetadataError, type Database, type SqlConnection } from './metadata-db.js';
import { identifier, object, type Scope } from './metadata-resources.js';
import { appendMetadataEvent } from './metadata-outbox.js';
import type { HostedUsage } from './hosted-usage.js';

type DatasetParams = [tenantId: string, namespaceId: string, ownerId: string, id: string];
const dataset = 'tenant_id = ? AND namespace_id = ? AND owner_id = ? AND resource_id = ?';
export const storedFileKey = (scope: Scope, ownerId: string, id: string): string =>
  JSON.stringify([scope.tenantId, scope.namespaceId, ownerId, 'prep', id]);

export async function retainGeneration(c: SqlConnection, scope: Scope, ownerId: string, id: string, generation: string, bytes: number): Promise<void> {
  await c.query(`INSERT INTO h1_retained_generations (tenant_id, namespace_id, owner_id, resource_id, generation, bytes)
    VALUES (?,?,?,?,?,?) ON CONFLICT (tenant_id, namespace_id, owner_id, resource_id, generation) DO NOTHING`,
    [scope.tenantId, scope.namespaceId, ownerId, id, generation, bytes]);
}

/** File cleanup can outlive the publishing request, its authorization revision,
 * and even its recipe. Only the local store supplies keys to these callbacks. */
export class RetainedGenerations {
  constructor(private readonly db: Database, private readonly usage: () => HostedUsage | undefined) {}

  private async change(key: string, work: (c: SqlConnection, args: DatasetParams, scope: Scope) => Promise<boolean>): Promise<void> {
    const parts: unknown = JSON.parse(key);
    if (!Array.isArray(parts) || parts.length !== 5 || parts[3] !== 'prep') throw new MetadataError('STORED_FILE_KEY_INVALID', 500);
    const args: DatasetParams = [identifier(parts[0]), identifier(parts[1]), identifier(parts[2]), identifier(parts[4])];
    const scope = { tenantId: args[0], namespaceId: args[1] };
    await this.db.transaction(async c => {
      await c.query('UPDATE h1_tenants SET version = version WHERE tenant_id = ?', [scope.tenantId]);
      const changed = await work(c, args, scope);
      const usage = this.usage();
      if (changed && usage) await appendMetadataEvent(c, scope, `usage.storage.bytes:${await usage.storageBytes(c, scope)}`);
    }, scope);
  }

  async unlinked(key: string, generations: readonly string[]): Promise<void> {
    await this.change(key, async (c, args) => {
      let changed = false;
      for (const generation of generations) {
        const deleted = await c.query(`DELETE FROM h1_retained_generations WHERE ${dataset} AND generation = ? RETURNING generation`, [...args, generation]);
        if (deleted.length) changed = true;
      }
      return changed;
    });
  }

  /** Called inside per-key publish exclusion or at startup. The complete file
   * inventory repairs either side of a crash, even when the journal is gone. */
  async reconciled(key: string, retained: ReadonlyMap<string, number>): Promise<void> {
    await this.change(key, async (c, args, scope) => {
      const rows = await c.query(`SELECT generation, bytes FROM h1_retained_generations WHERE ${dataset}`, args);
      const prior = new Map(rows.map(r => [String(r.generation), Number(r.bytes)]));
      let changed = false;
      for (const [generation, bytes] of prior) {
        if (retained.get(generation) === bytes) continue;
        await c.query(`DELETE FROM h1_retained_generations WHERE ${dataset} AND generation = ?`, [...args, generation]);
        changed = true;
      }
      for (const [generation, bytes] of retained) {
        if (prior.get(generation) === bytes) continue;
        await retainGeneration(c, scope, args[2], args[3], generation, bytes);
        changed = true;
      }
      // Under exclusion no publish is in flight. This releases both abandoned
      // capacity and pre-#361 reservations that represented a deferred file.
      const where = `${dataset} AND kind = 'prepared-dataset'`;
      const row = (await c.query(`SELECT body FROM h1_resources WHERE ${where}`, args))[0];
      if (row) {
        const body = object(JSON.parse(String(row.body)));
        if (Number(body.storedReservationBytes) > 0) {
          body.storedReservationBytes = 0;
          await c.query(`UPDATE h1_resources SET body = ? WHERE ${where}`, [JSON.stringify(body), ...args]);
          changed = true;
        }
      }
      return changed;
    });
  }
}
