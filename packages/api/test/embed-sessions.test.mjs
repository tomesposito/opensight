import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { deflateSync, gunzipSync } from 'node:zlib';
import { sessionFixture, request, parentOrigin } from './embed-session-helpers.mjs';
import { httpStack } from './embed-http-helpers.mjs';
import { dispatchRuntimeRequest } from '../dist/runtime-http-bridge.js';
import { embedOriginAllowed } from '@opensight/embedding-sdk/origins';

function pngChunk(type, bytes) {
  const b = Buffer.alloc(bytes.length + 12); b.writeUInt32BE(bytes.length); b.write(type, 4); bytes.copy(b, 8);
  let n = 0xffffffff;
  for (const byte of b.subarray(4, -4)) { n ^= byte; for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0); }
  b.writeUInt32BE((n ^ 0xffffffff) >>> 0, b.length - 4); return b;
}
/** A near-maximum supported PNG: 512x29 RGBA of incompressible pixels, just
 * under the 64 KiB validatedPng ceiling. */
function largePng() {
  const width = 512, height = 29, stride = width * 4 + 1, pixels = randomBytes(stride * height);
  for (let i = 0; i < pixels.length; i += stride) pixels[i] = 0;
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(pixels)), pngChunk('IEND', Buffer.alloc(0))]).toString('base64');
}

test('#400/#436 shell references only the selected branding assets, served separately, and fits the envelope without gzip', async t => {
  const assets = [{ id: 'logo', kind: 'logo', pngBase64: largePng() }, { id: 'favicon', kind: 'favicon', pngBase64: largePng() },
    ...Array.from({ length: 30 }, (_, i) => ({ id: `asset-${i}`, kind: i % 2 ? 'favicon' : 'logo', pngBase64: largePng() }))];
  const f = await sessionFixture(t, async () => {}, assets);
  // The premise: the tenant's whole registry cannot fit the fixed envelope.
  const registryBytes = [...f.policy.assets.values()].reduce((sum, a) => sum + a.dataUrl.length, 0);
  assert.ok(registryBytes > 2 * 1024 * 1024, `registry is ${registryBytes} chars`);
  // No selection: no assets travel.
  const unbranded = await f.issue();
  assert.deepEqual((await f.sessions.shell(unbranded.sessionId)).assets, {});
  // Select the logo and favicon; the other 30 registered images stay behind.
  const config = { ...f.config, appearance: { ...f.config.appearance, logoAssetId: 'logo', faviconAssetId: 'favicon' } };
  await f.embedding.put(await f.context(), config, 1);
  const issued = await f.issue(), shell = await f.sessions.shell(issued.sessionId);
  assert.deepEqual(Object.keys(shell.assets).sort(), ['favicon', 'logo']);
  // #436: the shell carries per-session asset URLs, never the image bytes —
  // two largest supported assets inlined as base64 overflow the gateway's
  // uncompressed wire bound when gzip is unavailable.
  assert.equal(shell.assets.logo, `/embed/sessions/${issued.sessionId}/assets/logo`);
  assert.equal(shell.assets.favicon, `/embed/sessions/${issued.sessionId}/assets/favicon`);
  assert.ok(JSON.stringify(shell).length < 2 * 1024 * 1024, `shell is ${JSON.stringify(shell).length} chars`);
  // #450: the shell carries the compact origin filter for the payload; the
  // exact list is kept only for the route's CSP header (checked on the wire
  // in runtime-composition.test.mjs).
  assert.equal(embedOriginAllowed(shell.allowedDomainFilter, parentOrigin), true);
  assert.equal(embedOriginAllowed(shell.allowedDomainFilter, 'https://evil.example'), false);
  // The asset route serves the exact validated PNG bytes for a selected
  // asset, and refuses anything not selected for this session's appearance.
  const logoBytes = Buffer.from(f.policy.assets.get('logo').dataUrl.split(',')[1], 'base64');
  assert.deepEqual(await f.sessions.asset(issued.sessionId, 'logo'), logoBytes);
  await assert.rejects(f.sessions.asset(issued.sessionId, 'asset-0'), { code: 'EMBED_ASSET_NOT_FOUND' });
  await assert.rejects(f.sessions.asset(issued.sessionId, 'missing'), { code: 'EMBED_ASSET_NOT_FOUND' });
  // The complete fixed shell — template, headers and both largest supported
  // selected assets referenced by URL — must fit the runtime's serialized
  // envelope with identity encoding: no Accept-Encoding at all (#436).
  const { server } = await httpStack(t, f);
  const identity = await dispatchRuntimeRequest(server, { method: 'GET', path: `/embed/sessions/${issued.sessionId}`,
    headers: { host: new URL(f.hostedConfig.origin).host }, body: Buffer.alloc(0), peer: '127.0.0.1', requestTime: Date.now() }, new AbortController().signal);
  assert.equal(identity.statusCode, 200); assert.equal(identity.headers['content-encoding'], undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(identity)) <= 2 * 1024 * 1024, 'fixed shell must fit the serialized envelope');
  const html = Buffer.from(identity.body, 'base64').toString();
  assert.ok(html.includes(shell.assets.logo)); assert.ok(html.includes(shell.assets.favicon));
  assert.ok(!html.includes(f.policy.assets.get('logo').dataUrl)); assert.ok(!html.includes(f.policy.assets.get('asset-0').dataUrl));
  assert.match(identity.headers['content-security-policy'], /img-src 'self' data:/);
  // The dispatched asset response carries the PNG itself.
  const assetResponse = await dispatchRuntimeRequest(server, { method: 'GET', path: shell.assets.logo,
    headers: { host: new URL(f.hostedConfig.origin).host }, body: Buffer.alloc(0), peer: '127.0.0.1', requestTime: Date.now() }, new AbortController().signal);
  assert.equal(assetResponse.statusCode, 200); assert.equal(assetResponse.headers['content-type'], 'image/png');
  assert.deepEqual(Buffer.from(assetResponse.body, 'base64'), logoBytes);
  // Gzip is still honoured when accepted; an explicit gzip;q=0 does not count.
  const response = await dispatchRuntimeRequest(server, { method: 'GET', path: `/embed/sessions/${issued.sessionId}`,
    headers: { host: new URL(f.hostedConfig.origin).host, 'accept-encoding': 'gzip' }, body: Buffer.alloc(0), peer: '127.0.0.1', requestTime: Date.now() }, new AbortController().signal);
  assert.equal(response.statusCode, 200); assert.equal(response.headers['content-encoding'], 'gzip');
  assert.ok(gunzipSync(Buffer.from(response.body, 'base64')).toString().includes(shell.assets.logo));
  const weighted = await dispatchRuntimeRequest(server, { method: 'GET', path: `/embed/sessions/${issued.sessionId}`,
    headers: { host: new URL(f.hostedConfig.origin).host, 'accept-encoding': 'br, gzip;q=1' }, body: Buffer.alloc(0), peer: '127.0.0.1', requestTime: Date.now() }, new AbortController().signal);
  assert.equal(weighted.statusCode, 200); assert.equal(weighted.headers['content-encoding'], 'gzip');
  // The frame renders the logo and favicon after redemption too, so the
  // asset stays served for the redeemed session's lifetime — and a revoked
  // session serves nothing.
  await f.redeem(issued);
  assert.deepEqual(await f.sessions.asset(issued.sessionId, 'favicon'), Buffer.from(f.policy.assets.get('favicon').dataUrl.split(',')[1], 'base64'));
  await f.sessions.revoke(await f.context(), issued.sessionId);
  await assert.rejects(f.sessions.asset(issued.sessionId, 'logo'), { code: 'EMBED_SESSION_REVOKED' });
});
import { EmbedSessions, activateEmbedKey } from '../dist/embed-sessions.js';
import { SqliteMetadataDatabase } from '../dist/metadata-db.js';
import { digest } from '../dist/auth-crypto.js';

