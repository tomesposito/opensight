import { MetadataError } from './metadata-db.js';
import type { QueryTiming } from './query.js';

interface QueryKey {
  surface: 'visual' | 'dashboard';
  assetId: string;
  visualId?: string;
  datasetId?: string;
}

/** Best-effort only. Take scope from the authenticated context, and never
 * copy the query body, result rows or principal into the watch. */
export function recordQuery(watch: QueryWatch | undefined, identity: { namespaceId: string }, key: QueryKey, timing: QueryTiming): void {
  try {
    watch?.record(identity.namespaceId, { ...key, elapsedMs: timing.elapsedMs, queueMs: timing.queueMs });
  } catch { /* A failed observation must not change the query result. */ }
}

interface Observation extends QueryKey, QueryTiming {
  scope: string;
  recordedAt: number;
}
interface Totals extends QueryKey {
  count: number;
  elapsed: number;
  queued: number;
  maxElapsedMs: number;
  maxQueueMs: number;
  lastSeenAt: number;
  firstCount: number;
  firstElapsed: number;
}

function summarize({ elapsed, queued, firstCount, firstElapsed, ...group }: Totals) {
  const secondCount = group.count - firstCount;
  const deltaMs = firstCount && secondCount
    ? (elapsed - firstElapsed) / secondCount - firstElapsed / firstCount : null;
  return {
    ...group, avgElapsedMs: elapsed / group.count, avgQueueMs: queued / group.count,
    trend: deltaMs === null ? null : { deltaMs, direction: deltaMs > 0 ? 'rising' : deltaMs < 0 ? 'falling' : 'flat' } as const,
  };
}

const validId = (value: string) => typeof value === 'string' && value.trim().length > 0;

/** Process-local, in insertion order. The two indexes share at most 20,000
 * observations, at most 2,000 per authenticated namespace. Eviction removes
 * empty namespaces too. Only a watch read groups and ranks observations. */
export class QueryWatch {
  private readonly all = new Set<Observation>();
  private readonly tenants = new Map<string, Set<Observation>>();

  constructor(private readonly clock: () => number = Date.now) {}

  record(scope: string, { surface, assetId, visualId, datasetId, elapsedMs, queueMs }: QueryKey & QueryTiming): void {
    const recordedAt = this.clock();
    if (!validId(scope) || !validId(assetId) || (surface !== 'visual' && surface !== 'dashboard')
      || (visualId !== undefined && !validId(visualId)) || (datasetId !== undefined && !validId(datasetId))
      || ![elapsedMs, queueMs, recordedAt].every(n => Number.isFinite(n) && n >= 0)) {
      throw new MetadataError('QUERY_WATCH_INVALID_OBSERVATION', 400);
    }
    const sample = { scope, surface, assetId, visualId, datasetId, elapsedMs, queueMs, recordedAt };
    let tenant = this.tenants.get(scope);
    if (!tenant) this.tenants.set(scope, tenant = new Set());
    tenant.add(sample);
    this.all.add(sample);
    if (tenant.size > 2_000) this.evict(tenant.values().next().value!);
    if (this.all.size > 20_000) this.evict(this.all.values().next().value!);
  }

  private evict(sample: Observation): void {
    this.all.delete(sample);
    const tenant = this.tenants.get(sample.scope)!;
    tenant.delete(sample);
    if (!tenant.size) this.tenants.delete(sample.scope);
  }

  /** A later workspace can reuse a deleted namespace ID. */
  clear(scope: string): void {
    for (const sample of this.tenants.get(scope) ?? []) this.all.delete(sample);
    this.tenants.delete(scope);
  }

  watch(scope: string, { windowMs, limit = 20, now = this.clock() }: { windowMs: number; limit?: number; now?: number }) {
    if (!Number.isFinite(windowMs) || windowMs <= 0 || !Number.isFinite(now) || !Number.isSafeInteger(limit) || limit < 1) {
      throw new MetadataError('QUERY_WATCH_INVALID_PARAMETERS', 400);
    }
    const start = now - windowMs, midpoint = now - windowMs / 2;
    const groups = new Map<string, Totals>();
    for (const { surface, assetId, visualId, datasetId, elapsedMs, queueMs, recordedAt } of this.tenants.get(scope) ?? []) {
      if (recordedAt < start || recordedAt > now) continue;
      const key = JSON.stringify([surface, assetId, visualId, datasetId]);
      let group = groups.get(key);
      if (!group) {
        group = {
          surface, assetId, ...(visualId && { visualId }), ...(datasetId && { datasetId }),
          count: 0, elapsed: 0, queued: 0, maxElapsedMs: 0, maxQueueMs: 0, lastSeenAt: recordedAt,
          firstCount: 0, firstElapsed: 0,
        };
        groups.set(key, group);
      }
      group.count++;
      group.elapsed += elapsedMs;
      group.queued += queueMs;
      group.maxElapsedMs = Math.max(group.maxElapsedMs, elapsedMs);
      group.maxQueueMs = Math.max(group.maxQueueMs, queueMs);
      group.lastSeenAt = Math.max(group.lastSeenAt, recordedAt);
      if (recordedAt < midpoint) { group.firstCount++; group.firstElapsed += elapsedMs; }
    }
    const rows = Array.from(groups.values(), summarize), size = Math.min(limit, 100);
    return {
      slowest: [...rows].sort((a, b) => b.maxElapsedMs - a.maxElapsedMs || b.avgElapsedMs - a.avgElapsedMs).slice(0, size),
      mostFrequent: rows.sort((a, b) => b.count - a.count || b.avgElapsedMs - a.avgElapsedMs).slice(0, size),
    };
  }
}
