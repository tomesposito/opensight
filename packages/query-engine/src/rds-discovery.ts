import { RDSClient, DescribeDBInstancesCommand, DescribeDBClustersCommand, type RDSClientConfig } from '@aws-sdk/client-rds';
import { ConnectorError, connectorDefinition, validateConnectorConfig, type ConnectorConfig } from './connectors.js';
import { databaseEndpoint, discover, record, text, type DiscoveryFailure, type DiscoveryOptions } from './database-discovery.js';

export type RdsDiscoveryErrorCode = `RDS_${DiscoveryFailure}`;
export class RdsDiscoveryError extends Error {
  constructor(readonly code: RdsDiscoveryErrorCode) { super(code); this.name = 'RdsDiscoveryError'; }
}
/** Real SDK command boundary; no transport or credential-provider imitation in tests. */
export interface RdsDiscoveryClient {
  send(command: DescribeDBInstancesCommand | DescribeDBClustersCommand, options: { abortSignal: AbortSignal }): Promise<{
    DBInstances?: unknown; DBClusters?: unknown; Marker?: string;
  }>;
  destroy(): void;
}
export interface RdsDiscoveryOptions extends DiscoveryOptions {
  clientFactory?: (config: RDSClientConfig) => RdsDiscoveryClient;
}
/**
 * One discovered database. Endpoints and identifiers only: the RDS API also
 * returns master usernames and other account detail, and none of it is ever
 * copied into a discovery result. Credentials are never discovered; a source
 * created from a result stores environment variable names (see rdsSourceConfig).
 */
export interface DiscoveredDatabase {
  readonly kind: 'instance' | 'cluster';
  readonly identifier: string;
  readonly engine: string;
  readonly connectorId: string;
  readonly endpoint: string;
  readonly port: number;
  readonly databaseName?: string;
}
function classify(kind: DiscoveredDatabase['kind'], entry: Record<string, unknown>, auroraOnly: boolean): DiscoveredDatabase | undefined {
  const instance = kind === 'instance';
  const identifier = text(instance ? entry.DBInstanceIdentifier : entry.DBClusterIdentifier);
  const engine = text(entry.Engine);
  let connectorId: string;
  switch (engine) {
    case 'aurora-postgresql': connectorId = 'postgresql'; break;
    case 'aurora-mysql': connectorId = 'mysql'; break;
    case 'postgres': case 'mysql': // RDS instances and Multi-AZ clusters
      if (auroraOnly) return;
      connectorId = engine === 'postgres' ? 'postgresql' : 'mysql';
      break;
    case 'mariadb':
      if (auroraOnly || !instance) return;
      connectorId = 'mariadb';
      break;
    default: return;
  }
  const endpoint = instance ? record(entry.Endpoint ?? {}) : undefined;
  const target = endpoint ? databaseEndpoint(endpoint.Address, endpoint.Port, entry.DBName)
    : databaseEndpoint(entry.Endpoint, entry.Port, entry.DatabaseName);
  if (target) return { kind, identifier, engine, connectorId, ...target };
}

/** Use only RDS APIs. The Aurora filter also applies to individual instances. */
export async function discoverDatabaseSources(connectorId: string, raw: unknown, options: RdsDiscoveryOptions = {}): Promise<readonly DiscoveredDatabase[]> {
  const definition = connectorDefinition(connectorId);
  if (definition.id !== 'rds' && definition.id !== 'aurora')
    throw new ConnectorError('CONNECTOR_NOT_IMPLEMENTED', '$.connector', 'Connector does not provide RDS discovery');
  const auroraOnly = connectorId === 'aurora';
  return discover<DiscoveredDatabase>(connectorId, raw, options, code => new RdsDiscoveryError(`RDS_${code}`),
    async ({ settings, own, list, abortSignal }) => {
      const client: RdsDiscoveryClient = own(options.clientFactory ? options.clientFactory(settings) : new RDSClient(settings));
      await list(async marker => {
        const response = await client.send(new DescribeDBInstancesCommand({ MaxRecords: 100, ...(marker && { Marker: marker }) }), { abortSignal });
        return { entries: response.DBInstances, next: response.Marker };
      }, entry => classify('instance', entry, auroraOnly));
      await list(async marker => {
        const response = await client.send(new DescribeDBClustersCommand({ MaxRecords: 100, ...(marker && { Marker: marker }) }), { abortSignal });
        return { entries: response.DBClusters, next: response.Marker };
      }, entry => classify('cluster', entry, auroraOnly));
    });
}
const SQL_ENV_NAMES = ['hostEnv', 'portEnv', 'databaseEnv', 'userEnv', 'passwordEnv', 'caEnv'] as const;
const POSTGRES_ENV_NAMES = ['connectionEnv'] as const;
/**
 * Build the stored config for a source created from a discovery result. Every
 * value is an environment variable NAME supplied by the user, exactly as in
 * the manual flow — discovery supplies the target connector, never a value.
 * The result passes the manual connector's own validation or this fails closed.
 */
export function rdsSourceConfig(discovered: Pick<DiscoveredDatabase, 'connectorId'>, envNames: unknown): ConnectorConfig {
  const connectorId = discovered?.connectorId;
  const allowed: readonly string[] = connectorId === 'postgresql' ? POSTGRES_ENV_NAMES : ['mysql', 'mariadb'].includes(connectorId ?? '') ? SQL_ENV_NAMES : [];
  if (!allowed.length) throw new ConnectorError('INVALID_CONNECTOR_CONFIG', '$.connectorId', 'Discovered connector cannot create a source');
  if (!envNames || typeof envNames !== 'object' || Array.isArray(envNames) || ![Object.prototype, null].includes(Object.getPrototypeOf(envNames))) throw new ConnectorError('INVALID_CONNECTOR_CONFIG', '$.envNames', 'Expected an environment name object');
  const input = envNames as Record<string, unknown>;
  for (const key of Object.keys(input)) if (!allowed.includes(key)) throw new ConnectorError('INVALID_CONNECTOR_CONFIG', '$.envNames', 'Unknown environment name field');
  const config: Record<string, string> = {};
  for (const key of allowed) if (typeof input[key] === 'string') config[key] = input[key] as string;
  return validateConnectorConfig(connectorId!, config);
}