test('#510 registered and anonymous sessions report the resolved shell and store only explicit pins', async t => {
  const f = await sessionFixture(t);
  const virtual = { Namespace: 'virtual', AuthorizedResourceArns: [f.arn('dashboard', 'dashboard')] };
  for (const [subject, anonymous] of [[{}, false], [virtual, true]]) {
    const pinned = await f.issue(request({ ...subject, ShellVersion: '1' }), anonymous);
    const plain = await f.issue(request(subject), anonymous);
    for (const issued of [pinned, plain]) {
      assert.equal(issued.ShellVersion, '1');
      assert.equal((await f.sessions.shell(issued.sessionId)).shellVersion, '1');
      const [row] = await f.db.transaction(c => c.query('SELECT grant_body FROM h6_sessions WHERE session_id = ?', [issued.sessionId]));
      const grant = JSON.parse(row.grant_body);
      assert.equal(grant.shellVersion, issued === pinned ? '1' : undefined);
      assert.equal(grant.request.ShellVersion, grant.shellVersion);
    }
  }
});

test('#510 registered and anonymous issuance reject unknown and malformed shell pins', async t => {
  const f = await sessionFixture(t);
  const anonymous = { Namespace: 'virtual', AuthorizedResourceArns: [f.arn('dashboard', 'dashboard')] };
  const unsupported = { code: 'EMBED_SHELL_VERSION_UNSUPPORTED', status: 422 };
  for (const ShellVersion of ['does-not-exist', '', ' 1', 1, null, ['1']]) {
    await assert.rejects(f.issue(request({ ShellVersion })), unsupported);
    await assert.rejects(f.issue(request({ ...anonymous, ShellVersion }), true), unsupported);
  }
});

test('#510 shell loads and renewals follow current unless the session pins a supported version', async t => {
  const f = await sessionFixture(t), context = await f.context(), original = await f.issue();
  const sessions = new EmbedSessions(f.db, f.metadata, f.policy, f.key, async () => {}, f.clock,
    [{ version: '2', status: 'current' }, { version: '1', status: 'supported' }]);
  const pinned = await sessions.issue(context, request({ ShellVersion: '1' }));
  const plain = await sessions.issue(context, request());
  assert.equal(pinned.ShellVersion, '1');
  assert.equal(plain.ShellVersion, '2');
  assert.equal(original.ShellVersion, '1');
  for (const [issued, version] of [[pinned, '1'], [plain, '2'], [original, '2']]) {
    assert.equal((await sessions.shell(issued.sessionId)).shellVersion, version);
    const renewed = await sessions.renew(context, issued.sessionId);
    assert.equal(renewed.ShellVersion, version);
    assert.equal((await sessions.shell(renewed.sessionId)).shellVersion, version);
  }
});

