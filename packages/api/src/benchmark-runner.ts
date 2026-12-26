import { buildAuthorQuery, prepareOVisual } from '@opensight/web/ask-o-query';
import { AIError } from './ai-providers.js';
import { benchmarkRows } from './benchmark-model.js';
import { MetadataError } from './metadata-db.js';
import { object } from './metadata-resources.js';
import { generateAnswer, type GenerativeSchemaSource } from './o-generative.js';
import { validateQuery } from './query.js';

/** Use the same first interpretation, field helpers, filters, metric bindings
 * and validated interactive query as the AI Assistant preview. No expected
 * values or notes enter generation, and provider text is never a result. */
export async function executeBenchmarkQuestion(question: string, source: GenerativeSchemaSource,
  complete: Parameters<typeof generateAnswer>[3], check: () => Promise<void>, onAsked: (count: number) => void, checkCancelled: () => void) {
  await check();
  const answer = await generateAnswer({ question }, false, source, complete, check, onAsked, checkCancelled);
  const interpretation = 'interpretations' in answer ? answer.interpretations[0] : undefined;
  if (!interpretation) throw new AIError(422, 'O_UNSUPPORTED_QUESTION', 'No interpretation');
  const { datasetId, columns, deniedColumns } = await source.securitySchema();
  const dataset = { id: datasetId, name: datasetId, columns: columns.filter(c => !deniedColumns.includes(c.name)), metrics: await source.metricLookup() };
  await check();
  const { visual, calculatedFields } = prepareOVisual(interpretation, [], dataset);
  const query = buildAuthorQuery(visual, calculatedFields, [], dataset);
  if (!query) throw new AIError(422, 'O_UNSUPPORTED_QUESTION', 'No executable query');
  const result = object(await source.execute(validateQuery(query)));
  await check();
  if (result.truncated || !Array.isArray(result.rows) || result.rows.length > 10000) throw new MetadataError('BENCHMARK_RESULT_INVALID', 422);
  return benchmarkRows(result.rows);
}
