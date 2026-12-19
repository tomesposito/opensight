import type { PrepColumn } from '@opensight/bundle-parser/prep';
import { tagConfiguration, type TagConfiguration } from './embed-content.js';
import { MetadataError } from './metadata-db.js';
import { object } from './metadata-resources.js';
import { sourceError } from './source-schema.js';
import type { JsonObject } from './mapping.js';

function required(): never { return sourceError('EMBED_TAG_CONFIGURATION_REQUIRED', 403); }

// Bundles use camelCase, whereas DescribeDataSet and the live tag resolver
// use PascalCase. Reject collisions instead of selecting one of two policies.
function apiKeys(value: unknown): JsonObject {
  const entries = Object.entries(object(value)).map(([key, v]) => [key.slice(0, 1).toUpperCase() + key.slice(1), v] as const);
  const result = Object.fromEntries(entries);
  if (Object.keys(result).length !== entries.length) required();
  return result;
}

export function preparedTagConfiguration(resource: JsonObject) {
  const api = resource.RowLevelPermissionTagConfiguration, bundle = resource.rowLevelPermissionTagConfiguration;
  if (api === undefined && bundle === undefined) return undefined;
  if (api !== undefined && bundle !== undefined) required();
  try {
    const config = apiKeys(api === undefined ? bundle : api);
    if (Array.isArray(config.TagRules)) config.TagRules = config.TagRules.map(apiKeys);
    if (config.TagRuleConfigurations === null) required();
    return tagConfiguration(config);
  } catch (error) {
    if (error instanceof MetadataError && error.code === 'METADATA_INVALID') required();
    throw error;
  }
}

export function checkTagColumns(config: TagConfiguration, columns: readonly PrepColumn[]): void {
  if (config.TagRules.some(r => !columns.some(c => c.name === r.ColumnName && c.type !== 'BOOLEAN'))) required();
}
