# Athena query connector — issue #272

[Connect a personal table](personal-connections.md) in **Data sources**. The hosted picker uses your own AWS credentials for browsing and reads. The operator and library configuration below is separate.

Athena supports **hosted table reads** and **library visual queries** using the Apache-2.0
AWS SDK for JavaScript v3 (`@aws-sdk/client-athena` **3.1149.0**). Its installed
`package.json` and `LICENSE` were checked before wiring it into the server export.
This matches the other AWS clients already used by the API. Installation also
applied the existing root `tslib` 2.8.1 override, deduplicating older nested copies;
that 0BSD helper is covered by the existing D-27 exception. No other dependency
or license exception was introduced.

`streamSourceAthena` reads an approved table for the hosted application.
`executeAthena(request, options)` and `executeConnector('athena', config,
request, environment)` plan a visual using the dedicated Athena dialect.
All three functions are server exports of `@opensight/query-engine`. The static
demo has no AWS access. Clients cannot submit SQL.

## Configuration

Stored configuration contains only environment variable **names**:

| Field | Required | Resolved server value |
| --- | --- | --- |
| `regionEnv` | Yes | AWS region |
| `databaseEnv` | Yes | Athena database, matching the physical table's declared schema |
| `workGroupEnv` | Yes | Athena workgroup; must enforce a per-query scanned-byte cutoff (see below) |
| `outputLocationEnv` | Yes | Query-result S3 output location |
| `catalogEnv` | No | Existing [federated catalog](https://docs.aws.amazon.com/athena/latest/ug/federated-queries.html) for hosted source reads |

For example, a stored configuration can name `ATHENA_REGION`, `ATHENA_DATABASE`,
`ATHENA_WORKGROUP` and `ATHENA_OUTPUT`. Values are supplied by the server operator.
The SDK uses its default server-side credential chain with one request attempt
and endpoint overrides disabled. The optional `environment` injection resolves
connection settings independently of SDK credentials. No imported
source metadata can provide credentials, select a connection or override its
workgroup. Descriptive `Type: 'ATHENA'` metadata accepts `AthenaParameters` with
an optional `WorkGroup`; database selection comes from the physical schema and
must match the trusted configured database.

Unknown fields, raw credentials/addresses in stored configuration and database
mismatches fail with `INVALID_CONNECTOR_CONFIG`. Missing or invalid environment
values fail with `CONNECTOR_NOT_CONFIGURED`. Security, SQL planning and config
checks all finish before client construction or I/O.

## Prepare an approved table

1. Have an operator authorize the cost and scope of reads. In
   `OPENSIGHT_WAREHOUSE_SOURCES`, one grant binds a tenant, namespace and
   user to the database (`schema`), table, typed columns, optional tenant
   column and configuration above. The grant requires explicit
   `allowBillableReads` consent. Leave it unconfigured to prohibit reads.
   [D-110](itd/D-110-cloud-sources.md) describes the access boundary.
2. Give the server only the necessary workgroup, catalog, source and
   query-result permissions. Keep the S3 result prefix private. Direct S3
   access can [bypass the Athena results API](https://docs.aws.amazon.com/athena/latest/APIReference/API_GetQueryResults.html).
   Protect any external connector's spill location as well. Use
   [Athena engine version 3](https://docs.aws.amazon.com/athena/latest/ug/engine-versions-reference-0003.html)
   for the generated SQL and timestamp conversions. Automatic engine
   selection is acceptable only when the effective version is 3.
3. Register the source using `connectorId` set to `athena`, the approved
   `grantId` and a `policy`. Registration and `validateAthenaConnection` perform
   local checks. Only a successful read confirms service access.
4. Preview the data, prepare an unrestricted source or query a governed
   projection. The generated SELECT binds the tenant condition separately
   from user rules and excludes denied columns. Each read has a 10-second
   deadline or the caller's shorter budget. A timeout cancels the operation.
   A row-size guard and one extra row detect overflow before returning a
   dataset. Join diagnostics can consume the extra row as a truncation probe.

Keep [database, table and column names](https://docs.aws.amazon.com/athena/latest/ug/tables-databases-columns-names.html)
within 255 UTF-8 bytes. Prefer lower case because Athena folds identifiers.
For federation, `catalogEnv` selects an existing catalog through
[`QueryExecutionContext.Catalog`](https://docs.aws.amazon.com/athena/latest/APIReference/API_QueryExecutionContext.html).
Use simple database, table and column names that begin with an ASCII letter
and contain only letters, digits and underscores. Athena excludes quoted
identifiers from federated reads, so [reserved words](https://docs.aws.amazon.com/athena/latest/ug/reserved-words.html)
are rejected before starting work. An invalid or unavailable catalog fails
the read. Visual queries reject `catalogEnv`. OpenSight does not provision a
catalog or try another one after an error.

## Scanned-byte cost bound (#302)

Athena bills by bytes scanned, and a single aggregate can scan a very large
dataset while returning one row — the returned-row/page/byte limits cannot bound
that spend. Execution therefore fails closed unless the operator-selected
workgroup enforces a per-query cutoff:

1. Before `StartQueryExecution`, the executor calls `GetWorkGroup` for the
   configured workgroup and requires `BytesScannedCutoffPerQuery` to be a
   positive integer. A workgroup without an enforced cutoff fails with
   `INVALID_CONNECTOR_CONFIG` at `$.config.workGroupEnv` and no query starts.
2. Athena enforces the verified cutoff service-side (it cancels a query that
   passes it). As a supplement, every poll — including the final `SUCCEEDED`
   response — compares reported `Statistics.DataScannedInBytes` against the
   cutoff; an execution past it is stopped best-effort and rejected with
   `EXECUTION_ERROR` ("Athena query exceeded the workgroup scanned-byte limit")
   instead of returning results. Missing statistics are not treated as a
   breach; the service-side cutoff remains the enforcement.

For hosted sources the workgroup must be enabled and meet the
[10,000,000-byte service minimum](https://docs.aws.amazon.com/athena/latest/APIReference/API_WorkGroupConfiguration.html).
Requester Pays and managed query-result storage are excluded. An enforced
workgroup output must match the configured S3 destination.
The cutoff is per query. [Canceled queries can still incur charges](https://docs.aws.amazon.com/athena/latest/ug/workgroups-setting-control-limits-cloudwatch.html),
and storage and external connectors may have separate costs.

## Execution and cancellation

1. `StartQueryExecution` receives the generated Athena SQL, positional execution
   parameters when present, database, the verified workgroup and output location.
   Numbered internal binds become `?` in SQL occurrence order, including repeats;
   quoted SQL literals remain intact. [String parameters](https://docs.aws.amazon.com/athena/latest/ug/querying-with-prepared-statements.html)
   use single quotes and doubled apostrophes. Numbers stay numeric. Null execution parameters
   fail closed with a named error; public parameter validation can reject them
   earlier as `INVALID_INPUT`.
2. `GetQueryExecution` polls queued/running queries with 100, 200, 400, 800, then
   at most 1,000 ms between requests. Requeued queries remain within the same
   deadline. `FAILED`, `CANCELLED`, missing and unknown states fail closed.
   For a hosted read, the [successful response](https://docs.aws.amazon.com/cli/latest/reference/athena/get-query-execution.html)
   must confirm the query ID, workgroup, engine version, database and an
   output object under the approved S3 prefix. A configured catalog must
   match exactly. The built-in `AwsDataCatalog` accepts service casing such
   as `awsdatacatalog` and may be omitted if it was implicit.
3. After `SUCCEEDED`, `GetQueryResults` requests at most 1,000 rows per page and
   follows `NextToken`. Defaults and hard maxima are **100,000 data rows** and
   **1,000 pages**; callers may lower them via `maxRows` / `maxPages`. Cell text
   also has a cumulative **64 MiB** UTF-8 limit. Exceeding a limit fails rather
   than returning a truncated result or partially evaluated aggregate.
4. The first page's header must match column metadata exactly and is removed.
   Later pages are data, even if a row happens to equal the column names.
   Metadata must remain consistent; duplicate/missing columns, malformed rows,
   repeated pagination tokens and unsupported types fail closed.
5. Typed rows pass through the shared `evaluateSqlPlan` when table/level-aware
   calculations require it. A successful result contains `{ plan, rows,
   provenance: { source: 'live' } }`; injected fake clients use this same contract.

The default visual query timeout is **60,000 ms**, configurable as `timeoutMs`. It covers
SDK calls (including stalled calls), polling and result retrieval; synchronous
mapping/post-processing checks the deadline before returning. `signal` aborts
active transport and throws the shared `ExecutionCancelledError`
(`EXECUTION_CANCELLED`). Timeout throws `EXECUTION_ERROR` with the fixed message
`Athena query timed out`. Both attempt `StopQueryExecution` once when an execution
ID is known; a late start response also attempts a stop. Stop errors are ignored
and cleanup waits at most one second. Cancellation before a start response has
no execution ID to stop. Every execution owns and destroys its client.

All raw SDK errors and Athena `StateChangeReason` text are hidden. Public errors
never include the server's SQL, credentials, output location or reason text.
Test-only client-factory, clock and sleep injection exercise these paths offline.

## SQL and result contract

Identifiers use double quotes, numeric expressions use `DOUBLE`, text casts use
`VARCHAR`, and datetime casts use `TIMESTAMP`. UTC ISO date/datetime parameters
have `T`/`Z` removed before the timestamp cast. Datetime projections use
`to_iso8601(CAST(value AS TIMESTAMP)) || 'Z'`; timestamp-without-zone source values
follow the existing UTC contract. Visual YEAR/MONTH/DAY grouping uses
`date_format(date_trunc(...), ...)`; QUARTER adds the explicit `quarter(...)`
label. All forms are pinned by exact SQL tests.

The scalar allowlist is: `sum`, `avg`, `count`, `min`, `max`, `distinct_count`,
`stdev`, `stdevp`, `var`, `varp`, `ifelse`, `coalesce`, `nullIf`, `isNull`,
`isNotNull`, `abs`, `ceil`, `floor`, `decimalToInt`, `toDecimal`, `concat`, `upper`,
`lower`, `strlen`, and datetime-only `toString`. Basic operators retain the shared
expression semantics, with explicit Athena cast types.

Datetime support includes `addDateTime`, boundary-based `dateDiff`, `truncDate`
(except milliseconds), and `extract`. Weeks start on Sunday; date differences
truncate to the requested boundary before `date_diff`, except millisecond
precision. `formatDate` supports fixed numeric tokens `yyyy`, `YYYY`, `yy`,
`MM`, `dd`, `HH`, `hh`, `mm`, `ss`, fractional `S`/`SS`/`SSS`, `a` and UTC
`Z`/`ZZ`, plus quoted literals. `now()` is captured by the shared expression
binder and emitted as a UTC timestamp value. Unsupported functions/arguments,
including `parseDate`, decimal/integer parsing, median/percentile, unimplemented
scalar functions and other format tokens, throw `UNSUPPORTED_FEATURE`; there is
no fallback to another dialect.

| Athena result type | Shared value |
| --- | --- |
| `tinyint`, `smallint`, `int`, `integer`, `bigint` | Number; unsafe integers retain exact wire strings |
| `double`, `float`, `real`, `decimal` (including precision/scale) | Finite number |
| `boolean` | `true` → 1, `false` → 0 |
| `varchar`, `char` (including lengths) | String |
| `date`, `timestamp` | String, preserving wire text |
| Missing `VarCharValue` for a supported type | `null` |

Complex types (`array`, `map`, `struct`/`row`), binary, JSON, intervals,
timezone-bearing timestamps and all unknown types throw `UNSUPPORTED_FEATURE`,
even with no data rows or all-null values. Invalid/nonfinite scalar payloads
throw sanitized `EXECUTION_ERROR`.

Hosted reads validate the projected column names, order, types and guard on
empty results too. Changes in the [precision or scale metadata](https://docs.aws.amazon.com/athena/latest/APIReference/API_ColumnInfo.html)
between pages fail the read. Hosted reads return booleans as booleans and
UTC timestamps as ISO strings, preserving unsafe integers as exact strings.
Decimal results use JavaScript numbers. Expose exact high-precision decimals
as text in the approved source when necessary. Rows flow into the bounded
preparation sink one page at a time.

## Verification

Offline tests exercise real SDK command objects, catalog selection, policy
checks, workgroup controls, typed pages, cancellation, failure handling and
wide projections. Live SQL interpretation, IAM, S3 and individual external
catalogs still require separate approved verification. No tests call AWS.
