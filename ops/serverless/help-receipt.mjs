// Offline projection of an already verified private release receipt. Never copy its fields wholesale.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { validateHistory, parseGuide } from '../../site/build-help.mjs';
import { helpTasks } from './frontend-policy.mjs';

export function releaseRecord(current, reviewed) {
  const { source, completedAt, id } = current;
  if (!/^[a-f0-9]{64}$/.test(id) || !Number.isSafeInteger(completedAt) || completedAt <= 0
      || completedAt > Date.now() || reviewed.source !== source || reviewed.completed !== new Date(completedAt).toISOString()
      || (current.marketing && current.marketing.source !== source)) throw Error('HELP_RELEASE_MISMATCH');
  const receipt = createHash('sha256').update(JSON.stringify([id, source, completedAt])).digest('hex');
  const { completed, revisions, changes } = reviewed;
  const record = { source, completed, receipt, revisions, changes };
  validateHistory([record]);
  return record;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [receiptPath, reviewPath] = process.argv.slice(2);
  if (!receiptPath || !reviewPath) throw Error('Expected private receipt and reviewed public changes');
  const record = releaseRecord(JSON.parse(readFileSync(receiptPath)), JSON.parse(readFileSync(reviewPath)));
  const history = JSON.parse(readFileSync(new URL('../../docs/help/releases.json', import.meta.url)));
  validateHistory([...history, record]);
  for (const binding of record.revisions) {
    const [slug, revision] = binding.split('@');
    if (!helpTasks.includes(slug)) throw Error('UNKNOWN_HELP_TASK');
    const source = readFileSync(new URL('../../docs/help/' + slug + '.md', import.meta.url), 'utf8');
    if (parseGuide(slug, source).revision !== revision) throw Error('HELP_REVISION_MISMATCH');
  }
  process.stdout.write(JSON.stringify(record, null, 2) + '\n');
}
