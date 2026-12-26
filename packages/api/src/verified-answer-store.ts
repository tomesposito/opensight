import { randomUUID } from 'node:crypto';
import { MetadataError, missing } from './metadata-db.js';
import { identifier } from './metadata-resources.js';
import { maxVerifiedAnswers, verifiedAnswerInput, type VerifiedAnswer } from './verified-answer-model.js';

/** A single dataset's ordered draft inside a scoped metadata or local security transaction. */
export class VerifiedAnswerStore {
  constructor(private readonly entries: VerifiedAnswer[], private readonly datasetId: string, private readonly userId: string,
    private readonly now: () => number = Date.now) {}

  all() { return structuredClone(this.entries); }
  list({ offset, limit }: { offset: number; limit: number }) {
    const items = structuredClone(this.entries.slice(offset, offset + limit));
    return { items, nextCursor: offset + items.length < this.entries.length
      ? Buffer.from(JSON.stringify({ offset: offset + items.length })).toString('base64') : null };
  }
  get(id: string, version?: number) {
    identifier(id);
    const entry = this.entries.find(item => item.id === id) ?? missing();
    if (version !== undefined && version !== entry.version) throw new MetadataError('VERIFIED_ANSWER_VERSION_CONFLICT', 409);
    return { ...entry };
  }
  create(raw: unknown) {
    if (this.entries.length >= maxVerifiedAnswers) throw new MetadataError('VERIFIED_ANSWER_LIMIT', 409);
    const at = new Date(this.now()).toISOString();
    const entry = { ...verifiedAnswerInput(raw), id: randomUUID(), version: 1, datasetId: this.datasetId,
      owner: this.userId, createdAt: at, updatedAt: at, lastVerifiedAt: at };
    this.entries.push(entry);
    return { ...entry };
  }
  update(id: string, version: number, raw: unknown) {
    const old = this.get(id, version);
    const at = new Date(Math.max(this.now(), Date.parse(old.updatedAt))).toISOString();
    const entry = { ...old, ...verifiedAnswerInput(raw), version: old.version + 1, updatedAt: at, lastVerifiedAt: at };
    this.entries[this.entries.findIndex(item => item.id === id)] = entry;
    return { ...entry };
  }
  remove(id: string, version: number) {
    this.get(id, version);
    this.entries.splice(this.entries.findIndex(item => item.id === id), 1);
    return { deleted: true };
  }
}
