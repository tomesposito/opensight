import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionFixture, request } from './embed-session-helpers.mjs';
import { readerMember, seedEmbedContent, configureInteractions, interactiveDefinition } from './embed-content-helpers.mjs';
import { httpStack } from './embed-http-helpers.mjs';
import { adaptGatewayRequest } from '../dist/runtime-ingress.js';
import { serverlessDataPath } from '../dist/serverless-application.js';
import { event, runtimeEnv } from './runtime-helpers.mjs';

const state = { filters: { 'region-filter': ['east'] }, parameters: { Minimum: [25] } };
const visual = { DashboardVisual: { InitialDashboardVisualId: { DashboardId: 'dashboard', SheetId: 'sheet', VisualId: 'total' } } };
async function fixture(t, withReader = false) {
  const f = await sessionFixture(t), reader = withReader && await readerMember(f);
  const seeded = await seedEmbedContent(f, reader); t.after(() => seeded.budgets.close());
  await configureInteractions(f);
  const { call } = await httpStack(t, f);
  async function open(extra = {}) {
    const { sessionId, credential } = await f.redeem(await f.issue(request(extra), !!extra.Namespace));
    const path = `/api/embed/sessions/${sessionId}`, auth = `Embed ${credential}`;
    const bookmarks = path + '/bookmarks';
    return { sessionId, auth, bookmarks,
      save: (name, selections = state, fields = {}) => call(bookmarks, 'POST', { name, state: selections, ...fields }, auth),
      list: () => call(bookmarks, 'GET', undefined, auth),
      get: id => call(bookmarks + '/' + id, 'GET', undefined, auth),
      remove: id => call(bookmarks + '/' + id, 'DELETE', undefined, auth),
      content: value => call(path + '/content', 'POST', value, auth) };
  }
  return { ...f, reader, open, call };
}
function denied(response, code, status) {
  assert.equal(response.status, status, JSON.stringify(response.body));
  assert.deepEqual(response.body, { errorCode: code });
}
async function isolated(other, id) {
  assert.deepEqual((await other.list()).body, { bookmarks: [] });
  for (const method of ['get', 'remove']) {
    const response = await other[method](id);
    denied(response, 'RESOURCE_NOT_FOUND', 404);
    assert.deepEqual(response.body, (await other[method]('missing')).body);
  }
}

test('#505 delegated reader applies across sessions through /content, with no issuer or cross-asset access', async t => {
  const f = await fixture(t, true);
  const dashboard = await f.metadata.get(await f.context(), { kind: 'dashboard', id: 'dashboard' });
  await f.metadata.put(await f.context(), { kind: 'dashboard', id: 'second' }, { ...dashboard.body, definition: { ...dashboard.body.definition, DashboardId: 'second' } });
  const reader = { UserArn: f.arn('user', f.reader.identity.userId) };
  const first = await f.open(reader), saved = await first.save(' East ');
  assert.equal(saved.status, 200); assert.equal(saved.headers['cache-control'], 'no-store');
  const { id, createdAt } = saved.body;
  assert.ok(Number.isFinite(Date.parse(createdAt)));
  assert.deepEqual(saved.body, { id, name: 'East', createdAt, updatedAt: createdAt });
  await f.sessions.revoke(await f.context(), first.sessionId);
  const next = await f.open(reader);
  assert.deepEqual((await next.list()).body, { bookmarks: [saved.body] });
  const applied = await next.get(id);
  assert.deepEqual(applied.body, { ...saved.body, state });
  assert.equal(applied.headers['cache-control'], 'no-store');
  const view = await next.content(applied.body.state);
  assert.deepEqual(view.body.visuals[0].rows, [{ amount: 30 }]);
  assert.deepEqual(view.body.controls.filters[0].values, ['east']);
  assert.deepEqual(view.body.controls.parameters[0].values, [25]);
  await isolated(await f.open(), id);
  await isolated(await f.open({ ...reader, ExperienceConfiguration: { Dashboard: { InitialDashboardId: 'second' } } }), id);
  const single = await f.open({ ...reader, ExperienceConfiguration: visual });
  await isolated(single, id);
  const other = await single.save('East');
  assert.deepEqual((await single.get(other.body.id)).body.state, state);
  assert.deepEqual((await next.remove(id)).body, { deleted: true });
  await isolated(next, id);
});

test('#505 anonymous bookmarks use the virtual namespace and tags and remain subject to tag security', async t => {
  const f = await fixture(t);
  const open = (region, Namespace = 'virtual') => f.open({ Namespace, AuthorizedResourceArns: [f.arn('dashboard', 'dashboard')], SessionTags: [{ Key: 'region', Value: region }] });
  const first = await open('west'), { id } = (await first.save('Shared selection')).body;
  await isolated(await open('east'), id);
  await isolated(await open('west', 'other'), id);
  await isolated(await f.open(), id);
  const next = await open('west'), applied = await next.get(id);
  assert.deepEqual(applied.body.state, state);
  assert.deepEqual((await next.content(applied.body.state)).body.visuals[0].rows, [{ amount: null }]);
});

