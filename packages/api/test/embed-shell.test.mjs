import test from 'node:test';
import assert from 'node:assert/strict';
import { EMBED_SHELL_VERSIONS, currentEmbedShellVersion, resolveEmbedShellVersion, embedShellTemplateKind } from '../dist/embed-shell.js';

const versions = [{ version: '2', status: 'current' }, { version: '1', status: 'supported' }];
const unsupported = { code: 'EMBED_SHELL_VERSION_UNSUPPORTED', status: 422 };

test('#510 the production shell is current and can be pinned explicitly', () => {
  assert.deepEqual(EMBED_SHELL_VERSIONS, [{ version: '1', status: 'current' }]);
  assert.equal(currentEmbedShellVersion(), '1');
  assert.equal(resolveEmbedShellVersion(undefined), '1');
  assert.equal(resolveEmbedShellVersion('1'), '1');
});

test('#510 shell pins must be well formed and match a registered version exactly', () => {
  const valid = 'V1._-' + 'a'.repeat(27);
  const registry = [{ version: valid, status: 'current' }];
  assert.equal(resolveEmbedShellVersion(valid, registry), valid);
  assert.throws(() => resolveEmbedShellVersion(valid.toLowerCase(), registry), unsupported);
  assert.throws(() => resolveEmbedShellVersion('does-not-exist'), unsupported);
  for (const pin of [null, 1, ['1'], {}, '', '.1', '_1', '-1', '1/2', '1 ', valid + 'a']) {
    // Even a registry entry cannot make a malformed pin valid.
    assert.throws(() => resolveEmbedShellVersion(pin, [...registry, { version: pin, status: 'supported' }]), unsupported);
  }
});

test('#510 unpinned shells follow current while pins work only until retirement', () => {
  assert.equal(currentEmbedShellVersion(versions.toReversed()), '2');
  assert.equal(resolveEmbedShellVersion(undefined, versions), '2');
  assert.equal(resolveEmbedShellVersion('1', versions), '1');
  assert.throws(() => resolveEmbedShellVersion('1', versions.slice(0, 1)), unsupported);
});

test('#510 fixed and full-app template selection requires a supported shell version', () => {
  const app = { landingRoute: '/dashboards' };
  for (const { version } of versions) {
    assert.equal(embedShellTemplateKind(version, app, versions), 'full-app');
    assert.equal(embedShellTemplateKind(version, undefined, versions), 'fixed');
  }
  assert.throws(() => embedShellTemplateKind('unknown', app), unsupported);
  assert.throws(() => embedShellTemplateKind(undefined, undefined), unsupported);
});
