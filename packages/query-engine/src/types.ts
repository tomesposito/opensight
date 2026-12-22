import type { ParameterBindings, ParameterDeclaration, ParameterValue } from './parameters.js';
export type ScalarType = 'number' | 'string' | 'datetime' | 'boolean' | 'unknown';
export type ColumnType = 'INTEGER' | 'DECIMAL' | 'STRING' | 'DATETIME';
export type Aggregation = 'SUM' | 'AVG' | 'COUNT' | 'MIN' | 'MAX' | 'DISTINCT_COUNT';
export type SqlDialect = 'duckdb' | 'postgres' | 'mysql' | 'redshift' | 'athena';
export interface PlanOptions {
  readonly dialect?: SqlDialect;
  /** Trusted caller-owned configuration; do not accept assertions from an imported asset. */
  readonly aggregates?: readonly import('./live-performance.js').AggregateTableDeclaration[];
}
export interface SourceLocation {
  readonly path: string;
  /** Zero-based expression offsets, end exclusive. */
  readonly start: number;
  readonly end: number;
}
export type ExpressionLevel = 'row' | 'pre_filter' | 'pre_agg' | 'aggregate' | 'table';
interface ExpressionInfo {
  readonly location: SourceLocation;
  readonly scalarType: ScalarType;
  readonly nullable: boolean;
  readonly level: ExpressionLevel;
  readonly dependencies: readonly string[];
}
export type RowExpression = ExpressionInfo & (
  { readonly kind: 'parameter'; readonly name: string; readonly value: ParameterValue } |
  { readonly kind: 'literal'; readonly value: ResultValue } |
  { readonly kind: 'symbol'; readonly value: string } |
  { readonly kind: 'list'; readonly items: readonly RowExpression[] } |
  { readonly kind: 'sort'; readonly expression: RowExpression; readonly direction: 'ASC' | 'DESC' } |
  { readonly kind: 'call'; readonly name: string; readonly args: readonly RowExpression[] } |
  { readonly kind: 'unary'; readonly operator: '-' | '+' | 'NOT'; readonly operand: RowExpression } |
  { readonly kind: 'column'; readonly dataSetIdentifier: string; readonly columnName: string } |
  { readonly kind: 'binary'; readonly operator: '+' | '-' | '*' | '/' | '=' | '<>' | '<' | '>' | '<=' | '>=' | 'AND' | 'OR'; readonly left: RowExpression; readonly right: RowExpression }
);
export interface BoundColumn {
  readonly name: string;
  readonly type: ColumnType;
  readonly scalarType: ScalarType;
  readonly nullable: boolean;
}
export interface Calculation {
  readonly name: string;
  readonly expression: RowExpression;
}
export interface Dimension {
  readonly fieldId: string;
  readonly outputName: string;
  readonly columnName: string;
  readonly granularity?: 'YEAR' | 'QUARTER' | 'MONTH' | 'DAY';
  readonly scalarType: ScalarType;
  readonly path: string;
}
export interface Measure {
  readonly fieldId: string;
  readonly outputName: string;
  readonly columnName: string;
  readonly aggregation: Aggregation;
  readonly path: string;
}
export type RowFilter = {
  readonly columnName: string;
  readonly path: string;
  readonly operator?: 'EQUALS' | 'GREATER_THAN_OR_EQUAL_TO' | 'LESS_THAN_OR_EQUAL_TO' | 'LESS_THAN';
  readonly scalarType?: ScalarType;
} & ({ readonly value: ParameterValue } | { readonly values: readonly ParameterValue[] });
export interface ParameterFilter { columnName: string; parameterName: string; operator?: 'EQUALS' | 'GREATER_THAN_OR_EQUAL_TO' | 'LESS_THAN_OR_EQUAL_TO' | 'LESS_THAN' }
/** OpenSight local test configuration, never inferred from missing AWS policies. */
export interface LocalDataBinding {
  readonly provenance: string;
  readonly dataSetArn: string;
  readonly physicalTableId: string;
  readonly csv: string;
  readonly nullEncoding: 'empty cell';
  readonly timezone: 'UTC';
  readonly security: { readonly dataset: 'unrestricted' | 'protected'; readonly source: 'unrestricted' };
}
export interface PlanRequest {
  readonly security?: import('./security.js').SecurityContext;
  readonly parameterDeclarations?: readonly ParameterDeclaration[];
  readonly parameterBindings?: ParameterBindings;
  readonly parameterFilters?: readonly ParameterFilter[];
  /** Provisional synthetic analysis envelope, not an archive or API response. */
  readonly analysis: unknown;
  /** Reconstructed DescribeDataSet response body. */
  readonly dataSet: unknown;
  /** Reconstructed DescribeDataSource response body; never used for a connection. */
  readonly dataSource: unknown;
  /** Trusted caller-owned configuration; do not accept assertions from an imported asset. */
  readonly localData: unknown;
  readonly visualId: string;
}
export interface QueryPlan {
  readonly executionSource: { readonly kind: 'source' } | { readonly kind: 'aggregate'; readonly name: string };
  readonly securityProtected?: boolean;
  readonly deniedColumns?: readonly string[];
  readonly rowSecurity?: import('./security.js').RowPredicate;
  readonly dialect: SqlDialect;
  readonly mode: 'synthetic-local';
  readonly visualId: string;
  readonly dataSetIdentifier: string;
  readonly tableName: string;
  /** Postgres resolves the declared schema; DuckDB materializes a local table. */
  readonly tableSchema?: string;
  /** Declared database, compared with the trusted Redshift connection before I/O. */
  readonly tableDatabase?: string;
  readonly sourceColumns: readonly BoundColumn[];
  readonly localData: LocalDataBinding;
  readonly calculations: readonly Calculation[];
  readonly filters: readonly RowFilter[];
  readonly dimensions: readonly Dimension[];
  readonly measures: readonly Measure[];
  readonly stages: readonly ['source', 'row-calculations', 'row-filters', 'visual-aggregation', 'order'];
  /** SQL returns source rows plus pushed scalar calculations for the shared multirow stages. */
  readonly postProcess?: boolean;
  readonly sql: string;
  readonly parameters: readonly ParameterValue[];
}
export type ResultValue = string | number | null;
export type ResultRow = Record<string, ResultValue>;
export interface QueryResult {
  readonly plan: QueryPlan;
  readonly rows: ResultRow[];
  readonly provenance: {
    readonly source: 'live' | 'cache' | 'aggregate';
    readonly aggregateName?: string;
    readonly cachedAt?: string;
  };
}
export interface ExecuteOptions {
  /** Cancellation of work on the dedicated local DuckDB connection. */
  readonly signal?: AbortSignal;
  /** CSV must resolve to a regular file inside this caller-selected directory. */
  readonly dataRoot: string;
  /** Trusted caller-owned configuration; do not accept assertions from an imported asset. */
  readonly liveCache?: import('./live-performance.js').LiveCachePolicy;
}
export interface PostgresExecuteOptions {
  /** Trusted caller-owned connection details, never taken from imported metadata. */
  readonly connectionString: string;
  /** Trusted caller-owned configuration; do not accept assertions from an imported asset. */
  readonly aggregates?: readonly import('./live-performance.js').AggregateTableDeclaration[];
  /** Trusted caller-owned configuration; do not accept assertions from an imported asset. */
  readonly liveCache?: import('./live-performance.js').LiveCachePolicy;
}
