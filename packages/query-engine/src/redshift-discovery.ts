import { DescribeClustersCommand, RedshiftClient, type RedshiftClientConfig } from '@aws-sdk/client-redshift';
import { ListWorkgroupsCommand, RedshiftServerlessClient, type RedshiftServerlessClientConfig } from '@aws-sdk/client-redshift-serverless';
import { ConnectorError, validateConnectorConfig, type ConnectorConfig } from './connectors.js';
import { databaseEndpoint, discover, malformed, record, text, type DiscoveryFailure, type DiscoveryOptions } from './database-discovery.js';

export type RedshiftDiscoveryErrorCode = `REDSHIFT_${DiscoveryFailure}`;
export class RedshiftDiscoveryError extends Error {
  constructor(readonly code: RedshiftDiscoveryErrorCode) { super(code); this.name = 'RedshiftDiscoveryError'; }
}
export interface RedshiftDiscoveryClient {
  send(command: DescribeClustersCommand, options: { abortSignal: AbortSignal }): Promise<{ Clusters?: unknown; Marker?: string }>;
  destroy(): void;
}
export interface RedshiftServerlessDiscoveryClient {
  send(command: ListWorkgroupsCommand, options: { abortSignal: AbortSignal }): Promise<{ workgroups?: unknown; nextToken?: string }>;
  destroy(): void;
}
export interface RedshiftDiscoveryOptions extends DiscoveryOptions {
  /** Restrict the APIs contacted when the operator grants access to just one. */
  scope?: 'provisioned' | 'serverless' | 'both';
  clientFactory?: (config: RedshiftClientConfig) => RedshiftDiscoveryClient;
  serverlessClientFactory?: (config: RedshiftServerlessClientConfig) => RedshiftServerlessDiscoveryClient;
}
export interface DiscoveredRedshift {
  readonly kind: 'cluster' | 'workgroup';
  readonly identifier: string;
  readonly engine: 'redshift';
  readonly connectorId: 'redshift-manual';
  readonly endpoint: string;
  readonly port: number;
  readonly databaseName?: string;
}
function classify(kind: DiscoveredRedshift['kind'], entry: Record<string, unknown>): DiscoveredRedshift | undefined {
  const cluster = kind === 'cluster';
  const identifier = text(cluster ? entry.ClusterIdentifier : entry.workgroupName);
  const endpoint = record((cluster ? entry.Endpoint : entry.endpoint) ?? {});
  if (!cluster && endpoint.port !== undefined && entry.port !== undefined && endpoint.port !== entry.port) malformed();
  // A Serverless namespace name is not a database name.
  const target = cluster ? databaseEndpoint(endpoint.Address, endpoint.Port, entry.DBName)
    : databaseEndpoint(endpoint.address, endpoint.port ?? entry.port, undefined);
  if (target) return { kind, identifier, engine: 'redshift', connectorId: 'redshift-manual', ...target };
}

/** Read only Redshift control-plane metadata, without connecting or obtaining SQL credentials. */
export async function discoverRedshiftSources(raw: unknown, options: RedshiftDiscoveryOptions = {}): Promise<readonly DiscoveredRedshift[]> {
  const { scope = 'both' } = options;
  if (!['provisioned', 'serverless', 'both'].includes(scope))
    throw new ConnectorError('INVALID_CONNECTOR_CONFIG', '$.scope', 'Unknown Redshift discovery scope');
  // A partially mocked call must never fall through to a real SDK client.
  if ((options.clientFactory || options.serverlessClientFactory) &&
      ((scope !== 'serverless' && !options.clientFactory) || (scope !== 'provisioned' && !options.serverlessClientFactory)))
    throw new ConnectorError('INVALID_CONNECTOR_CONFIG', '$.scope', 'Expected a client factory for each requested service');
  return discover<DiscoveredRedshift>('redshift', raw, options, code => new RedshiftDiscoveryError(`REDSHIFT_${code}`),
    async ({ settings, own, list, abortSignal }) => {
      if (scope !== 'serverless') {
        const client: RedshiftDiscoveryClient = own(options.clientFactory ? options.clientFactory(settings) : new RedshiftClient(settings));
        await list(async marker => {
          const response = await client.send(new DescribeClustersCommand({ MaxRecords: 100, ...(marker && { Marker: marker }) }), { abortSignal });
          return { entries: response.Clusters, next: response.Marker };
        }, entry => classify('cluster', entry));
      }
      if (scope !== 'provisioned') {
        const client: RedshiftServerlessDiscoveryClient = own(options.serverlessClientFactory
          ? options.serverlessClientFactory(settings) : new RedshiftServerlessClient(settings));
        await list(async nextToken => {
          const response = await client.send(new ListWorkgroupsCommand({ maxResults: 100, ...(nextToken && { nextToken }) }), { abortSignal });
          return { entries: response.workgroups, next: response.nextToken };
        }, entry => classify('workgroup', entry));
      }
    });
}

/** Operator-supplied names select every setting, including the verified TLS destination. */
export function redshiftSourceConfig(discovered: Pick<DiscoveredRedshift, 'connectorId'>, envNames: unknown): ConnectorConfig {
  if (discovered?.connectorId !== 'redshift-manual')
    throw new ConnectorError('INVALID_CONNECTOR_CONFIG', '$.connectorId', 'Expected a Redshift discovery result');
  return validateConnectorConfig('redshift-manual', envNames);
}
