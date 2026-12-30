import type { Database } from './metadata-db.js';

interface Collision {
  email: string;
  identities: { subject: string; tenantIds: string[] }[];
}

/** Operator inventory only. Count primary rows before joining memberships so
 * multi-workspace people count once and even unassigned imports are visible. */
export async function identityCollisions(database: Database): Promise<Collision[]> {
  const rows = await database.transaction(c => c.query(`WITH collisions AS (
    SELECT lower(email) AS address FROM h2_identities GROUP BY lower(email) HAVING COUNT(*) > 1
  )
  SELECT d.address, i.subject, m.tenant_id FROM collisions d
    JOIN h2_identities i ON lower(i.email) = d.address
    LEFT JOIN h2_memberships m ON m.subject = i.subject
    ORDER BY d.address, i.subject, m.tenant_id`));
  const report: Collision[] = [];
  for (const row of rows) {
    if (report.at(-1)?.email !== row.address) report.push({ email: String(row.address), identities: [] });
    const people = report.at(-1)!.identities;
    if (people.at(-1)?.subject !== row.subject) people.push({ subject: String(row.subject), tenantIds: [] });
    if (row.tenant_id !== null) people.at(-1)!.tenantIds.push(String(row.tenant_id));
  }
  return report;
}