test('#510 retirement rejects pending and active pinned sessions without falling back to current', async t => {
  const f = await sessionFixture(t), body = request({ ShellVersion: '1' });
  const pending = await f.issue(body), issued = await f.issue(body), active = await f.redeem(issued);
  const sessions = new EmbedSessions(f.db, f.metadata, f.policy, f.key, async () => {}, f.clock,
    [{ version: '2', status: 'current' }]);
  const retired = { code: 'EMBED_SHELL_VERSION_UNSUPPORTED', status: 401 };
  await assert.rejects(sessions.shell(pending.sessionId), retired);
  await assert.rejects(sessions.verify(issued.sessionId, active.credential), retired);
});

test('#510 session checks reject a grant that lost the requested shell pin', async t => {
  const f = await sessionFixture(t, async (_context, grant) => { delete grant.shellVersion; });
  await assert.rejects(f.issue(request({ ShellVersion: '1' })), { code: 'EMBED_SESSION_REVOKED', status: 401 });
});

test('#510 fixed and full-app HTML carry the resolved shell version', async t => {
  const f = await sessionFixture(t), { call } = await httpStack(t, f);
  const fixed = await f.issue(request({ ShellVersion: '1' }));
  const app = await f.issue({ ExperienceConfiguration: { FullApp: { InitialPath: '/dashboards' } } });
  for (const issued of [fixed, app]) {
    const response = await call(new URL(issued.EmbedUrl).pathname);
    assert.equal(response.status, 200);
    const data = JSON.parse(/id="opensight-embed-data">([^<]*)<\/script>/.exec(response.body)[1]);
    assert.equal(data.shellVersion, issued.ShellVersion);
    assert.equal(data.fullApp?.landingRoute, issued === app ? '/dashboards' : undefined);
  }
});

test('#339 fixed and full-app shells receive tenant tokens through the revision-bound appearance', async t => {
  const f = await sessionFixture(t), original = await f.issue();
  const shell = await f.sessions.shell(original.sessionId);
  assert.deepEqual(shell.appearance, f.config.appearance);
  const tokens = { accent: '#225544', chartPaletteSeed: '#ee8866' };
  const config = { ...f.config, appearance: { ...f.config.appearance, tokens } };
  await f.embedding.put(await f.context(), config, 1);
  await assert.rejects(f.sessions.shell(original.sessionId), { code: 'EMBED_SESSION_REVOKED' });
  for (const experience of [{ Dashboard: { InitialDashboardId: 'dashboard' } }, { FullApp: { InitialPath: '/dashboards' } }]) {
    const issued = await f.issue(request({ ExperienceConfiguration: experience }));
    assert.deepEqual((await f.sessions.shell(issued.sessionId)).appearance, config.appearance);
  }
  await assert.rejects(f.issue(request({ appearance: { tokens } })));
});

test('#490 a registered session and its renewal serve only the selected appearance and PNGs', async t => {
  const assets = ['logo', 'favicon', 'atlas-logo', 'atlas-icon'].map(id => ({
    id, kind: id.endsWith('logo') ? 'logo' : 'favicon', pngBase64: largePng(),
  }));
  const f = await sessionFixture(t, undefined, assets);
  const base = { ...f.config.appearance, logoAssetId: 'logo', faviconAssetId: 'favicon' };
  const atlas = { palette: 'plum', font: 'sans', layout: 'compact', productName: 'Atlas', iframeTitle: 'Atlas report',
    logoAssetId: 'atlas-logo', faviconAssetId: 'atlas-icon', tokens: { radius: 0, accent: '#552255' } };
  await f.embedding.put(await f.context(), { ...f.config, appearance: { ...base, presets: [{ name: 'Partner', ...atlas }] } }, 1);
  const plain = await f.issue(), plainShell = await f.sessions.shell(plain.sessionId);
  assert.equal(Object.hasOwn(plain, 'AppearancePreset'), false);
  assert.deepEqual(plainShell.appearance, base);
  assert.deepEqual(Object.keys(plainShell.assets).sort(), ['favicon', 'logo']);
  await assert.rejects(f.sessions.asset(plain.sessionId, 'atlas-logo'), { code: 'EMBED_ASSET_NOT_FOUND', status: 404 });

  const issued = await f.issue(request({ AppearancePreset: 'Partner', Surface: { chrome: { header: 'visible' } } }));
  assert.equal(issued.AppearancePreset, 'Partner');
  assert.equal(issued.Surface.chrome.header, 'visible');
  const shell = await f.sessions.shell(issued.sessionId);
  assert.deepEqual(shell.appearance, atlas);
  assert.deepEqual(shell.assets, { 'atlas-logo': `/embed/sessions/${issued.sessionId}/assets/atlas-logo`,
    'atlas-icon': `/embed/sessions/${issued.sessionId}/assets/atlas-icon` });
  const checkAssets = async () => {
    for (const { id, pngBase64 } of assets) {
      if (id.startsWith('atlas-')) assert.deepEqual(await f.sessions.asset(issued.sessionId, id), Buffer.from(pngBase64, 'base64'));
      else await assert.rejects(f.sessions.asset(issued.sessionId, id), { code: 'EMBED_ASSET_NOT_FOUND', status: 404 });
    }
  };
  await checkAssets();
  await f.redeem(issued);
  await checkAssets();
  const renewed = await f.sessions.renew(await f.context(), issued.sessionId);
  assert.equal(renewed.AppearancePreset, 'Partner');
  assert.deepEqual((await f.sessions.shell(renewed.sessionId)).appearance, atlas);
});

