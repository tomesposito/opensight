import { randomBytes } from 'node:crypto';
import { digest } from './auth-crypto.js';
import type { EmbedInteractionState } from './embed-interactions.js';
import type { EmbedSession } from './embed-sessions.js';
import { MetadataError, missing, type SqlConnection, type SqlRow } from './metadata-db.js';

export async function initializeReaderBookmarks(c: SqlConnection): Promise<void> {
  await c.query(`CREATE TABLE IF NOT EXISTS h6_reader_bookmarks (
    bookmark_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, namespace_id TEXT NOT NULL,
    subject_key TEXT NOT NULL, asset_key TEXT NOT NULL, name TEXT NOT NULL, state_json TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE (tenant_id, namespace_id, subject_key, asset_key, name),
    FOREIGN KEY (tenant_id, namespace_id) REFERENCES h1_namespaces(tenant_id, namespace_id))`);
}

const scope = 'tenant_id = ? AND namespace_id = ? AND subject_key = ? AND asset_key = ?';
const fields = 'bookmark_id, name, created_at, updated_at';
function metadata(row: SqlRow) {
  return { id: String(row.bookmark_id), name: String(row.name), createdAt: String(row.created_at), updatedAt: String(row.updated_at) };
}

/** Operator connection, scoped only by a verified grant. Hash canonical tuples
 * to keep tag values out of the index and bound even the largest visual key. */
export class ReaderBookmarks {
  private readonly keys: string[];
  constructor(private readonly c: SqlConnection, session: EmbedSession) {
    const { experience: e, anonymous, virtualNamespace, tags, userId } = session;
    if (e.kind !== 'dashboard' && e.kind !== 'visual' || e.kind === 'visual' && (!e.sheetId || !e.visualId))
      throw new MetadataError('EMBED_SCOPE_DENIED', 403);
    if (anonymous ? !virtualNamespace : !userId) throw new MetadataError('EMBED_SUBJECT_UNRESOLVED', 403);
    const subject = anonymous ? ['anonymous', virtualNamespace, Object.keys(tags).sort().map(k => [k, tags[k]])] : ['registered', userId];
    const asset = e.kind === 'dashboard' ? [e.kind, e.dashboardId] : [e.kind, e.dashboardId, e.sheetId, e.visualId];
    this.keys = [session.tenantId, session.namespaceId, digest(JSON.stringify(subject)), digest(JSON.stringify(asset))];
  }

  async list() {
    const rows = await this.c.query(`SELECT ${fields} FROM h6_reader_bookmarks WHERE ${scope} ORDER BY created_at, bookmark_id`, this.keys);
    return rows.map(metadata);
  }

  /** The session check holds the tenant row lock through count and insert. */
  async save(name: string, state: EmbedInteractionState, now: number) {
    const existing = await this.list();
    if (existing.some(b => b.name === name)) throw new MetadataError('EMBED_BOOKMARK_NAME_CONFLICT', 409);
    if (existing.length >= 25) throw new MetadataError('EMBED_BOOKMARK_LIMIT_EXCEEDED', 422);
    const id = randomBytes(24).toString('base64url'), timestamp = new Date(now).toISOString();
    await this.c.query(`INSERT INTO h6_reader_bookmarks
      (bookmark_id, tenant_id, namespace_id, subject_key, asset_key, name, state_json, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`, [id, ...this.keys, name, JSON.stringify(state), timestamp, timestamp]);
    return { id, name, createdAt: timestamp, updatedAt: timestamp };
  }

  async get(id: string) {
    const [row] = await this.c.query(`SELECT ${fields}, state_json FROM h6_reader_bookmarks WHERE ${scope} AND bookmark_id = ?`, [...this.keys, id]);
    if (!row) missing();
    return { ...metadata(row), state: JSON.parse(String(row.state_json)) as unknown };
  }

  async delete(id: string) {
    const rows = await this.c.query(`DELETE FROM h6_reader_bookmarks WHERE ${scope} AND bookmark_id = ? RETURNING bookmark_id`, [...this.keys, id]);
    if (!rows.length) missing();
    return { deleted: true };
  }
}
