import { createHash } from 'node:crypto';
import { prepColumns, validateConnectorConfig, validateAthenaConnection, validateSnowflakeConnection,
  streamSourceAthena, streamSourceSnowflake, type ConnectorConfig, type UploadColumn,
  type SourceRead, type ExecutionControl, type PrepSink, type PrepReadLimits } from '@opensight/query-engine';
import { identifier, object } from './metadata-resources.js';
import { isWarehouse, sourceError, type SourceBinding, type WarehouseId } from './source-schema.js';
import type { TenantContext } from './metadata.js';

type Scope = Pick<TenantContext, 'tenantId' | 'namespaceId' | 'userId'>;
interface WarehouseGrant extends Scope {
  id: string; connectorId: WarehouseId; schema: string; table: string; columns: UploadColumn[];
  target: string; tenantColumn?: string; config: ConnectorConfig; environment: Readonly<Record<string, string | undefined>>;
}
type Transport = { athena: typeof streamSourceAthena; snowflake: typeof streamSourceSnowflake };
function parse(raw: unknown, env: NodeJS.ProcessEnv): WarehouseGrant {
  const item = object(raw, ['id', 'connectorId', 'tenantId', 'namespaceId', 'userId', 'schema', 'table', 'columns', 'tenantColumn', 'config', 'allowBillableReads']);
  if (!isWarehouse(item.connectorId) || item.allowBillableReads !== true || !Array.isArray(item.columns)) sourceError();
  for (const c of item.columns) object(c, ['name', 'type']);
  const columns = prepColumns(item.columns as UploadColumn[], '$.columns').map(({ name, type }) => ({ name, type }));
  const tenantColumn = item.tenantColumn === undefined ? undefined : identifier(item.tenantColumn);
  if (tenantColumn && !columns.some(c => c.name === tenantColumn && c.type === 'STRING')) sourceError();
  const base = { id: identifier(item.id), connectorId: item.connectorId, tenantId: identifier(item.tenantId),
    namespaceId: identifier(item.namespaceId), userId: identifier(item.userId), schema: identifier(item.schema),
    table: identifier(item.table), columns, tenantColumn, config: validateConnectorConfig(item.connectorId, item.config) };
  // Snapshot only the operator-selected variables. Never serialize this environment.
  const environment = Object.freeze(Object.fromEntries(Object.values(base.config).map(name => [name, env[name]])));
  if (base.connectorId === 'athena') validateAthenaConnection(base.config, environment, base);
  else validateSnowflakeConnection(base.config, environment, base);
  // Pin scope, physical target, column order and resolved routing values. Token rotation is independent.
  const routing = Object.entries(base.config).filter(([field]) => field !== 'tokenEnv').map(([field, key]) => [field, environment[key]]);
  const target = createHash('sha256').update(JSON.stringify([base, routing])).digest('hex');
  return { ...base, target, environment };
}

/** Only the server builds a grant. The owner supplies a reference, never provider settings. */
export class WarehouseSources {
  readonly #grants: WarehouseGrant[];
  constructor(env: NodeJS.ProcessEnv = process.env, private readonly transport: Transport = { athena: streamSourceAthena, snowflake: streamSourceSnowflake }) {
    try {
      const raw: unknown = JSON.parse(env.OPENSIGHT_WAREHOUSE_SOURCES ?? '[]');
      if (!Array.isArray(raw) || raw.length > 256) sourceError();
      this.#grants = raw.map(value => parse(value, env));
      if (new Set(this.#grants.map(g => g.id)).size !== this.#grants.length) sourceError();
    } catch { sourceError('SOURCE_ENDPOINT_CONFIG_INVALID', 503); }
  }
  private grant(scope: Scope, connectorId: string, id: string | undefined) {
    return this.#grants.find(g => g.id === id && g.connectorId === connectorId && g.tenantId === scope.tenantId
      && g.namespaceId === scope.namespaceId && g.userId === scope.userId) ?? sourceError('SOURCE_ENDPOINT_DENIED', 403);
  }
  binding(scope: Scope, connectorId: WarehouseId, id: string): SourceBinding {
    const g = this.grant(scope, connectorId, id);
    return { version: 5, connectorId, state: 'active', grantId: g.id, target: g.target,
      schema: g.schema, table: g.table, columns: structuredClone(g.columns) };
  }
  check(scope: Scope, binding: SourceBinding): string | undefined {
    const g = this.grant(scope, binding.connectorId, binding.grantId);
    if (binding.version !== 5 || binding.target !== g.target || binding.schema !== g.schema || binding.table !== g.table ||
        binding.columns.length !== g.columns.length || binding.columns.some((c, i) => c.name !== g.columns[i]!.name || c.type !== g.columns[i]!.type))
      sourceError('SOURCE_ENDPOINT_DENIED', 403);
    return g.tenantColumn;
  }
  async stream(scope: Scope, binding: SourceBinding, read: SourceRead, limits: PrepReadLimits, sink: PrepSink, control?: ExecutionControl) {
    const tenant = this.check(scope, binding), g = this.grant(scope, binding.connectorId, binding.grantId);
    const source = { ...read.source, connectorId: g.connectorId, schema: g.schema, table: g.table, columns: g.columns };
    const tenantPredicate = tenant ? { column: tenant, operator: 'eq' as const, value: scope.tenantId } : undefined;
    await this.transport[g.connectorId]({ ...read, source, tenantPredicate }, { config: g.config, environment: g.environment }, limits, sink, control);
  }
}
