import { digest } from './release-manifest.mjs';
import { frontendMetadata } from './frontend-policy.mjs';
import { checkMarketingApproval, marketingChanges } from './marketing-release.mjs';
import { verifySites } from './site-smoke.mjs';

export async function verifyMarketing(origins, files, changes, request = fetch) {
  await verifySites(origins, files, request);
  for (const name of changes) {
    const path = name.slice('marketing/'.length).replace(/(^|\/)index\.html$/, '$1');
    const response = await request(origins.marketingOrigin + '/' + path,
      { redirect: 'manual', signal: AbortSignal.timeout(15000) });
    const type = frontendMetadata(name).ContentType.split(';')[0];
    if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0] !== type ||
        digest(Buffer.from(await response.arrayBuffer())) !== files[name]) throw Error('MARKETING_PUBLIC_MISMATCH');
  }
}

// Called only under the operation lock. This interface deliberately has no runtime controls.
export async function promoteMarketing({ manifest, selected, configuration, current, content }, io) {
  let writing = false, committing = false;
  let changes;
  const authorize = () => {
    io.assertBase();
    checkMarketingApproval(io.approval(), manifest, selected, configuration, current);
  };
  const checked = (name, bytes, hash) => {
    if (!bytes || digest(bytes) !== hash) throw Error('MARKETING_FILE_DRIFT');
    return bytes;
  };
  try {
    authorize();
    changes = marketingChanges(manifest, current);
    const files = { ...current.files, ...manifest.files };
    for (const name of changes) {
      checked(name, content.get(name), files[name]);
      const prior = checked(name, io.read(name), current.files[name]);
      io.backup(name, prior);
      checked(name, io.restore(name), current.files[name]);
    }
    authorize();
    io.phase('publishing-marketing');
    writing = true;
    io.publish(changes, files, name => content.get(name));
    io.phase('verifying-marketing');
    await io.verify(files, changes);
    authorize();
    const next = { ...current, id: selected, previous: current.id, files, completedAt: Date.now(),
      marketing: { source: manifest.source, manifest: selected } };
    io.record(next);
    io.phase('committing-marketing');
    // A lost response after the conditional pointer write is not permission to roll back.
    committing = true;
    io.commit(next);
    io.finish('complete');
    return next;
  } catch (error) {
    if (committing) throw Error('MARKETING_COMMIT_RECONCILIATION_REQUIRED');
    if (writing) {
      try {
        io.assertBase();
        io.phase('restoring-marketing');
        io.publish(changes, current.files, name => checked(name, io.restore(name), current.files[name]));
        await io.verify(current.files, changes);
      } catch {
        throw Error('MARKETING_RECOVERY_REQUIRED');
      }
    }
    io.finish('rolled-back');
    throw error;
  }
}
