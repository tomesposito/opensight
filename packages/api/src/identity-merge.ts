import { randomUUID } from 'node:crypto';
import { cancelJob, scoped, scopeArgs } from './job-schema.js';
import { moveOwnedResources } from './member-assets.js';
import { MetadataError, type SqlConnection, type SqlRow } from './metadata-db.js';
import { appendMetadataEvent } from './metadata-outbox.js';
import { insertLinks, object, resourceLinks, type MetadataKind, type Scope } from './metadata-resources.js';
import { hasErasureTable } from './tenant-erasure.js';
import { appendOperatorAudit, OPERATOR_ACTOR } from './operator-audit.js';

/** With the tenant and h2_control locked, preserve invitation IDs, including
 * onboarding references and the original delivery address on legacy rows. */
export async function moveMembership(c: SqlConnection, member: SqlRow, survivor: string, oldEmail: string, collision = false): Promise<void> {
  const retired = String(member.subject), tenantId = String(member.tenant_id);
  // Jobs, runs and deliveries reference the local user key immediately.
  // Keep that parent in place. Park invitations on an uncredentialed parent
  // in this tenant only until the membership has its new subject.
  const staging = collision ? survivor : randomUUID();
  if (!collision) {
    await c.query("INSERT INTO h2_identities (subject,email,status) VALUES (?,?,'invited')", [staging, `${staging}@link.invalid`]);
    await c.query(`INSERT INTO h2_memberships (subject,tenant_id,namespace_id,user_id,status)
      VALUES (?,?,?,?,'invited')`, [staging, tenantId, String(member.namespace_id), randomUUID()]);
  }
  await c.query(`UPDATE h2_invitations SET subject = ?, invited_email = COALESCE(invited_email, ?)
    WHERE subject = ? AND tenant_id = ?`, [staging, oldEmail, retired, tenantId]);
  if (collision) {
    await c.query('DELETE FROM h2_memberships WHERE subject = ? AND tenant_id = ?', [retired, tenantId]);
  } else {
    await c.query('UPDATE h2_memberships SET subject = ? WHERE subject = ? AND tenant_id = ?', [survivor, retired, tenantId]);
    await c.query('UPDATE h2_invitations SET subject = ? WHERE subject = ? AND tenant_id = ?', [survivor, staging, tenantId]);
    await c.query('DELETE FROM h2_memberships WHERE subject = ? AND tenant_id = ?', [staging, tenantId]);
    await c.query('DELETE FROM h2_identities WHERE subject = ?', [staging]);
  }
}

/** A local user can also be the target of links from shared resources.
 * Remove only that principal, never grant their permissions to the survivor.
 * Empty access lists stay explicit, since omitting them can allow everyone. */
async function retireUserLinks(c: SqlConnection, scope: Scope, from: string, to: string): Promise<boolean> {
  const local = [scope.tenantId, scope.namespaceId];
  const references = await c.query(`DELETE FROM h1_links WHERE tenant_id = ? AND namespace_id = ?
    AND target_kind = 'user' AND target_owner = '' AND target_id = ? RETURNING kind, owner_id, resource_id`, [...local, from]);
  const keep = (value: unknown) => {
    const principal = object(value);
    return principal.type !== 'user' || principal.id !== from;
  };
  const keepGrant = (grant: unknown) => keep(object(grant).principal);
  const predicate = 'tenant_id = ? AND namespace_id = ? AND kind = ? AND owner_id = ? AND resource_id = ?';
  let policyChanged = false;
  for (const row of references) {
    const kind = row.kind as MetadataKind, id = String(row.resource_id), ownerId = String(row.owner_id);
    // Metric authors, legacy inviters and disabled job migration records
    // are historical evidence. Leave their original identifiers in place.
    if (kind === 'metric' || kind === 'invitation' || kind === 'job') continue;
    const args = [...local, kind, ownerId, id];
    const [record] = await c.query(`SELECT body FROM h1_resources WHERE ${predicate}`, args);
    const body = object(JSON.parse(String(record!.body)));
    if (kind === 'prep-template') {
      // Template version numbers and actors belong to the edit history.
      if (body.owner !== from) continue;
      body.owner = to;
      object(body.source).ownerId = to;
      await c.query(`UPDATE h1_resources SET body = ? WHERE ${predicate}`, [JSON.stringify(body), ...args]);
      await c.query(`INSERT INTO h1_links VALUES (?,?,?,?,?,'user','',?) ON CONFLICT DO NOTHING`, [...args, to]);
      continue;
    }
    if (kind === 'group') {
      body.userIds = (body.userIds as string[]).filter(userId => userId !== from);
    } else if (kind === 'folder' || kind === 'analysis' || kind === 'dashboard') {
      if (Array.isArray(body.grants)) body.grants = body.grants.filter(keepGrant);
      if (body.inputGrants !== undefined) {
        const inputs = object(body.inputGrants);
        for (const [version, grants] of Object.entries(inputs)) inputs[version] = (grants as unknown[]).filter(keepGrant);
      }
    } else if (kind === 'policy' || kind === 'source') {
      policyChanged = true;
      const policy = kind === 'source' ? object(body.policy) : body;
      // Retain rowLevel and protectedColumns even when their last rule goes away.
      for (const field of ['rowRules', 'columnGrants']) {
        const rules = policy[field];
        if (Array.isArray(rules)) policy[field] = rules.filter(value => {
          const rule = object(value), principals = (rule.principals as unknown[]).filter(keep);
          rule.principals = principals;
          return principals.length > 0;
        });
      }
    } else throw new MetadataError('METADATA_REFERENCE_INVALID');
    const key = { kind, id, ...(ownerId ? { ownerId } : {}) };
    // A dashboard input grant can also have been the last link to a source.
    await c.query(`DELETE FROM h1_links WHERE ${predicate}`, args);
    await c.query(`UPDATE h1_resources SET body = ?, version = version + 1 WHERE ${predicate}`, [JSON.stringify(body), ...args]);
    await insertLinks(c, scope, key, resourceLinks(key, body));
  }
  return policyChanged;
}

