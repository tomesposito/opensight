import { digest } from './release-manifest.mjs';
import { marketingFiles } from './frontend-policy.mjs';
import { unpack } from './extract-frontend.mjs';

// The demo always travels with its application. Marketing has no authority over it.
export const siteFiles = Object.freeze(marketingFiles.filter(name => !name.startsWith('marketing/demo/')));
const sha = /^[a-f0-9]{40}$/, hash = /^[a-f0-9]{64}$/;
const archiveName = 'marketing.tar.gz';

export function validateMarketing(m) {
  if (m?.kind !== 'marketing' || m.version !== 1 || !sha.test(m.source) || !sha.test(m.base) ||
      m.base === m.source || m.workflow !== '.github/workflows/ci.yml' || m.ref !== 'refs/heads/master' ||
      !/^[1-9][0-9]*$/.test(m.runId) || !/^[\w.-]+\/[\w.-]+$/.test(m.repository) ||
      Object.keys(m.artifacts ?? {}).join() !== archiveName || !hash.test(m.artifacts[archiveName]) ||
      Object.keys(m.files ?? {}).length !== siteFiles.length || siteFiles.some(n => !hash.test(m.files[n]))) {
    throw Error('MARKETING_MANIFEST_INVALID');
  }
  return m;
}

export function siteArchive(m, bytes) {
  validateMarketing(m);
  if (digest(bytes) !== m.artifacts[archiveName]) throw Error('MARKETING_ARCHIVE_DIGEST');
  const files = unpack(bytes);
  if (files.size !== siteFiles.length || siteFiles.some(n => !files.get(n)?.length ||
      files.get(n).length > 16 * 1024 * 1024 || digest(files.get(n)) !== m.files[n])) {
    throw Error('MARKETING_ARCHIVE_CONTENT');
  }
  return files;
}

export function marketingChanges(m, current) {
  validateMarketing(m);
  if (!hash.test(current?.id) || !sha.test(current.source) || current.marketing?.source !== m.base ||
      !hash.test(current.marketing.manifest) || !hash.test(current.compatibility) ||
      !hash.test(current.files?.['index.html']) || marketingFiles.some(k => !hash.test(current.files[k])) ||
      Object.keys(current.files).filter(k => k.startsWith('marketing/')).length !== marketingFiles.length) {
    throw Error('MARKETING_PREDECESSOR_REQUIRED');
  }
  const changes = siteFiles.filter(n => m.files[n] !== current.files[n]);
  if (changes.includes('marketing/404.html')) throw Error('MARKETING_EDGE_ROLLOUT_REQUIRED');
  if (!changes.length) throw Error('MARKETING_UNCHANGED');
  return changes.sort((a,b) => Number(a.endsWith('.html')) - Number(b.endsWith('.html')));
}

export function checkMarketingApproval(approval, m, selected, configuration, current, now = Date.now()) {
  marketingChanges(m, current);
  if (approval?.kind !== 'marketing' || approval.version !== 1 || approval.source !== m.source ||
      approval.manifest !== selected || !hash.test(selected) || approval.current !== current.id ||
      approval.configuration !== configuration || !Number.isSafeInteger(approval.expiresAt) ||
      approval.expiresAt <= now || approval.expiresAt > now + 4 * 3600000) throw Error('RELEASE_APPROVAL_REQUIRED');
}