test('#490 anonymous and registered issuance require an exact tenant preset name', async t => {
  const f = await sessionFixture(t), appearance = { ...f.config.appearance, palette: 'teal' };
  const anonymous = { Namespace: 'virtual', AuthorizedResourceArns: [f.arn('dashboard', 'dashboard')] };
  const unknown = { code: 'EMBED_APPEARANCE_PRESET_UNKNOWN', status: 422 };
  await assert.rejects(f.issue(request({ AppearancePreset: 'Partner' })), unknown);
  await f.embedding.put(await f.context(), { ...f.config, appearance: { ...f.config.appearance, presets: [{ name: 'Partner', ...appearance }] } }, 1);
  for (const AppearancePreset of ['partner', 'Unknown', '', 1, null, ['Partner'], { name: 'Partner' }]) {
    await assert.rejects(f.issue(request({ AppearancePreset })), unknown);
    await assert.rejects(f.issue(request({ ...anonymous, AppearancePreset }), true), unknown);
  }
  const issued = await f.issue(request({ ...anonymous, AppearancePreset: 'Partner' }), true);
  assert.equal(issued.AppearancePreset, 'Partner');
  assert.deepEqual((await f.sessions.shell(issued.sessionId)).appearance, appearance);
  const active = await f.redeem(issued);
  assert.equal((await f.sessions.verify(issued.sessionId, active.credential)).session.anonymous, true);
});

test('#490 session checks revoke changed or removed presets independently of configuration revisions', async t => {
  const f = await sessionFixture(t), preset = { ...f.config.appearance, name: 'Partner', tokens: { radius: 8 } };
  const config = { ...f.config, appearance: { ...f.config.appearance, presets: [preset] } };
  await f.embedding.put(await f.context(), config, 1);
  const body = request({ AppearancePreset: 'Partner' }), pending = await f.issue(body), issued = await f.issue(body);
  const active = await f.redeem(issued), plain = await f.issue(), base = { ...f.config.appearance, productName: 'New base' };
  // Bypass the usual PUT revision bump to isolate the snapshot comparison.
  const replace = presets => f.db.transaction(c => c.query('UPDATE h5_embedding_config SET body = ? WHERE tenant_id = ?',
    [JSON.stringify({ ...config, appearance: { ...base, presets } }), f.tenant.tenantId]));
  await replace([{ ...base, name: 'Other' }, preset]);
  assert.deepEqual((await f.sessions.shell(plain.sessionId)).appearance, base);
  assert.deepEqual((await f.sessions.shell(pending.sessionId)).appearance.tokens, { radius: 8 });
  const revoked = { code: 'EMBED_SESSION_REVOKED', status: 401 };
  for (const presets of [[{ ...preset, tokens: { radius: 9 } }], []]) {
    await replace(presets);
    await assert.rejects(f.sessions.shell(pending.sessionId), revoked);
    await assert.rejects(f.redeem(pending), revoked);
    await assert.rejects(f.sessions.verify(issued.sessionId, active.credential), revoked);
    await assert.rejects(f.sessions.asset(issued.sessionId, 'logo'), revoked);
    assert.deepEqual((await f.sessions.shell(plain.sessionId)).appearance, base);
  }
});

async function editStoredGrant(f, id, change) {
  await f.db.transaction(async c => {
    const [row] = await c.query('SELECT grant_body FROM h6_sessions WHERE session_id = ?', [id]);
    const grant = JSON.parse(row.grant_body); change(grant);
    await c.query('UPDATE h6_sessions SET grant_body = ? WHERE session_id = ?', [JSON.stringify(grant), id]);
  });
}

