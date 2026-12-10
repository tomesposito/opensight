import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { dispatchRuntimeRequest } from '../dist/runtime-http-bridge.js';
import { adaptGatewayRequest, applicationEnvelopeBytes } from '../dist/runtime-ingress.js';
import { serverlessDataPath } from '../dist/serverless-application.js';
import { sessionFixture } from './embed-session-helpers.mjs';
import { httpStack } from './embed-http-helpers.mjs';
import { event, payload, runtimeEnv } from './runtime-helpers.mjs';

const dist = new URL('../../web/dist/embed-app-assets/', import.meta.url);
const fullApp = { ExperienceConfiguration: { FullApp: { InitialPath: '/data' } } };

async function rendererFixture(t) {
  const f = await sessionFixture(t);
  await f.embedding.put(await f.context(), { ...f.config, appearance: { ...f.config.appearance, productName: 'Product Studio' } }, 1);
  const { server } = await httpStack(t, f), issued = await f.issue(fullApp);
  const get = path => {
    const input = event(path);
    delete input.headers.authorization;
    const request = adaptGatewayRequest(input, runtimeEnv());
    assert.ok(serverlessDataPath(request.path), path);
    assert.equal(request.headers['accept-encoding'], undefined);
    return dispatchRuntimeRequest(server, request, new AbortController().signal);
  };
  return { ...f, get, issued, shellPath: new URL(issued.EmbedUrl).pathname };
}

function identityBytes(response, type) {
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['content-type'], type + '; charset=utf-8');
  assert.equal(response.headers['content-encoding'], undefined);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.ok(Buffer.byteLength(JSON.stringify(response)) <= applicationEnvelopeBytes);
  const bytes = Buffer.from(response.body, 'base64');
  assert.ok(bytes.length < Math.floor(applicationEnvelopeBytes * 3 / 4));
  return bytes;
}

function entryPath(html) { return /<script\b[^>]*\bsrc="([^"]+)"[^>]*><\/script>/.exec(html)[1]; }
async function expectError(response, status, code) {
  const result = await response;
  assert.equal(result.statusCode, status);
  assert.equal(payload(result).errorCode, code);
}

test('#449 identity gateway serves the branded shell and its complete relative module graph', async t => {
  const f = await rendererFixture(t), response = await f.get(f.shellPath);
  const shell = identityBytes(response, 'text/html'), html = shell.toString();
  const [, nonce, data] = /<script nonce="([^"]+)" type="application\/json" id="opensight-embed-data">([^<]*)<\/script>/.exec(html);
  assert.equal(JSON.parse(data).appearance.productName, 'Product Studio');
  assert.equal(JSON.parse(data).fullApp.landingRoute, '/data');
  assert.equal(response.headers['content-security-policy'], `default-src 'none'; connect-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors https://product.example`);
  assert.equal(html.match(/<script\b/g).length, 2);
  assert.equal(html.match(/ nonce="/g).length, 1);
  assert.doesNotMatch(html, /<style\b|Save analysis/);

  const entry = entryPath(html), style = /<link\b[^>]*rel="stylesheet"[^>]*href="([^"]+)"/.exec(html)[1];
  const paths = new Set([entry, style]), names = [], sizes = [];
  let hasEditor = false;
  for (const path of paths) {
    assert.ok(path.startsWith(f.shellPath + '/assets/'), path);
    const js = path.endsWith('.js');
    const bytes = identityBytes(await f.get(path), js ? 'text/javascript' : 'text/css');
    const name = path.split('/').at(-1);
    assert.ok(bytes.length > 64 && bytes.length <= 1024 * 1024, `${name}: ${bytes.length} bytes`);
    assert.ok(bytes.equals(await fs.readFile(new URL(name, dist))), name);
    names.push(name); sizes.push(bytes.length);
    if (js) {
      const code = bytes.toString();
      hasEditor ||= code.includes('Save analysis');
      for (const [, relative] of code.matchAll(/["'](\.\/[^"'\s]+\.js)["']/g)) paths.add(new URL(relative, new URL(path, f.hostedConfig.origin)).pathname);
    }
  }
  assert.ok(hasEditor, 'the delivered modules include the real editor');
  assert.ok(names.filter(name => name.endsWith('.js')).length > 1);
  assert.deepEqual(names.sort(), JSON.parse(await fs.readFile(new URL('manifest.json', dist), 'utf8')).sort());
  t.diagnostic(`Identity shell ${shell.length} bytes, ${names.length} external assets, largest ${Math.max(...sizes)} bytes`);
});

