import type { SecurityGroup } from './security.js';
import { fail } from './validation.js';

interface GroupNode { group: SecurityGroup; remaining: number; parents: GroupNode[] }

/** Validate the entire graph, including components unreachable from the caller.
 * Process leaves first so each child is resolved before any of its parents. */
export function validateGroupGraph(groups: readonly SecurityGroup[]) {
  const path = '$.security.groups.groupIds';
  const nodes = new Map<string, GroupNode>();
  for (const group of groups) {
    const key = `${group.namespaceId}/${group.id}`;
    if (nodes.has(key)) fail('INVALID_SECURITY_POLICY', '$.security.groups', 'duplicate group');
    nodes.set(key, { group, remaining: group.groupIds?.length ?? 0, parents: [] });
  }
  const ordered: GroupNode[] = [];
  for (const node of nodes.values()) {
    const { group, remaining } = node;
    if (!remaining) { ordered.push(node); continue; }
    if (new Set(group.groupIds).size !== remaining) fail('INVALID_SECURITY_POLICY', path, 'duplicate child group');
    for (const id of group.groupIds!) {
      const child = nodes.get(`${group.namespaceId}/${id}`);
      if (!child) fail('UNKNOWN_PRINCIPAL', path, 'child group does not resolve in this namespace');
      child.parents.push(node);
    }
  }
  for (const child of ordered) {
    for (const parent of child.parents) if (--parent.remaining === 0) ordered.push(parent);
  }
  if (ordered.length !== groups.length) fail('GROUP_MEMBERSHIP_CYCLE', path, 'group membership cycle');
  return {
    groupsForUser({ namespaceId, userId }: { namespaceId: string; userId: string }): ReadonlySet<string> {
      const memberships = new Set<string>();
      for (const { group } of ordered) {
        if (group.namespaceId !== namespaceId) continue;
        if (group.userIds.includes(userId) || group.groupIds?.some(id => memberships.has(id))) memberships.add(group.id);
      }
      return memberships;
    },
    // Dashboard input grants check every recipient. Walk parents first to
    // collect descendants without expanding a diamond into duplicate paths.
    usersInGroup(namespaceId: string, groupId: string): ReadonlySet<string> | undefined {
      if (!nodes.has(`${namespaceId}/${groupId}`)) return undefined;
      const included = new Set([groupId]), users = new Set<string>();
      for (let i = ordered.length - 1; i >= 0; i--) {
        const { group } = ordered[i]!;
        if (group.namespaceId !== namespaceId || !included.has(group.id)) continue;
        for (const id of group.userIds) users.add(id);
        for (const id of group.groupIds ?? []) included.add(id);
      }
      return users;
    }
  };
}
