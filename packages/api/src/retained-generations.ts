import type { SqlConnection } from './metadata-db.js';
import type { Scope } from './metadata-resources.js';

export async function retainGeneration(c: SqlConnection, scope: Scope, ownerId: string, id: string, generation: string, bytes: number): Promise<void> {
  await c.query(`INSERT INTO h1_retained_generations (tenant_id, namespace_id, owner_id, resource_id, generation, bytes)
    VALUES (?,?,?,?,?,?) ON CONFLICT (tenant_id, namespace_id, owner_id, resource_id, generation) DO NOTHING`,
    [scope.tenantId, scope.namespaceId, ownerId, id, generation, bytes]);
}
