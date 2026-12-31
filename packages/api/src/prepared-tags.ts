import type { PrepColumn } from '@opensight/bundle-parser/prep';
import { QueryEngineError, resolveSecurity, type SecurityContext } from '@opensight/query-engine';
import { tagColumnType, tagConfiguration, tagSecurity, type TagConfiguration } from './embed-content.js';
import { claimedAppSession } from './embed-sessions.js';
import type { TenantContext } from './metadata.js';
import { MetadataError } from './metadata-db.js';
import { object } from './metadata-resources.js';
import { boundColumns, sourceError } from './source-schema.js';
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
  const bound = boundColumns(columns);
  for (const rule of config.TagRules) tagColumnType(bound, rule.ColumnName);
}

export interface PreparedTags { config: TagConfiguration; values: Record<string, string>; security: SecurityContext }

/** Only a read of a saved output can admit its inputs on behalf of a claimed viewer.
 * Physical source and dashboard grant policies are still enforced at the leaves. */
export function preparedTags(context: TenantContext, resource: JsonObject): PreparedTags | undefined {
  const session = claimedAppSession(context);
  if (!session) return undefined;
  const config = preparedTagConfiguration(resource) ?? required();
  const { namespaceId, userId } = context;
  const base: SecurityContext = { namespaceId, userId, users: [{ namespaceId, id: userId }], groups: [],
    policy: { namespaceId, dataSetArn: 'urn:opensight:prepared', rowLevel: false, rowRules: [] } };
  const security = tagSecurity(base, { RowLevelPermissionTagConfiguration: config }, session.tags, []);
  return { config, values: session.tags, security };
}

/** Bind from the original claims each time, including when a different
 * generation is selected between planning and reading the output. */
export function checkPreparedTags(tags: PreparedTags, columns: readonly PrepColumn[]): PreparedTags {
  const bound = boundColumns(columns);
  const security = tagSecurity(tags.security, { RowLevelPermissionTagConfiguration: tags.config }, tags.values, [], bound);
  try {
    resolveSecurity(security, bound, security.policy.dataSetArn);
    return { ...tags, security };
  } catch (error) {
    if (error instanceof QueryEngineError && error.code === 'INVALID_SECURITY_POLICY') required();
    throw error;
  }
}