test('H6 scoped five-minute bootstrap, atomic race/replay, memory-only credential and restart', async t => {
  const f = await sessionFixture(t), issued = await f.issue();
  assert.equal(issued.SessionLifetimeInMinutes, 600);
  assert.equal(Date.parse(issued.bootstrapExpiresAt) - f.clock(), 300000);
  const url = new URL(issued.EmbedUrl); assert.equal(url.search, ''); assert.ok(url.hash.startsWith('#bootstrap='));
  const race = await Promise.allSettled([f.redeem(issued), f.redeem(issued)]);
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(race.find(r => r.status === 'rejected').reason.code, 'EMBED_BOOTSTRAP_REPLAY');
  const session = race.find(r => r.status === 'fulfilled').value;
  assert.equal(session.expiresAt - f.clock(), 36000000);
  const reopened = new SqliteMetadataDatabase(f.path); t.after(() => reopened.close());
  const second = new EmbedSessions(reopened, f.metadata, f.policy, f.key, async () => {}, f.clock); await second.initialize();
  assert.equal((await second.verify(issued.sessionId, session.credential)).session.userId, f.identity.userId);
  const records = await f.db.transaction(c => c.query('SELECT * FROM h6_sessions'));
  assert.ok(!JSON.stringify(records).includes(session.credential)); assert.ok(!JSON.stringify(records).includes(url.hash.slice(11)));
  await assert.rejects(second.redeem(issued.sessionId, { bootstrap: url.hash.slice(11), parentOrigin, channelId: randomBytes(24).toString('base64url') }), { code: 'EMBED_BOOTSTRAP_REPLAY' });
  await assert.rejects(f.auth.verify(session.credential), { code: 'AUTHENTICATION_FAILED' });
  await assert.rejects(second.verify(issued.sessionId, url.hash.slice(11)), { code: 'INVALID_EMBED_TOKEN' });
});
test('H6 rejects unknown scope, overlong duration, forged domains and target subjects', async t => {
  const f = await sessionFixture(t);
  for (const minutes of [14, 601, 15.5, '15', null, 0]) await assert.rejects(f.issue(request({ SessionLifetimeInMinutes: minutes })), { code: 'EMBED_SESSION_LIMIT_EXCEEDED' });
  for (const domains of [[], Array(4).fill(parentOrigin), [parentOrigin, parentOrigin], ['https://evil.example'], ['https://*.example'], ['null']]) await assert.rejects(f.issue(request({ AllowedDomains: domains })));
  const runtime = await f.issue(request({ AllowedDomains: ['https://second.example'], SessionLifetimeInMinutes: 15 }));
  await assert.rejects(f.redeem(runtime), { code: 'EMBED_ORIGIN_DENIED' });
  assert.equal((await f.redeem(runtime, { parentOrigin: 'https://second.example' })).expiresAt - f.clock(), 900000);
  for (const body of [request({ groups: ['admin'] }), request({ UserArn: 'urn:opensight:foreign:user/reader' }), request({ UserArn: f.arn('user', 'missing') }),
    request({ ExperienceConfiguration: { Dashboard: { InitialDashboardId: 'dashboard', export: true } } }),
    request({ ExperienceConfiguration: { Dashboard: { InitialDashboardId: 'dashboard' }, QSearchBar: { InitialTopicId: 'topic' } } })]) await assert.rejects(f.issue(body));
  const first = await f.issue(), other = await f.issue();
  await assert.rejects(f.redeem(first, { bootstrap: new URL(other.EmbedUrl).hash.slice(11) }), { code: 'INVALID_EMBED_TOKEN' });
  await assert.rejects(f.sessions.issue({ ...await f.context() }, request()), { code: 'TENANT_CONTEXT_REQUIRED' });
});
test('H6 renewal needs issuer authentication, invalidates the old session and serializes races', async t => {
  const f = await sessionFixture(t), issued = await f.issue(), redeemed = await f.redeem(issued);
  const context = await f.context();
  const race = await Promise.allSettled([f.sessions.renew(context, issued.sessionId), f.sessions.renew(context, issued.sessionId)]);
  assert.equal(race.filter(r => r.status === 'fulfilled').length, 1);
  await assert.rejects(f.sessions.verify(issued.sessionId, redeemed.credential), { code: 'EMBED_SESSION_REVOKED' });
  const next = race.find(r => r.status === 'fulfilled').value, active = await f.redeem(next);
  assert.ok(await f.sessions.verify(next.sessionId, active.credential));
  await f.sessions.revoke(context, next.sessionId);
  await assert.rejects(f.sessions.renew(context, next.sessionId), { code: 'EMBED_SESSION_REVOKED' });
});
test('#338 authenticated issuers use the same SessionTags bounds for every subject', async t => {
  const f = await sessionFixture(t);
  const max = Array.from({ length: 50 }, (_, i) => ({ Key: String(i).padStart(128, 'k'), Value: 'v'.repeat(256) }));
  for (const [subject, anonymous] of [[{}, false], [{ Namespace: 'virtual', AuthorizedResourceArns: [f.arn('dashboard', 'dashboard')] }, true]]) {
    const issue = tags => f.issue(request({ ...subject, SessionTags: tags }), anonymous);
    for (const invalid of [null, {}, [...max, { Key: 'extra', Value: 'v' }], [max[0], max[0]],
      [{ Key: 'k'.repeat(129), Value: 'v' }], [{ Key: 'k', Value: 'v'.repeat(257) }],
      [{ Key: '', Value: 'v' }], [{ Key: 'k', Value: '' }], [{ Key: 'k', Value: 'v\n' }]]) {
      await assert.rejects(issue(invalid), { code: 'EMBED_REQUEST_INVALID' });
    }
    const issued = await issue(max), active = await f.redeem(issued);
    const { session } = await f.sessions.verify(issued.sessionId, active.credential);
    assert.deepEqual(session.tags, Object.fromEntries(max.map(({ Key, Value }) => [Key, Value])));
  }
});
test('H6 bootstrap/session expiry, configuration/policy revisions, suspension and user removal fail closed', async t => {
  for (const change of ['bootstrap', 'expiry', 'configuration', 'policy', 'suspension', 'removal']) {
    const f = await sessionFixture(t), issued = await f.issue(request({ SessionLifetimeInMinutes: 15 }));
    if (change === 'bootstrap') { f.advance(300000); await assert.rejects(f.redeem(issued), { code: 'EMBED_BOOTSTRAP_EXPIRED' }); continue; }
    const r = await f.redeem(issued);
    if (change === 'expiry') f.advance(900000);
    if (change === 'configuration') await f.embedding.put(await f.context(), f.config, 1);
    if (change === 'policy') await f.db.transaction(c => c.query('UPDATE h1_revisions SET policy = policy + 1 WHERE tenant_id = ?', [f.tenant.tenantId]));
    if (change === 'suspension') { const tenant = await f.provisioning.operator.tenant(f.tenant.tenantId); await f.provisioning.transition('suspend', f.tenant.tenantId, 'suspend', tenant.version); }
    if (change === 'removal') await f.provisioning.removeMember(f.tenant.tenantId, f.identity.userId);
    await assert.rejects(f.sessions.verify(issued.sessionId, r.credential));
  }
});
test('H6 shared versioned key retirement revokes bootstrap and active sessions across nodes', async t => {
  const f = await sessionFixture(t), issued = await f.issue(), redeemed = await f.redeem(issued), unspent = await f.issue();
  const key = { id: 'embed-two', secret: randomBytes(32) }; await activateEmbedKey(f.db, key);
  for (const check of [() => f.sessions.verify(issued.sessionId, redeemed.credential), () => f.redeem(unspent), () => f.issue(), () => f.sessions.initialize()]) await assert.rejects(check, { code: 'EMBED_KEY_REVOKED' });
  await assert.rejects(activateEmbedKey(f.db, f.key), { code: 'EMBED_KEY_REUSED' });
  await assert.rejects(activateEmbedKey(f.db, { ...key, secret: randomBytes(32) }), { code: 'EMBED_KEY_REUSED' });
  const next = new EmbedSessions(f.db, f.metadata, f.policy, key, async () => {}, f.clock); await next.initialize();
  assert.ok((await next.issue(await f.context(), request())).EmbedUrl);
});
test('H6 anonymous virtual namespace and tags are scoped; readers cannot delegate or author', async t => {
  const f = await sessionFixture(t), body = request({ Namespace: 'virtual', AuthorizedResourceArns: [f.arn('dashboard', 'dashboard')], SessionTags: [{ Key: 'region', Value: 'east' }] });
  const issued = await f.issue(body, true), redeemed = await f.redeem(issued), session = (await f.sessions.verify(issued.sessionId, redeemed.credential)).session;
  assert.equal(session.virtualNamespace, 'virtual'); assert.equal(session.namespaceId, f.identity.namespaceId); assert.deepEqual(session.tags, { region: 'east' });
  for (const attack of [{ ...body, AuthorizedResourceArns: ['urn:opensight:foreign:dashboard/dashboard'] }, { ...body, SessionTags: [{ Key: 'region', Value: 'east' }, { Key: 'region', Value: 'west' }] }, { ...body, ExperienceConfiguration: { QuickSightConsole: {} } }]) await assert.rejects(f.issue(attack, true));
  await f.metadata.put(await f.context(), { kind: 'user', id: f.identity.userId }, { name: 'Reader', role: 'reader' }, 1);
  await assert.rejects(f.issue(body, true), { code: 'SECURITY_ADMIN_REQUIRED' });
  await assert.rejects(f.issue(request({ ExperienceConfiguration: { QuickSightConsole: {} } })), { code: 'EMBED_AUTHOR_REQUIRED' });
  assert.ok(await f.issue());
});
test('H6 authorization is rechecked after asynchronous asset checks before issuance/redemption', async t => {
  let mutate = async () => {}; const f = await sessionFixture(t, () => mutate());
  mutate = () => f.db.transaction(c => c.query('UPDATE h1_revisions SET policy = policy + 1 WHERE tenant_id = ?', [f.tenant.tenantId]));
  await assert.rejects(f.issue(), { code: 'EMBED_SESSION_REVOKED' });
  mutate = async () => {}; const issued = await f.issue();
  mutate = () => f.db.transaction(c => c.query('UPDATE h1_revisions SET policy = policy + 1 WHERE tenant_id = ?', [f.tenant.tenantId]));
  await assert.rejects(f.redeem(issued), { code: 'EMBED_SESSION_REVOKED' });
});