/** Retain schedule definitions, but never execute the old owner's work
 * under a different local profile. Completed runs and recipients stay intact. */
async function retireJobAccess(c: SqlConnection, scope: Scope, from: string, to: string, now: string): Promise<void> {
  const local = scopeArgs(scope);
  const jobs = await c.query(`UPDATE h7_jobs SET owner_id = ?, stopped = 1, next_run = NULL, version = version + 1
    WHERE ${scoped} AND owner_id = ? RETURNING job_id`, [to, ...local, from]);
  for (const job of jobs) await cancelJob(c, scope, String(job.job_id), 'JOB_OWNER_REMOVED', now);
  // An administrator may have started another member's job. Cancel only
  // that run, leaving the other member's schedule alone.
  const runs = await c.query(`UPDATE h7_occurrences SET state = 'cancelled', error_code = 'JOB_PRINCIPAL_UNAVAILABLE', finished_at = ?
    WHERE ${scoped} AND initiated_by = ? AND state IN ('queued','running','delivering') RETURNING occurrence_id`, [now, ...local, from]);
  for (const run of runs) {
    await c.query(`UPDATE h7_deliveries SET state = 'cancelled', error_code = 'JOB_PRINCIPAL_UNAVAILABLE', message = NULL
      WHERE ${scoped} AND occurrence_id = ? AND state IN ('pending','sending')`, [...local, String(run.occurrence_id)]);
  }
  const deliveries = await c.query(`UPDATE h7_deliveries SET state = 'cancelled', error_code = 'JOB_RECIPIENT_REMOVED', message = NULL
    WHERE ${scoped} AND recipient_id = ? AND state IN ('pending','sending') RETURNING occurrence_id`, [...local, from]);
  for (const row of deliveries) {
    await c.query(`UPDATE h7_occurrences SET state = 'failed', error_code = 'JOB_RECIPIENT_REMOVED', finished_at = ?
      WHERE ${scoped} AND occurrence_id = ? AND state = 'delivering'
      AND NOT EXISTS (SELECT 1 FROM h7_deliveries WHERE ${scoped} AND occurrence_id = ? AND state IN ('pending','sending'))`,
    [now, ...local, String(row.occurrence_id), ...local, String(row.occurrence_id)]);
  }
}

async function transferAssets(c: SqlConnection, member: SqlRow, survivor: string, encryptionKey: string, now: number): Promise<void> {
  const tenantId = String(member.tenant_id), namespaceId = String(member.namespace_id);
  const fromUserId = String(member.user_id), toUserId = String(member.kept_user);
  if (member.kept_namespace !== namespaceId) throw new MetadataError('AUTHENTICATION_FAILED', 401);
  const scope = { tenantId, namespaceId };
  const moved = await moveOwnedResources(c, scope, fromUserId, toUserId, encryptionKey);
  await retireJobAccess(c, scope, fromUserId, toUserId, new Date(now).toISOString());
  const policyDelta = await retireUserLinks(c, scope, fromUserId, toUserId) ? 1 : 0;
  const [revision] = await c.query(`UPDATE h1_revisions SET "authorization" = "authorization" + 1, policy = policy + ?
    WHERE tenant_id = ? AND namespace_id = ? RETURNING "authorization", policy`, [policyDelta, tenantId, namespaceId]);
  // Carry only the survivor's previously current sessions over this one bump.
  // Never restore authority lost to an earlier change, logout or removal.
  await c.query(`UPDATE h2_sessions SET authorization_revision = authorization_revision + 1, policy_revision = policy_revision + ?
    WHERE subject = ? AND tenant_id = ? AND namespace_id = ? AND user_id = ? AND revoked = 0
      AND authorization_revision = ? AND policy_revision = ?`,
  [policyDelta, survivor, tenantId, namespaceId, toUserId, Number(revision!.authorization) - 1, Number(revision!.policy) - policyDelta]);
  await appendMetadataEvent(c, scope, 'membership.assets-transferred');
  await appendOperatorAudit(c, { actor: toUserId, action: 'identity.merge-assets-transferred', tenantId,
    subject: fromUserId, detail: { fromUserId, toUserId, moved } }, now);
  await c.query(`DELETE FROM h1_resources WHERE tenant_id = ? AND namespace_id = ? AND kind = 'user'
    AND owner_id = '' AND resource_id = ?`, [tenantId, namespaceId, fromUserId]);
}

