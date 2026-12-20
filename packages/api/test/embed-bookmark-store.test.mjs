import test from 'node:test';
import assert from 'node:assert/strict';
import { ReaderBookmarks } from '../dist/embed-bookmarks.js';
import { SqliteMetadataDatabase } from '../dist/metadata-db.js';
import { sessionFixture, request } from './embed-session-helpers.mjs';

test('#505 durable scope uses the grant, canonical anonymous tags and the entire visual identity', async t => {
  const f = await sessionFixture(t);
  const open = async tags => {
    const grant = request({ Namespace: 'virtual', AuthorizedResourceArns: [f.arn('dashboard', 'dashboard')],
      SessionTags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })),
      ExperienceConfiguration: { DashboardVisual: { InitialDashboardVisualId: { DashboardId: 'dashboard', SheetId: 'sheet', VisualId: 'total' } } } });
    const { sessionId, credential } = await f.redeem(await f.issue(grant, true));
    return (await f.sessions.verify(sessionId, credential)).session;
  };
  const first = await open({ region: 'east', unit: 'sales' }), state = { parameters: { Minimum: [20] } };
  const saved = await f.db.transaction(c => new ReaderBookmarks(c, first).save('East', state, f.clock()));
  const db = new SqliteMetadataDatabase(f.path); t.after(() => db.close());
  const second = await open({ unit: 'sales', region: 'east' });
  await db.transaction(async c => {
    const store = new ReaderBookmarks(c, second);
    assert.deepEqual(await store.list(), [saved]);
    assert.deepEqual(await store.get(saved.id), { ...saved, state });
    for (const change of [{ tenantId: 'other' }, { namespaceId: 'other' }, { virtualNamespace: 'other' },
      { tags: { region: 'west', unit: 'sales' } }, { anonymous: false },
      { experience: { ...second.experience, sheetId: 'other' } }, { experience: { ...second.experience, visualId: 'other' } },
      { experience: { ...second.experience, dashboardId: 'other' } }, { experience: { kind: 'dashboard', dashboardId: 'dashboard' } }]) {
      const other = new ReaderBookmarks(c, { ...second, ...change });
      assert.deepEqual(await other.list(), []);
      for (const method of ['get', 'delete']) await assert.rejects(other[method](saved.id), { code: 'RESOURCE_NOT_FOUND', status: 404 });
    }
    assert.throws(() => new ReaderBookmarks(c, { ...second, virtualNamespace: undefined }), { code: 'EMBED_SUBJECT_UNRESOLVED' });
    assert.deepEqual(await store.delete(saved.id), { deleted: true });
    assert.deepEqual(await store.list(), []);
  });
});

test('#505 expiry before bookmark commit rolls back the write', async t => {
  const f = await sessionFixture(t);
  const { sessionId, credential, expiresAt } = await f.redeem(await f.issue());
  await assert.rejects(f.sessions.writeBookmarks(sessionId, credential, async store => {
    const saved = await store.save('East', { filters: {} }, f.clock());
    f.advance(expiresAt - f.clock());
    return saved;
  }), { code: 'EMBED_SESSION_EXPIRED' });
  assert.deepEqual(await f.db.transaction(c => c.query('SELECT * FROM h6_reader_bookmarks')), []);
});