test('H6 cross-tenant handles and reduced operator origins cannot revoke, renew or redeem', async t => {
  const f = await sessionFixture(t), issued = await f.issue();
  const other = await f.provisioning.provision('other-tenant', { name: 'Other', displayName: 'Other', administrator: { email: 'different@example.test', name: 'Other administrator' } });
  const user = await f.db.transaction(c => c.query("SELECT resource_id FROM h1_resources WHERE tenant_id = ? AND kind = 'user'", [other.tenantId]));
  const foreign = await f.metadata.authenticate(null, async () => ({ namespaceId: other.namespaceId, userId: user[0].resource_id }));
  await assert.rejects(f.sessions.revoke(foreign, issued.sessionId), { code: 'RESOURCE_NOT_FOUND' });
  await assert.rejects(f.sessions.renew(foreign, issued.sessionId), { code: 'RESOURCE_NOT_FOUND' });
  const reduced = new EmbedSessions(f.db, f.metadata, { ...f.policy, tenants: new Map() }, f.key, async () => {}, f.clock);
  await assert.rejects(reduced.redeem(issued.sessionId, { bootstrap: new URL(issued.EmbedUrl).hash.slice(11), parentOrigin, channelId: randomBytes(24).toString('base64url') }), { code: 'EMBED_ORIGIN_DENIED' });
});

