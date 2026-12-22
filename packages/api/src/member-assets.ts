import type { DashboardRecord } from './dashboard-model.js';
import type { JsonObject } from './mapping.js';
import type { SqlConnection } from './metadata-db.js';
import { insertResource, object, type MetadataKind, type Scope } from './metadata-resources.js';
import { decryptMetadataSecret, encryptMetadataSecret } from './metadata-secrets.js';
import { retainGeneration } from './retained-generations.js';
import { storedMaterialization } from './stored-tables.js';

// Only resource keys follow a move. Principal IDs, policies, grants and historical
// actors can name the same user and must never be substituted.
function retargetBindings(kind: string, body: JsonObject, from: string, to: string): void {
  const references = kind === 'metric' ? [body.dataset] : kind === 'dataset' ? body.sources
    : kind === 'job' ? body.references : body.datasets;
  if (Array.isArray(references)) for (const value of references) {
    const ref = object(value);
    if (ref.ownerId === from) ref.ownerId = to;
  }
  if (kind === 'dashboard' && body.published) {
    for (const version of (body.published as DashboardRecord).versions) {
      if (version.bindingOwnerId === from && Object.values(version.datasetBindings).some(b => b.kind === 'prepared-dataset')) {
        version.bindingOwnerId = to;
      }
    }
  }
}

/** Called under the tenant lock. A link's source FK is immediate, so create
 * the new keys and their canonical links before deleting the old keys. The
 * deferred target FK lets dependencies move together in any order. */
export async function moveOwnedResources(c: SqlConnection, scope: Scope, from: string, to: string, encryptionKey: string): Promise<number> {
  const owner = [scope.tenantId, scope.namespaceId, from];
  const owned = 'tenant_id = ? AND namespace_id = ? AND owner_id = ?';
  const keys = await c.query(`SELECT kind, resource_id, version FROM h1_resources WHERE ${owned}`, owner);
  if (!keys.length) return 0;
  for (const row of keys) {
    const kind = row.kind as MetadataKind, id = String(row.resource_id);
    // Read one body at a time. A single encrypted upload can be large.
    const [resource] = await c.query(`SELECT body FROM h1_resources WHERE ${owned} AND kind = ? AND resource_id = ?`, [...owner, kind, id]);
    let body = object(JSON.parse(String(resource!.body)));
    if (kind === 'secret') {
      // Owner ID is authenticated as part of the metadata envelope.
      const value = decryptMetadataSecret(String(body.ciphertext), encryptionKey, scope, { kind, id, ownerId: from });
      body = encryptMetadataSecret(value, encryptionKey, scope, { kind, id, ownerId: to });
    } else if (kind === 'prepared-dataset') {
      // Stored files belong to the old owner. Keep their charge until cleanup
      // and require a refresh under the new owner's access rules.
      if (body.materialization !== undefined) {
        const { generation, bytes } = storedMaterialization(body.materialization);
        await retainGeneration(c, scope, from, id, generation, bytes);
        delete body.materialization;
      }
      delete body.storedReservationBytes;
    }
    await insertResource(c, scope, { kind, id, ownerId: to }, body, Number(row.version) + 1);
  }
  // Shared resources store explicit owner-qualified keys as well as SQL links.
  const incoming = await c.query(`SELECT r.kind, r.resource_id, r.body FROM h1_resources r
    WHERE r.tenant_id = ? AND r.namespace_id = ? AND r.owner_id = '' AND EXISTS (
      SELECT 1 FROM h1_links l WHERE l.tenant_id = r.tenant_id AND l.namespace_id = r.namespace_id
      AND l.kind = r.kind AND l.owner_id = r.owner_id AND l.resource_id = r.resource_id AND l.target_owner = ?)`, owner);
  for (const row of incoming) {
    const body = object(JSON.parse(String(row.body)));
    retargetBindings(String(row.kind), body, from, to);
    await c.query(`UPDATE h1_resources SET body = ?, version = version + 1
      WHERE tenant_id = ? AND namespace_id = ? AND owner_id = '' AND kind = ? AND resource_id = ?`,
    [JSON.stringify(body), scope.tenantId, scope.namespaceId, String(row.kind), String(row.resource_id)]);
  }
  await c.query(`UPDATE h1_links SET target_owner = ? WHERE tenant_id = ? AND namespace_id = ? AND owner_id = '' AND target_owner = ?`, [to, ...owner]);
  await c.query(`DELETE FROM h1_resources WHERE ${owned}`, owner);
  return keys.length;
}
