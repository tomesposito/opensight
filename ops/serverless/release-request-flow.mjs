import { randomUUID } from 'node:crypto';
import { requestBody, validateRequest, matchedRun, publicStatus } from './release-request-policy.mjs';
import { checkMarketingApproval, marketingChanges } from './marketing-release.mjs';
import { approveRelease } from './release-safety.mjs';

// Public GitHub records never confer approval. Only independent AWS authority
// and private receipts are consumed by the mutation path.
export async function releaseRequest(action, selection, io) {
  if (action === 'request' || action === 'request-marketing') {
    const marketing = action === 'request-marketing';
    const release = await io.verify(selection, undefined, marketing);
    const d = await io.createRequest(requestBody(release.manifest.source, release.digest, marketing));
    const request = validateRequest(d, io.repository);
    if (Boolean(request.marketing) !== marketing || request.source !== selection || request.manifest !== release.digest) throw Error('REQUEST_INVALID');
    await io.status(request.id, publicStatus('requested'));
    return { stage: 'requested', ...request };
  }
  if (action === 'observe') return io.publishObservation(await io.observe());
  if (!['approve', 'dispatch', 'reconcile'].includes(action)) throw Error('REQUEST_COMMAND_INVALID');
  const request = validateRequest(await io.getRequest(selection), io.repository);
  const saved = await io.load(request.id);
  if (saved && (saved.source !== request.source || saved.manifest !== request.manifest || Boolean(saved.marketing) !== Boolean(request.marketing))) throw Error('REQUEST_RECEIPT_MISMATCH');
  if (action === 'reconcile') {
    if (!saved?.token) throw Error('DISPATCH_RECEIPT_REQUIRED');
    const run = matchedRun(await io.runs(saved), saved);
    if (!run || run.status !== 'completed') return { stage: 'deploying', id: request.id, outcome: run ? 'running' : 'dispatch-unconfirmed' };
    if (run.conclusion !== 'success') {
      await io.status(request.id, publicStatus('failed'));
      await io.save(request.id, { ...saved, stage: 'failed', runId: run.id });
      return { stage: 'failed', id: request.id };
    }
    const { current, observation } = await io.observe();
    const runtime = request.marketing ? saved.runtimeSource : request.source;
    if (current.source !== runtime || current.id !== request.manifest || observation?.runtimeSource !== runtime ||
        observation.marketingSource !== request.source || (request.marketing && (current.previous !== saved.current ||
        current.marketing?.manifest !== request.manifest || current.marketing.source !== request.source))) {
      throw Error('REQUEST_NOT_CURRENT');
    }
    await io.publishObservation({ current, observation });
    await io.status(request.id, publicStatus('deployed', observation));
    await io.save(request.id, { ...saved, stage: 'deployed', runId: run.id });
    return { stage: 'deployed', id: request.id, ...observation };
  }
  // Once attempted, even a timeout or local status failure cannot cause a retry.
  if (saved?.token) throw Error('DISPATCH_ALREADY_ATTEMPTED');
  const release = await io.verify(request.source, request.manifest, request.marketing);
  const authority = await io.authority();
  const check = request.marketing ? checkMarketingApproval : approveRelease;
  if (request.marketing) {
    try { marketingChanges(release.manifest, authority.current); }
    catch (error) { await io.status(request.id, publicStatus('blocked')); throw error; }
  } else if (release.manifest.compatibility !== authority.current.compatibility) {
    await io.status(request.id, publicStatus('blocked'));
    throw Error('COMPATIBILITY_REVIEW_REQUIRED');
  }
  if (action === 'approve') {
    await io.approve(request);
    const approval = await io.approval(request.manifest), after = await io.authority();
    if (after.current.id !== authority.current.id || after.configuration !== authority.configuration) throw Error('AUTHORITY_CHANGED');
    check(approval, release.manifest, request.manifest, after.configuration, after.current);
    await io.save(request.id, { ...request, stage: 'approved', current: after.current.id, runtimeSource: after.current.source, configuration: after.configuration, expiresAt: approval.expiresAt });
    await io.status(request.id, publicStatus('approved'));
    return { stage: 'approved', ...request };
  }
  if (saved?.stage !== 'approved' || saved.current !== authority.current.id || saved.configuration !== authority.configuration) throw Error('REQUEST_APPROVAL_REQUIRED');
  check(await io.approval(request.manifest), release.manifest, request.manifest, authority.configuration, authority.current);
  await io.checkDispatcher(request);
  const receipt = { ...saved, stage: 'deploying', token: `request-${request.id}-${randomUUID()}`, attemptedAt: Date.now() };
  await io.save(request.id, receipt);
  // No automatic retry: this call can succeed even if its response is lost.
  await io.dispatch(request, receipt.token);
  await io.status(request.id, publicStatus('deploying'));
  return { stage: 'deploying', id: request.id };
}

// The receipt, including an uncertain dispatch, is the source of truth on restart.
// The caller holds the same exclusive operator lock as the one-shot commands.
export async function promoteApproved(selection, io, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), attempts = 80) {
  const saved = await io.load(Number(selection));
  if (!saved?.token) {
    if (saved?.stage !== 'approved') throw Error('REQUEST_APPROVAL_REQUIRED');
    try {
      await releaseRequest('dispatch', selection, io);
    } catch (error) {
      // If the single-use intent is durable, reconcile even when the HTTP response was lost.
      const receipt = await io.load(Number(selection));
      if (receipt?.stage !== 'deploying' || !receipt.token) throw error;
    }
  } else if (saved.stage !== 'deploying') {
    throw Error('DISPATCH_ALREADY_ATTEMPTED');
  }
  for (let i = 0; i < attempts; i++) {
    const result = await releaseRequest('reconcile', selection, io);
    if (result.stage === 'deployed') return result;
    if (result.stage === 'failed') throw Error('PRIVATE_RELEASE_FAILED');
    if (i + 1 < attempts) await wait(15000);
  }
  throw Error('RELEASE_RECONCILIATION_PENDING');
}