test('H6 resolves each session surface within the tenant, experience, feature and member grant', async t => {
  const f = await sessionFixture(t);
  const app = { ExperienceConfiguration: { FullApp: { InitialPath: '/data' } } };
  const hidden = await f.issue({ ...app, Surface: { actions: { authoring: 'hidden' } } });
  const shown = await f.issue({ ...app, Surface: { actions: { authoring: 'visible' } } });
  assert.deepEqual(hidden.Surface, { actions: { authoring: 'hidden' } });
  const bound = (await f.sessions.shell(hidden.sessionId)).surface;
  assert.equal(bound.actions.authoring, 'hidden');
  assert.equal((await f.sessions.shell(shown.sessionId)).surface.actions.authoring, 'visible');
  const active = await f.redeem(hidden);
  assert.equal((await f.sessions.verify(hidden.sessionId, active.credential)).session.surface.actions.authoring, 'hidden');
  const renewed = await f.sessions.renew(await f.context(), hidden.sessionId);
  assert.deepEqual((await f.sessions.shell(renewed.sessionId)).surface, bound);
  for (const Surface of [null, [], { menu: {} }, { actions: [] }, { actions: { authoring: true } },
    { menus: { navigation: 'open' } }, JSON.parse('{"chrome":{"__proto__":"hidden"}}')]) {
    await assert.rejects(f.issue({ ...app, Surface }), { code: 'EMBED_SURFACE_INVALID' });
  }
  for (const Surface of [{ actions: { authoring: 'visible' } }, { actions: { filtering: 'disabled' } }, { menus: { account: 'visible' } }]) {
    await assert.rejects(f.issue(request({ Surface })), { code: 'EMBED_SURFACE_DENIED' });
  }
  const ceiling = { ...f.config.surfaceCeiling, experiences: ['full-app'], actions: [], menus: [], chrome: [] };
  await f.embedding.put(await f.context(), { ...f.config, surfaceCeiling: ceiling }, 1);
  await assert.rejects(f.sessions.shell(shown.sessionId), { code: 'EMBED_SESSION_REVOKED' });
  await assert.rejects(f.issue(), { code: 'EMBED_SURFACE_DENIED' });
  for (const Surface of [{ actions: { authoring: 'visible' } }, { menus: { account: 'disabled' } }, { chrome: { header: 'visible' } }]) {
    await assert.rejects(f.issue({ ...app, Surface }), { code: 'EMBED_SURFACE_DENIED' });
  }
  const narrowed = await f.issue(app);
  assert.equal((await f.sessions.shell(narrowed.sessionId)).surface.chrome.header, 'hidden');
});

test('H6 rechecks the persisted surface and derives defaults for grants issued before #337', async t => {
  const f = await sessionFixture(t), old = await f.issue(), r = await f.redeem(old);
  const legacyVerifier = issued => f.db.transaction(c => c.query('UPDATE h6_sessions SET bootstrap_hash = ? WHERE session_id = ?',
    [digest(new URL(issued.EmbedUrl).hash.slice(11)), issued.sessionId]));
  await legacyVerifier(old);
  await editStoredGrant(f, old.sessionId, grant => { delete grant.surface; });
  assert.equal((await f.sessions.verify(old.sessionId, r.credential)).session.surface.actions.authoring, 'hidden');
  const bound = await f.issue(request({ Surface: { chrome: { header: 'disabled' } } })), active = await f.redeem(bound);
  await legacyVerifier(bound);
  await editStoredGrant(f, bound.sessionId, grant => { grant.surface.chrome.header = 'visible'; });
  await assert.rejects(f.sessions.verify(bound.sessionId, active.credential), { code: 'EMBED_SESSION_REVOKED' });
});

test('#338 the signed grant rejects stored claim changes before redemption, use and renewal', async t => {
  const f = await sessionFixture(t), body = request({ SessionTags: [{ Key: 'account', Value: 'north' }] });
  const pending = await f.issue(body), issued = await f.issue(body), active = await f.redeem(issued);
  const renewed = await f.sessions.renew(await f.context(), issued.sessionId), credential = await f.redeem(renewed);
  assert.deepEqual((await f.sessions.verify(renewed.sessionId, credential.credential)).session.tags, { account: 'north' });
  // These are the two persisted comparisons a pre-338 server makes. It must
  // reject both credentials during a rolling upgrade.
  const [row] = await f.db.transaction(c => c.query('SELECT bootstrap_hash, credential_hash FROM h6_sessions WHERE session_id = ?', [renewed.sessionId]));
  assert.notEqual(row.bootstrap_hash, digest(new URL(renewed.EmbedUrl).hash.slice(11)));
  assert.notEqual(row.credential_hash, digest(credential.credential));
  await assert.rejects(f.sessions.verify(issued.sessionId, active.credential), { code: 'EMBED_SESSION_REVOKED' });
  for (const { sessionId } of [pending, renewed]) {
    await editStoredGrant(f, sessionId, grant => {
      grant.tags.account = 'south';
      grant.request.SessionTags[0].Value = 'south';
    });
    await assert.rejects(f.sessions.shell(sessionId), { code: 'INVALID_EMBED_TOKEN' });
    await assert.rejects(f.sessions.renew(await f.context(), sessionId), { code: 'INVALID_EMBED_TOKEN' });
  }
  await assert.rejects(f.redeem(pending), { code: 'INVALID_EMBED_TOKEN' });
  await assert.rejects(f.sessions.verify(renewed.sessionId, credential.credential), { code: 'INVALID_EMBED_TOKEN' });
});