/** Embedded grants bind a local user, not the subject. A transferred
 * profile must not resurrect an old grant once its hold is released. */
async function revokeEmbeds(c: SqlConnection, member: SqlRow): Promise<void> {
  const grants = await c.query(`SELECT session_id, issuer_id, grant_body FROM h6_sessions
    WHERE tenant_id = ? AND namespace_id = ? AND revoked = 0`, [member.tenant_id!, member.namespace_id!]);
  for (const grant of grants) {
    if (grant.issuer_id === member.user_id || object(JSON.parse(String(grant.grant_body))).userId === member.user_id) {
      await c.query('UPDATE h6_sessions SET revoked = 1, credential_hash = NULL WHERE session_id = ?', [grant.session_id!]);
    }
  }
}

/** Called under the tenant and address locks after both proofs or an
 * authenticated operator decision. Both paths share the same transaction. */
export async function mergeIdentities(c: SqlConnection, person: SqlRow, duplicate: SqlRow, locked: Set<string>,
  encryptionKey: string, now: number, operatorReason?: string): Promise<string> {
  const survivor = String(person.subject), retired = String(duplicate.subject);
  const members = await c.query(`SELECT m.*, kept.user_id AS kept_user, kept.namespace_id AS kept_namespace
    FROM h2_memberships m LEFT JOIN h2_memberships kept ON kept.tenant_id = m.tenant_id AND kept.subject = ?
    WHERE m.subject = ? ORDER BY m.tenant_id`, [survivor, retired]);
  // An invitation could have committed between discovering the lock set and
  // taking h2_control. Never move a membership outside the locked set.
  if (members.some(m => !locked.has(String(m.tenant_id)))) throw new MetadataError('AUTHENTICATION_FAILED', 401);

  // Deletion revokes every family and delegation. Refresh rows and MCP
  // tokens cascade with their respective parents on both database engines.
  await c.query('DELETE FROM h2_sessions WHERE subject = ?', [retired]);
  await c.query('DELETE FROM h2_login_selections WHERE subject = ?', [retired]);
  await c.query('DELETE FROM h2_mcp_grants WHERE subject = ?', [retired]);
  const operator = operatorReason !== undefined;
  if (operator) {
    await c.query('DELETE FROM h2_login_selections WHERE subject = ?', [survivor]);
    await c.query('UPDATE h2_identities SET reset_id = ? WHERE subject = ?', [randomUUID(), survivor]);
  }
  const embeds = operator && await hasErasureTable(c, 'h6_sessions');
  for (const member of members) {
    if (embeds) await revokeEmbeds(c, member);
    const collision = member.kept_user !== null;
    if (collision) await transferAssets(c, member, survivor, encryptionKey, now);
    await moveMembership(c, member, survivor, String(duplicate.email), collision);
    if (operator && !collision) {
      await c.query('UPDATE h2_memberships SET reset_pending = 1 WHERE subject = ? AND tenant_id = ?', [survivor, member.tenant_id!]);
    }
  }

  await c.query('DELETE FROM h2_identity_aliases WHERE subject = ? AND alias_email = ?', [retired, String(person.email)]);
  await c.query('UPDATE h2_identity_aliases SET subject = ? WHERE subject = ?', [survivor, retired]);
  await c.query('DELETE FROM h2_identities WHERE subject = ?', [retired]);
  if (String(duplicate.email).toLowerCase() !== String(person.email).toLowerCase()) {
    await c.query(`INSERT INTO h2_identity_aliases (alias_email, subject) SELECT ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM h2_identity_aliases WHERE alias_email = ? AND subject = ?)`,
    [String(duplicate.email), survivor, String(duplicate.email), survivor]);
  }

  const mergeId = randomUUID(), actor = operator ? OPERATOR_ACTOR : survivor;
  await c.query(`INSERT INTO h2_identity_merges (merge_id, surviving_subject, retired_subject, actor, reason, created_at)
    VALUES (?,?,?,?,?,?)`, [mergeId, survivor, retired, actor, operatorReason ?? null, now]);
  await appendOperatorAudit(c, { actor, action: 'identity.merged', subject: survivor, detail: { mergeId } }, now);
  return mergeId;
}
