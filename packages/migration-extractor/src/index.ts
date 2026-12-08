import { createHash } from 'node:crypto';
import { MIGRATION_VERSION, MIGRATION_PRODUCER, MIGRATION_LIMITS, diffExtraction, parseExtractionManifest, parseBundleJson, ZIP_LIMITS,
  type QsBundle, type QsBundleMember, type ExtractionAsset, type ExtractionManifest } from '@opensight/bundle-parser';
import { assembleResource, constructInventory, referencedAssets, normalizeSdkValue, object, text, type AssetKind } from './resources.js';
import { serializePrettyCapped, SERIALIZE_BYTE_LIMIT } from './serialize.js';
export { assertNoCredentials, normalizeSdkValue } from './resources.js';
export { writeExtraction, readPrevious } from './files.js';
export { serializePrettyCapped, SERIALIZE_BYTE_LIMIT } from './serialize.js';
export interface QuickSightReader {
  list(kind: Exclude<AssetKind, 'datasource'>, nextToken?: string): Promise<unknown>;
  describe(kind: AssetKind, id: string): Promise<unknown>;
}
export interface ExtractionOptions {
  accountId: string;
  region: string;
  /** Omitted means all inventory; selected analyses also include their dependencies. */
  selection?: { kind: Exclude<AssetKind, 'datasource'>; id: string }[];
  previous?: unknown;
  generatedAt?: string;
}
export interface ExtractionResult { bundle: QsBundle; manifest: ExtractionManifest }
const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
export function canonical(value: unknown): string {
  // Defense in depth (#404): a Date that reaches the digest without SDK
  // normalization must hash as the ISO string the file writer emits, never
  // as the empty object its key enumeration would produce.
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  // Code-unit order is deterministic across customer locales and ICU versions.
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
/** The bundle file is written as `JSON.stringify(bundle, null, 2) + '\n'`
 * (see files.ts) and the JSON reader enforces ZIP_LIMITS.memberBytes on that
 * exact representation, so the running budget below accounts in written
 * bytes: envelope + each member's pretty serialization indented four spaces
 * + the `,\n` member separators + the trailing newline. */
const WRITTEN_OPEN = '{\n  "members": [\n', WRITTEN_CLOSE = '\n  ]\n}';
const WRITTEN_ENVELOPE_BYTES = Buffer.byteLength(WRITTEN_OPEN) + Buffer.byteLength(WRITTEN_CLOSE) + 1;
export function memberWrittenBytes(member: QsBundleMember): number {
  const serialized = serializePrettyCapped(member, Number.POSITIVE_INFINITY);
  return Buffer.byteLength(serialized) + 4 * serialized.split('\n').length;
}
/** A member's written bytes measured through the byte-capped serializer
 * (#438): the cap is charged in written bytes — the serializer's per-line
 * charge accounts for the four-space envelope indentation as it goes — so
 * serialization stops at the cap instead of materializing a member that
 * already proves the bundle cannot fit. */
function memberWrittenBytesCapped(member: QsBundleMember, capBytes: number): number {
  let serialized: string;
  try { serialized = serializePrettyCapped(member, capBytes, 4); }
  catch (error) { if (error instanceof Error && error.message === SERIALIZE_BYTE_LIMIT) throw new Error('EXTRACTION_OUTPUT_LIMIT'); throw error; }
  return Buffer.byteLength(serialized) + 4 * serialized.split('\n').length;
}
export function bundleWrittenBytes(members: readonly QsBundleMember[]): number {
  if (!members.length) return Buffer.byteLength(JSON.stringify({ members: [] }, null, 2) + '\n');
  let total = WRITTEN_ENVELOPE_BYTES;
  members.forEach((member, i) => { total += memberWrittenBytes(member) + (i ? 2 : 0); });
  return total;
}
const ids = { analysis: 'AnalysisId', dashboard: 'DashboardId', dataset: 'DataSetId' } as const;
const lists = { analysis: 'AnalysisSummaryList', dashboard: 'DashboardSummaryList', dataset: 'DataSetSummaries' } as const;
export const assetExportFallback = Object.freeze({ available: false, code: 'ASSET_EXPORT_FALLBACK_MANUAL', requires: ['customer S3', 'customer-run asset export'], executesAwsCalls: false });
export async function extractQuickSight(reader: QuickSightReader, options: ExtractionOptions): Promise<ExtractionResult> {
  if (!/^\d{12}$/.test(options.accountId) || !/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(options.region)) throw new Error('EXTRACTION_CONFIGURATION_INVALID');
  const previous = options.previous === undefined ? undefined : parseExtractionManifest(options.previous);
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(generatedAt) || !Number.isFinite(Date.parse(generatedAt))) throw new Error('EXTRACTION_CONFIGURATION_INVALID');
  const inventory: { kind: AssetKind; id: string }[] = [];
  const seenInventory = new Set<string>();
  for (const kind of ['analysis', 'dashboard', 'dataset'] as const) {
    let nextToken: string | undefined;
    const tokens = new Set<string>();
    do {
      let raw: unknown;
      try { raw = await reader.list(kind, nextToken); } catch { throw new Error('EXTRACTION_LIST_FAILED'); }
      // Normalize the envelope apart from the row array, and each row only
      // when the loop reaches it (#438): an unselected run stops at the
      // first proven overflow row without normalizing — or failing on —
      // the rest of the page.
      let envelope: Record<string, unknown>, rows: unknown;
      try {
        const rawObject = object(raw);
        rows = rawObject[lists[kind]];
        const rest = { ...rawObject }; delete rest[lists[kind]];
        envelope = object(normalizeSdkValue(rest));
      } catch { throw new Error('EXTRACTION_LIST_FAILED'); }
      if (typeof envelope.Status === 'number' && envelope.Status >= 400 || !Array.isArray(rows)) throw new Error('EXTRACTION_LIST_INVALID');
      for (const rawRow of rows as unknown[]) {
        let row: Record<string, unknown>;
        try { row = object(normalizeSdkValue(rawRow)); } catch { throw new Error('EXTRACTION_LIST_FAILED'); }
        const id = text(row[ids[kind]]);
        if (!/^[A-Za-z0-9_-]{1,512}$/.test(id)) throw new Error('EXTRACTION_ID_INVALID');
        const key = `${kind}/${id}`;
        if (seenInventory.has(key)) throw new Error('EXTRACTION_DUPLICATE_ASSET');
        seenInventory.add(key); inventory.push({ kind, id });
        // No member limit for a selected run (#403): inventory is
        // discoverability, not the extraction. The member limit applies
        // below to the selected assets and their dependencies (visited), so
        // a small selection succeeds in an account whose full inventory
        // exceeds the limit. With no selection every inventoried asset is
        // extracted, so the first row past the limit already proves the
        // overflow — stop there (#438) instead of retaining every remaining
        // page of every kind before rejecting.
        if (options.selection === undefined && inventory.length > ZIP_LIMITS.members) throw new Error('EXTRACTION_ASSET_LIMIT');
      }
      const token = envelope.NextToken;
      if (token !== undefined && (typeof token !== 'string' || !token || tokens.has(token) || tokens.size >= 1000)) throw new Error('EXTRACTION_PAGINATION_INVALID');
      nextToken = token as string | undefined;
      if (nextToken) tokens.add(nextToken);
    } while (nextToken);
  }
  // (The unselected overflow already threw inside the inventory loop above,
  // at the first proven row, before any Describe call is spent on it.)
  if (options.selection?.some(s => !seenInventory.has(`${s.kind}/${s.id}`))) throw new Error('EXTRACTION_SELECTION_NOT_FOUND');
  // Membership in the selection and in the pending queue is a set lookup
  // (#438), never a scan per inventory item or per dependency.
  const selectedKeys = options.selection ? new Set(options.selection.map(s => `${s.kind}/${s.id}`)) : undefined;
  const pending = inventory.filter(a => selectedKeys === undefined || selectedKeys.has(`${a.kind}/${a.id}`));
  pending.sort((a, b) => `${a.kind}/${a.id}`.localeCompare(`${b.kind}/${b.id}`));
  const pendingKeys = new Set(pending.map(a => `${a.kind}/${a.id}`));
  const bundle: QsBundle = { members: [] }, assets: ExtractionAsset[] = [], visited = new Set<string>();
  // Running total of the bytes the bundle file will occupy, in the written
  // representation (see bundleWrittenBytes). Starts at the envelope size so
  // each member is admitted only if the file stays within the reader limit.
  let writtenBytes = WRITTEN_ENVELOPE_BYTES;
  for (let i = 0; i < pending.length; i++) {
    const { kind, id } = pending[i]!, identity = `${kind}/${id}`;
    if (visited.has(identity)) continue;
    if (visited.size >= ZIP_LIMITS.members) throw new Error('EXTRACTION_ASSET_LIMIT');
    visited.add(identity);
    const key = hash(`${options.accountId}\0${options.region}\0${identity}`);
    let response: unknown;
    try { response = await reader.describe(kind, id); }
    catch { assets.push({ key, resourceType: kind, state: 'failed-closed', code: 'DESCRIBE_FAILED', bytes: 0, constructs: {} }); continue; }
    let prepared: { member: QsBundleMember; written: number; body: string; bytes: number; constructs: Record<string, number>; dependencies: { kind: AssetKind; id: string }[] } | undefined;
    try {
      const resource = assembleResource(kind, id, response);
      // Resolve dependency IDs only from exact same-account/region ARNs. Never
      // use a foreign ARN to expand the customer's granted extraction scope.
      const dependencies: { kind: AssetKind; id: string }[] = [];
      for (const ref of referencedAssets(resource)) {
        const arn = /^arn:(aws(?:-us-gov|-cn)?):quicksight:([^:]+):(\d{12}):(dataset|datasource)\/([A-Za-z0-9_-]{1,512})$/.exec(ref.arn);
        if (!arn || arn[2] !== options.region || arn[3] !== options.accountId || arn[4] !== ref.kind) throw new Error('DEFINITION_INVALID');
        dependencies.push({ kind: ref.kind, id: arn[5]! });
      }
      const member: QsBundleMember = { path: `${kind}/${id}.json`, resource };
      // Measure before canonicalizing (#438): the byte-capped measurement
      // is the cheapest proof that a member cannot fit, and it must land
      // before any other full serialization of the resource.
      const written = memberWrittenBytesCapped(member, ZIP_LIMITS.memberBytes);
      const body = canonical(resource), bytes = Buffer.byteLength(body);
      // An asset that alone exceeds the written-bundle limit can never be
      // represented; that is an output limit, not an invalid definition.
      if (bytes > ZIP_LIMITS.memberBytes) throw new Error('EXTRACTION_OUTPUT_LIMIT');
      prepared = { member, written, body, bytes, constructs: constructInventory(resource), dependencies };
    } catch (error) {
      if (error instanceof Error && error.message === 'EXTRACTION_OUTPUT_LIMIT') throw error;
      assets.push({ key, resourceType: kind, state: 'failed-closed', code: error instanceof Error && error.message === 'CREDENTIAL_MATERIAL_REFUSED' ? 'CREDENTIAL_MATERIAL_REFUSED' : 'DEFINITION_INVALID', bytes: 0, constructs: {} });
    }
    if (!prepared) continue;
    // Outside the failed-closed catch on purpose (#403): a bundle that cannot
    // be written within the reader's limit aborts the extraction with a named
    // error instead of silently omitting the assets that no longer fit. The
    // member's written size was already measured through the byte-capped
    // serializer when it was prepared (#438).
    const projected = writtenBytes + prepared.written + (bundle.members.length ? 2 : 0);
    if (projected > ZIP_LIMITS.memberBytes) throw new Error('EXTRACTION_OUTPUT_LIMIT');
    writtenBytes = projected;
    bundle.members.push(prepared.member);
    assets.push({ key, resourceType: kind, state: 'extracted', digest: hash(prepared.body), bytes: prepared.bytes, constructs: prepared.constructs });
    for (const dependency of prepared.dependencies) {
      const dependencyKey = `${dependency.kind}/${dependency.id}`;
      if (!pendingKeys.has(dependencyKey)) { pendingKeys.add(dependencyKey); pending.push(dependency); }
    }
  }
  bundle.members.sort((a, b) => a.path.localeCompare(b.path));
  assets.sort((a, b) => a.key.localeCompare(b.key));
  // The importer applies the same JSON size/path/shape boundary, checked here
  // against the representation that will be written. A wholly failed
  // extraction still writes an empty bundle plus an honest manifest. The
  // budget above already proved the bundle fits, so the capped serializer
  // (#438) cannot trip here — it only keeps this validation from being a
  // second uncapped serialization.
  if (bundle.members.length) parseBundleJson(Buffer.from(serializePrettyCapped(bundle, ZIP_LIMITS.memberBytes) + '\n'));
  return { bundle, manifest: { schemaVersion: MIGRATION_VERSION, producer: MIGRATION_PRODUCER, artifact: 'extraction-manifest',
    generatedAt, assets, knownLimits: MIGRATION_LIMITS, diff: diffExtraction(assets, previous) } };
}