test('#397 legacy anonymous claimed grants: pending upgrades at redemption, redeemed requires reissuance', async t => {
  const f = await sessionFixture(t);
  const body = request({ Namespace: 'virtual', AuthorizedResourceArns: [f.arn('dashboard', 'dashboard')], SessionTags: [{ Key: 'region', Value: 'east' }] });
  const downgrade = issued => f.db.transaction(c => c.query('UPDATE h6_sessions SET bootstrap_hash = ? WHERE session_id = ?',
    [digest(new URL(issued.EmbedUrl).hash.slice(11)), issued.sessionId]));

  // A pending legacy grant is upgraded when its original bootstrap verifies:
  // redemption succeeds, the stored verifier leaves the legacy format, and
  // the session then verifies with its original claims.
  const pending = await f.issue(body, true);
  await downgrade(pending);
  const active = await f.redeem(pending);
  const [upgraded] = await f.db.transaction(c => c.query('SELECT bootstrap_hash FROM h6_sessions WHERE session_id = ?', [pending.sessionId]));
  assert.match(String(upgraded.bootstrap_hash), /^[A-Za-z0-9_-]{43}:[a-f0-9]{64}$/);
  assert.deepEqual((await f.sessions.verify(pending.sessionId, active.credential)).session.tags, { region: 'east' });
  // After the upgrade the HMAC path guards the stored body.
  await editStoredGrant(f, pending.sessionId, grant => { grant.tags.region = 'west'; });
  await assert.rejects(f.sessions.verify(pending.sessionId, active.credential), { code: 'INVALID_EMBED_TOKEN' });

  // A session redeemed under the legacy format (verifier downgraded after a
  // pre-338 redemption) cannot be used or renewed with altered claims: the
  // backend must reissue it.
  const historical = await f.issue(body, true), spent = await f.redeem(historical);
  await downgrade(historical);
  await editStoredGrant(f, historical.sessionId, grant => {
    grant.tags.region = 'west';
    grant.request.SessionTags[0].Value = 'west';
  });
  await assert.rejects(f.sessions.verify(historical.sessionId, spent.credential), { code: 'INVALID_EMBED_TOKEN' });
  await assert.rejects(f.sessions.renew(await f.context(), historical.sessionId), { code: 'INVALID_EMBED_TOKEN' });
  // A malformed claims field on a legacy row is also a reissuance failure,
  // not a type error.
  await editStoredGrant(f, historical.sessionId, grant => { grant.tags = null; });
  await assert.rejects(f.sessions.verify(historical.sessionId, spent.credential), { code: 'INVALID_EMBED_TOKEN' });

  // Renewal never signs a pending legacy grant's stored claims into a new
  // grant either.
  const unspent = await f.issue(body, true);
  await downgrade(unspent);
  await assert.rejects(f.sessions.renew(await f.context(), unspent.sessionId), { code: 'INVALID_EMBED_TOKEN' });

  // Untagged legacy grants carry no claims to protect and keep working.
  const plain = await f.issue(request({ Namespace: 'virtual', AuthorizedResourceArns: [f.arn('dashboard', 'dashboard')] }), true);
  const plainActive = await f.redeem(plain);
  await downgrade(plain);
  assert.deepEqual((await f.sessions.verify(plain.sessionId, plainActive.credential)).session.tags, {});
});

test('#427 renewal rejects legacy registered grants with missing claims or no original claims', async t => {
  const f = await sessionFixture(t);
  const claimed = await f.issue(request({ SessionTags: [{ Key: 'account', Value: 'north' }] }));
  const untagged = await f.issue();
  await editStoredGrant(f, claimed.sessionId, grant => {
    grant.tags = {};
    delete grant.request.SessionTags;
  });
  for (const issued of [claimed, untagged]) {
    const bootstrap = new URL(issued.EmbedUrl).hash.slice(11);
    await f.db.transaction(c => c.query('UPDATE h6_sessions SET bootstrap_hash = ? WHERE session_id = ?',
      [digest(bootstrap), issued.sessionId]));
    await assert.rejects(f.sessions.renew(await f.context(), issued.sessionId), { code: 'INVALID_EMBED_TOKEN', status: 401 });
  }
});

test('#398/#427 all new grants use signed verifiers after the staged rollout', async t => {
  const f = await sessionFixture(t);
  const stored = id => f.db.transaction(async c => (await c.query('SELECT bootstrap_hash, credential_hash FROM h6_sessions WHERE session_id = ?', [id]))[0]);
  async function assertSignedVerifier(issued) {
    const { bootstrap_hash } = await stored(issued.sessionId);
    assert.match(bootstrap_hash, /^[A-Za-z0-9_-]{43}:[a-f0-9]{64}$/);
    assert.notEqual(bootstrap_hash, digest(new URL(issued.EmbedUrl).hash.slice(11)));
  }

  // Untagged sessions keep the bare credential hash after redemption.
  for (const [issued, anonymous] of [
    [await f.issue(), false],
    [await f.issue(request({ Namespace: 'virtual', AuthorizedResourceArns: [f.arn('dashboard', 'dashboard')] }), true), true],
  ]) {
    await assertSignedVerifier(issued);
    const active = await f.redeem(issued);
    assert.equal((await stored(issued.sessionId)).credential_hash, digest(active.credential));
    assert.equal((await f.sessions.verify(issued.sessionId, active.credential)).session.anonymous, anonymous);
    const renewed = await f.sessions.renew(await f.context(), issued.sessionId);
    await assertSignedVerifier(renewed);
  }

  // Registered sessions with SessionTags keep their salted credential hash,
  // including when the issuer supplies an explicitly empty array.
  for (const [issued, anonymous] of [
    [await f.issue(request({ SessionTags: [{ Key: 'account', Value: 'north' }] })), false],
    [await f.issue(request({ SessionTags: [] })), false],
    [await f.issue(request({ Namespace: 'virtual', AuthorizedResourceArns: [f.arn('dashboard', 'dashboard')], SessionTags: [{ Key: 'region', Value: 'east' }] }), true), true],
  ]) {
    await assertSignedVerifier(issued);
    const active = await f.redeem(issued);
    if (!anonymous) assert.notEqual((await stored(issued.sessionId)).credential_hash, digest(active.credential));
    assert.ok(await f.sessions.verify(issued.sessionId, active.credential));
  }
});