test('#449 renderer assets require the issuing live FullApp session and an emitted filename', async t => {
  const f = await rendererFixture(t);
  const entry = entryPath(identityBytes(await f.get(f.shellPath), 'text/html').toString());
  const other = await f.issue(fullApp), fixed = await f.issue();
  for (const id of [other.sessionId, fixed.sessionId]) {
    await expectError(f.get(entry.replace(f.issued.sessionId, id)), 404, 'EMBED_ASSET_NOT_FOUND');
  }
  await expectError(f.get(entry.replace(f.issued.sessionId, 'x'.repeat(32))), 401, 'INVALID_EMBED_TOKEN');
  await expectError(f.get(entry.replace(/[^/]+$/, 'unlisted.js')), 404, 'EMBED_ASSET_NOT_FOUND');
  for (const name of ['../manifest.json', '%2e%2e%2fsecret.js', 'manifest.json']) {
    assert.throws(() => adaptGatewayRequest(event(entry.replace(/[^/]+$/, name)), runtimeEnv()));
  }
  await f.redeem(f.issued);
  assert.equal((await f.get(entry)).statusCode, 200);
  await f.db.transaction(c => c.query('UPDATE h6_sessions SET expires_at = 0 WHERE session_id = ?', [f.issued.sessionId]));
  await expectError(f.get(entry), 401, 'EMBED_SESSION_EXPIRED');
  const pending = entryPath(identityBytes(await f.get(new URL(other.EmbedUrl).pathname), 'text/html').toString());
  await f.db.transaction(c => c.query('UPDATE h6_sessions SET bootstrap_expires_at = 0 WHERE session_id = ?', [other.sessionId]));
  await expectError(f.get(pending), 401, 'EMBED_BOOTSTRAP_EXPIRED');
});

test('#449 incomplete renderer builds fail closed for the shell and referenced assets', async t => {
  const f = await rendererFixture(t), entry = entryPath(identityBytes(await f.get(f.shellPath), 'text/html').toString());
  const files = JSON.parse(await fs.readFile(new URL('manifest.json', dist), 'utf8'));
  const chunk = files.find(name => name.endsWith('.js') && !entry.endsWith('/' + name));
  assert.ok(chunk);
  const lstat = fs.lstat;
  let missing;
  const fileCheck = t.mock.method(fs, 'lstat', (path, ...args) => {
    if (path.href === new URL(missing, dist).href) throw Error('missing build output');
    return lstat(path, ...args);
  });
  for (missing of [chunk, 'manifest.json']) {
    await expectError(f.get(f.shellPath), 503, 'EMBED_RENDERER_NOT_BUILT');
    await expectError(f.get(entry.replace(/[^/]+$/, chunk)), 503, 'EMBED_RENDERER_NOT_BUILT');
  }
  // A chunk left on disk by an older build is outside the current manifest.
  fileCheck.mock.restore();
  const readFile = fs.readFile;
  t.mock.method(fs, 'readFile', (path, ...args) => path.href === new URL('manifest.json', dist).href
    ? Promise.resolve(JSON.stringify(files.filter(name => name !== chunk))) : readFile(path, ...args));
  await expectError(f.get(entry.replace(/[^/]+$/, chunk)), 404, 'EMBED_ASSET_NOT_FOUND');
});