test('#505 access checks include the frame credential, experience, revocation and expiry on all routes', async t => {
  const f = await fixture(t), first = await f.open(), expired = await f.open();
  const { id } = (await first.save('East')).body;
  for (const auth of [undefined, 'Bearer synthetic', expired.auth]) denied(await f.call(first.bookmarks, 'GET', undefined, auth), 'INVALID_EMBED_TOKEN', 401);
  const editor = await f.open({ ExperienceConfiguration: { QuickSightConsole: {} } });
  await f.sessions.revoke(await f.context(), first.sessionId);
  await f.db.transaction(c => c.query('UPDATE h6_sessions SET expires_at = 0 WHERE session_id = ?', [expired.sessionId]));
  for (const [session, code, status] of [[first, 'EMBED_SESSION_REVOKED', 401], [expired, 'EMBED_SESSION_EXPIRED', 401], [editor, 'EMBED_SCOPE_DENIED', 403]]) {
    for (const response of [await session.list(), await session.save('New'), await session.get(id), await session.remove(id)]) denied(response, code, status);
  }
  assert.equal((await (await f.open()).get(id)).status, 200);
});

test('#505 revalidates saved bindings, current feature flags and the issued surface on apply', async t => {
  const f = await fixture(t), first = await f.open(), { id } = (await first.save('Both')).body;
  for (const [filtering, parameterControls] of [[true, false], [false, true], [false, false]]) {
    await configureInteractions(f, { filtering, parameterControls });
    denied(await first.get(id), 'EMBED_SESSION_REVOKED', 401);
    const current = await f.open();
    denied(await current.get(id), 'EMBED_FEATURE_DISABLED', 403);
    denied(await current.save('Both again'), 'EMBED_FEATURE_DISABLED', 403);
    if (!filtering && !parameterControls) denied(await current.save('Empty', {}), 'EMBED_FEATURE_DISABLED', 403);
    else {
      const partial = filtering ? { filters: state.filters } : { parameters: state.parameters };
      const saved = await current.save('Partial', partial);
      assert.deepEqual((await current.get(saved.body.id)).body.state, partial);
      assert.equal((await current.remove(saved.body.id)).status, 200);
    }
  }
  await configureInteractions(f);
  const restricted = await f.open({ Surface: { actions: { filtering: 'disabled', parameterControls: 'hidden' } } });
  denied(await restricted.get(id), 'EMBED_FEATURE_DISABLED', 403);
  const definition = interactiveDefinition();
  definition.Definition.FilterGroups[0].Status = 'DISABLED';
  await configureInteractions(f, { definition });
  const changed = await f.open();
  denied(await changed.get(id), 'EMBED_STATE_INVALID', 422);
  assert.equal((await changed.remove(id)).status, 200);
});

test('#505 rejects forged ownership, invalid selections and names, and bounds UTF-8 bytes and concurrent creates', async t => {
  const f = await fixture(t), a = await f.open(), b = await f.open();
  for (const key of ['subject', 'userId', 'tenantId', 'asset', 'tags']) assert.equal((await a.save('East', state, { [key]: 'other' })).status, 400);
  for (const name of [null, '', ' ', 'a'.repeat(41), 'a\nb', '<b>name</b>', 'name\u202e']) denied(await a.save(name), 'EMBED_BOOKMARK_NAME_INVALID', 422);
  for (const invalid of [null, { extra: {} }, { filters: { unknown: ['east'] } }, { parameters: { Minimum: ['25'] } }])
    denied(await a.save('Invalid', invalid), 'EMBED_STATE_INVALID', 422);
  const selections = { filters: { 'region-filter': Array.from({ length: 4 }, (_, i) => i + 'é'.repeat(8000)) } };
  const values = selections.filters['region-filter'];
  values.push('x'.repeat(65536 - Buffer.byteLength(JSON.stringify(selections)) - 3));
  assert.equal(Buffer.byteLength(JSON.stringify(selections)), 65536);
  const saved = await a.save('a'.repeat(40), selections);
  assert.equal(saved.status, 200); assert.deepEqual((await a.get(saved.body.id)).body.state, selections);
  values[4] += 'x';
  denied(await a.save('Large', selections), 'EMBED_BOOKMARK_STATE_TOO_LARGE', 413);
  const duplicates = await Promise.all([a.save('East'), b.save(' East ')]);
  assert.equal(duplicates.filter(r => r.status === 200).length, 1);
  denied(duplicates.find(r => r.status !== 200), 'EMBED_BOOKMARK_NAME_CONFLICT', 409);
  for (let i = 2; i < 24; i++) assert.equal((await a.save('Entry ' + i)).status, 200);
  const race = await Promise.all([a.save('Last'), b.save('Overflow')]);
  denied(race.find(r => r.status !== 200), 'EMBED_BOOKMARK_LIMIT_EXCEEDED', 422);
  assert.equal((await a.list()).body.bookmarks.length, 25);
  await b.remove(saved.body.id);
  assert.equal((await a.save('Replacement')).status, 200);
});

test('#505 serverless ingress admits only the collection and item methods', () => {
  const base = '/api/embed/sessions/id/bookmarks';
  for (const [path, allowed] of [[base, ['GET', 'POST']], [base + '/item', ['GET', 'DELETE']]]) {
    assert.equal(serverlessDataPath(path), true);
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      const adapt = () => adaptGatewayRequest(event(path, method, method === 'POST' ? { name: 'East', state } : undefined), runtimeEnv());
      if (allowed.includes(method)) assert.equal(adapt().method, method);
      else assert.throws(adapt);
    }
  }
  for (const path of [base + '/item/state', '/api' + base, base + '/..']) assert.throws(() => adaptGatewayRequest(event(path), runtimeEnv()));
});
