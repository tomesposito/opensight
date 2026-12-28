/** Query planning and server-side executors; live connector compatibility requires operator verification. */
export { planVisual } from './planner.js';
export { definitionParameters } from './definition-parameters.js';
export { LiveResultCache, liveDatasetCachePrefix } from './live-performance.js';
export type { AggregateTableDeclaration, LiveCachePolicy, CachedLiveResult, LiveCacheFillToken } from './live-performance.js';
export { executeLocal, refreshLocal, streamLocalSource } from './executor.js';
export { executePostgres } from './postgres-executor.js';
export { QueryEngineError } from './validation.js';
export type { ErrorCode } from './validation.js';
export type * from './types.js';

export { interactiveRequest } from './interactive.js';
export type { InteractiveQuery } from './interactive.js';

export { parseExpression, expressionSql, unsupportedFunctions } from './expressions.js';
export { evaluateExpression } from './evaluate-expression.js';
export { functionCatalog } from './catalog.js';

export { validateRowRule, validateColumnGrant, validatePolicy } from './security.js';
export type * from './security.js';
export { bindMetadata } from './metadata.js';

export { ROLES, isRole, hasCapability } from './roles.js';
export type { Role, Capability } from './roles.js';

export { resolveSecurity } from './security.js';
export { validateGroupGraph } from './group-membership.js';
export { ExpressionBinder } from './expressions.js';

export { connectors, connectorDefinition, validateConnectorConfig, connectorState, connectConnector, connectorDialect, ConnectorError } from './connectors.js';
export type { ConnectorDefinition, ConnectorConfig, ConnectorField, ConnectorState } from './connectors.js';
export { parseUpload, UploadStaging, UploadError } from './upload.js';
export type { UploadColumn, UploadRequest, UploadSummary, UploadType, UploadLifetime } from './upload.js';
export { executeMySql, executeConnector } from './mysql-executor.js';
export type { MySqlExecuteOptions } from './mysql-executor.js';

export { compilePrep, prepSource, prepColumns } from './prep.js';
export type { PrepSource, PrepPlan, PrepDataset, PrepCompileOptions } from './prep.js';

export { previewPrepDuckDb, previewPrepPostgres, prepPreviewResult } from './prep-executor.js';
export type { PrepPreview, PrepPreviewOptions } from './prep-executor.js';
export { streamPrepDuckDb, streamPrepPostgres, withPrepTables, withPrepMemory } from './prep-stream.js';
export { artifactColumns, artifactScalar, artifactSample, decodeArtifactSample, writeArtifactParquet, readArtifactParquet, type ArtifactSample } from './artifact-parquet.js';
export type { PrepScalar, PrepSink, PrepReadLimits, PrepMemoryTable, ExecutionControl } from './prep-stream.js';
export { queryPrepared } from './prepared-query.js';
export { planPreparedQuery, planPreparedVisual, queryPreparedVisual } from './prepared-query.js';
export { streamSourceMySql } from './source-mysql.js';
export { browsePersonalRelational, discoverPersonalRelational, streamPersonalRelational } from './personal-relational.js';
export { RelationalError } from './relational-endpoint.js';
export { resolveSourceRead, planSourceRead, streamSourcePostgres, streamSourceMemory } from './source-read.js';
export type { SourceRead, SourceConnection } from './source-read.js';

export { aggregateValue } from './aggregate.js';
export { relativeDifference, formatNumber, shiftDate, resultDate, groupedPeriodDate } from './numeric-summary.js';
export * from './governed-metrics.js';

export { executeNotebookSql, NotebookSqlError, NOTEBOOK_EXECUTION_MS, NOTEBOOK_RESULT_BYTES } from './notebook-sql.js';

export { executeRedshift } from './redshift-executor.js';
export type { RedshiftExecuteOptions } from './redshift-executor.js';
export { redshiftType } from './redshift-sql.js';
export { streamSourceRedshift } from './source-redshift.js';

export { executeAthena } from './athena-executor.js';
export type { AthenaExecuteOptions, AthenaQueryClient } from './athena-executor.js';
export { readS3Upload, listS3Objects, S3SourceError, type S3SourceClient, type S3SourceOptions, type S3SourceErrorCode, type S3ObjectSummary } from './source-s3.js';
export { discoverDatabaseSources, rdsSourceConfig, RdsDiscoveryError, type RdsDiscoveryClient, type RdsDiscoveryOptions, type RdsDiscoveryErrorCode, type DiscoveredDatabase } from './rds-discovery.js';

export { suggestPrepJoinKeys } from './prep-join.js';
export { compilePrepJoinSample, type PrepJoinSamplePlan } from './prep.js';
export * from './prep-join-diagnostics.js';
export { diagnosePrepJoinDuckDb, diagnosePrepJoinPostgres, prepJoinSampleResult } from './prep-executor.js';

export { parseKpiOptions, type KpiOptions } from './kpi-options.js';
export * from './redshift-discovery.js';
export { streamSourceAthena, validateAthenaConnection, type AthenaSourceConnection } from './source-athena.js';
export { discoverSnowflakeColumns, SnowflakeDiscoveryError, streamSourceSnowflake, validateSnowflakeConnection,
  type SnowflakeDiscoveryErrorCode, type SnowflakeSourceConnection } from './source-snowflake.js';
export { browsePersonalSnowflake } from './source-snowflake.js';
export { browsePersonalAthena, discoverPersonalAthena, streamPersonalAthena, PersonalAthenaError } from './athena-personal.js';
export type { CatalogPhase, CatalogResult } from './cloud-catalog.js';
