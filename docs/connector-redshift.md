# Redshift and Redshift Serverless — issues #271 and #304

[Connect a personal table](personal-connections.md) in **Data sources**. Choose **Redshift (manual)** and enter a cluster or Serverless endpoint. The operator discovery API below is optional.

`redshift-manual` is a Database query connector with its own `redshift` SQL
layer over the existing `pg` 8.23.0 driver (MIT).
Use `redshift` to find provisioned clusters or Serverless workgroups, then
`redshift-manual` for an operator-approved connection. Discovery does not
open the database or establish a right to query it. Even a small read can
start compute. Obtain cost approval before running a live query.

## Discover endpoints

The server entry of `@opensight/query-engine` exports
`discoverRedshiftSources(config, options?)`. Supply a single field such as
`{ regionEnv: 'WAREHOUSE_REGION' }` and set that variable on the server.
The AWS SDK for JavaScript v3 uses its default credential chain. The
discovery clients ignore custom endpoint URLs and make one attempt per page.
Use a restricted operator identity in the intended account and region.

| `options.scope` | Required permission | Result |
| --- | --- | --- |
| `provisioned` | [`redshift:DescribeClusters`](https://docs.aws.amazon.com/redshift/latest/APIReference/API_DescribeClusters.html) | Cluster endpoint with the database name when available |
| `serverless` | [`redshift-serverless:ListWorkgroups`](https://docs.aws.amazon.com/redshift-serverless/latest/APIReference/API_ListWorkgroups.html) | Workgroup endpoint. Choose the database separately |
| `both` (default) | Both permissions | Both lists, or an error if either fails |

Each result contains `kind` (`cluster` or `workgroup`), `identifier`, `engine`
(`redshift`), `connectorId` (`redshift-manual`), `endpoint`, `port` and optional
`databaseName`. Keep the results private. The service skips resources without
an endpoint and excludes usernames, tags, security groups, ARNs and network
details beyond the endpoint. It never infers a database from a namespace.
Use `redshiftSourceConfig(result, envNames)` to validate the manual settings
below. Only operator-supplied environment variable names enter the stored
config. A discovery result cannot change the hosted endpoint allowlist.

Both lists share a 1,000-result limit and a 30-second deadline, which
`options.timeoutMs` may lower. Each list permits 20 pages of 100 resources.
An invalid page, duplicate identifier within a list or repeated pagination
token rejects the call. Errors use `REDSHIFT_INVALID_RESPONSE`,
`REDSHIFT_LIMIT_EXCEEDED`, `REDSHIFT_TIMEOUT`, `REDSHIFT_ACCESS_DENIED` or
`REDSHIFT_REQUEST_FAILED`. Aborting `options.signal` raises
`EXECUTION_CANCELLED`. Every client closes on completion or failure.
Offline tests cover both Apache-2.0 SDK clients at 3.1186.0,
including XML and JSON responses decoded in memory. Live SQL compatibility
requires separate verification on each target.

## Configuration and hosted flow

Library configuration contains environment variable **names** only:
`hostEnv`, `portEnv`, `databaseEnv`, `userEnv`, `passwordEnv`, optional `caEnv`.
For example, `hostEnv: 'REDSHIFT_HOST'` names an operator-provided environment
variable; it does not store the hostname. Unknown config fields or literal
credentials fail with `INVALID_CONNECTOR_CONFIG`; absent environment values
fail with `CONNECTOR_NOT_CONFIGURED`. `caEnv` resolves a PEM CA certificate.

`executeRedshift(request, { config, environment? })` and
`executeConnector('redshift-manual', config, request, environment?)` validate
and plan before opening a socket. QuickSight `REDSHIFT` / `RedshiftParameters`
metadata accepts `Host`, `Port` and `Database`; imported destinations never
supply a connection. The declared database must match the configured database.
The physical table schema is separate (for example, `public`). Cluster-ID
lookup is not implemented. Verified TLS is required; the trusted test option
`allowInsecureLoopback` allows plaintext only for `127.0.0.1` or `::1`.

For the hosted API, operators provision `OPENSIGHT_SOURCE_ENDPOINTS` entries
with `connectorId: 'redshift-manual'`, `id`, `host`, `port`, `database`, `tls`
and optional `tenantColumn`. Omitted `connectorId` still means PostgreSQL and
cannot bind a Redshift source. Creation, rebinding and reads enforce an exact
connector match (`SOURCE_ENDPOINT_DENIED`); migration enforces the same match
(`MIGRATION_UNRESOLVED_SOURCE`). TLS verifies certificates. For Redshift,
operator-configured `tls: false` is restricted to literal loopback addresses.

Register through `PUT /api/sources/:id`, supplying `connectorId`, `endpointId`,
`schema`, `table`, declared OpenSight `columns`, `credentials` and an explicit
`policy`. Credentials use the existing tenant/owner-scoped encrypted-secret
store. Source bindings retain endpoint IDs and table metadata, never plaintext
credentials. Rotation uses `POST /api/sources/:id/rotate` with the expected
version and replacement credentials.

`GET /api/connectors` includes manual Redshift. Source discovery and schema
routes browse registered tables and permitted declared columns; they do not
introspect a cluster catalog. An available matching source enables the existing
browser preparation flow. Preparation stages admitted source rows in DuckDB;
the browser retains the Redshift dialect and connector label while validating
those staged transformations. Source direct/BLAZE visual queries and prepared
visuals use the existing shared processing. Protected-source preparation retains
its existing denial. Native Redshift preparation SQL is not implemented.

## SQL and session contract covered by tests

Identifiers are double quoted, embedded quotes doubled, and names exceeding
127 UTF-8 bytes rejected. Values use `$n` wire parameters. Each connection sends
exactly these setup statements, in order:

```sql
SET TIME ZONE 'UTC'
SET enable_case_sensitive_identifier TO true
SET statement_timeout TO 10000
```

The identifier setting requests preservation of quoted names, including output
aliases. The library has 3-second connection and 10-second query timeouts.
Hosted reads have a 3-second connection cap and a single deadline of at most
10 seconds covering setup and rows. They stream pg row events without collecting
an additional result array. Cancellation closes the dedicated connection; no
PostgreSQL backend-PID query, cancellation function, transaction or SQL cursor
is used. Both paths close their connection after every operation. Driver errors
are sanitized to `EXECUTION_ERROR` (library) or `PREP_EXECUTION_FAILED` (hosted),
without server messages, hosts, usernames or passwords.

Generated SQL tests pin:

- `TO_CHAR(DATE_TRUNC(...))` for year/quarter/month/day grouping; UTC ISO
  millisecond `TO_CHAR` projection for datetime source and post-processing rows.
- `DATEADD`, `DATEDIFF` and `DATE_PART` date operations. Week truncation uses
  a one-day shift around `DATE_TRUNC('week', ...)` to request Sunday boundaries;
  week differences divide the truncated day difference by seven.
- Fixed numeric date-format tokens (`yyyy`, `YYYY`, `yy`, `MM`, `dd`, `HH`,
  `hh`, `mm`, `ss`, `S`, `SS`, `SSS`, `a`) and UTC `Z`/`ZZ` offsets.
  Other format tokens fail with `UNSUPPORTED_FEATURE`.
- Explicit `ORDER BY ... ASC NULLS FIRST` for grouped visual dimensions.
- An allowlist of shared PostgreSQL forms for ordinary aggregates, conditional,
  numeric and string functions; new PostgreSQL functions are not enabled
  implicitly. Redshift rounding uses a sign/floor expression. String literals
  and parameters use `VARCHAR(65535)` casts to avoid the default cast width.

`parseDate`, `parseDecimal`, `parseInt`, `median`, `percentile`, `mod` and
non-datetime `toString` fail with `UNSUPPORTED_FEATURE`. No `MAKE_TIMESTAMP`,
PostgreSQL `REGEXP_MATCH` array extraction or DuckDB `STRFTIME` is emitted.
Table and level-aware calculations retain shared post-processing.

Native-name and result-OID mappings are explicit:

| Native family | OpenSight representation |
| --- | --- |
| SMALLINT / INTEGER / BIGINT | INTEGER; unsafe-size integers remain exact strings |
| DECIMAL / NUMERIC / REAL / DOUBLE PRECISION | DECIMAL; nonfinite values rejected |
| BOOL / BOOLEAN | BOOLEAN in hosted rows; 1/0 in library result rows |
| CHAR / VARCHAR / TEXT | STRING |
| DATE / TIMESTAMP / TIMESTAMPTZ | DATETIME; hosted datetime projection uses UTC ISO text |
| TIME / TIMETZ | STRING, preserving wire text without inventing a calendar date |
| SUPER / GEOMETRY / GEOGRAPHY / HLLSKETCH / VARBYTE | `UNSUPPORTED_FEATURE` |
| Any unrecognized native type or OID | `UNSUPPORTED_FEATURE` |

Result types are checked even for NULL values and empty resultsets. Declared
hosted schemas accept only OpenSight column types; declaring an unsupported
native column as STRING does not bypass the wire-type check. The native-name
mapping is available as `redshiftType` for schema adapters, not automatic
catalog discovery.

## Security, bounds and verification limits

The library executor streams `pg` array-mode row events with raw-string type
parsers, without a driver result array (#303). Its hard result caps are
**100,000 rows**, **64 MiB cumulative raw values**, and **16 KiB per cell**.
`RedshiftExecuteOptions.maxRows`, `maxBytes`, and `maxCellBytes` may only lower
these caps; each must be a positive safe integer, otherwise `INVALID_INPUT`
is raised before connecting. Strings count as UTF-8 bytes before conversion;
NULL counts as zero bytes. The cell cap uses the same magnitude as the existing
BLAZE 16,384-character row intake bound, conservatively in bytes per cell.
These are value budgets, not a measurement or guarantee of JavaScript heap usage.

Any breach immediately closes the dedicated connection and raises a sanitized
`EXECUTION_ERROR`; no partial rows or aggregate are returned. Shared
post-processing still selects source rows without a SQL `LIMIT` and runs only
after the entire result has passed these budgets. Unsupported field types are
still rejected for empty results. A separate 10-second streaming timer avoids
`pg`'s built-in query timeout callback, which would re-enable row accumulation;
session queries retain their own 10-second timeout.

Hosted reads validate current RLS/CLS and immutable tenant predicates before
socket access. The SQL guard checks each row's combined text length using
`VARCHAR(65535)` and suppresses oversized payloads. A `maxRows + 1` sentinel,
row intake checks and the existing sink budgets enforce row/text/memory bounds.
The current policy and revisions also govern cached reads and rotation.

Root-suite tests use actual loopback PostgreSQL-v3 startup, authentication,
parameter binding, result fields/rows and error packets through `pg`. The hosted
harness evaluates a narrow SELECT subset with SQLite so missing tenant/RLS
predicates would leak fixture rows and fail assertions. Tests cover creation,
browsing, dataset preparation, visual queries, cache equality, security bypass
attempts, endpoint matching/migration, rotation, bounds, cancellation and errors.
Exact SQL and session statements are asserted independently.

The harness proves wire flow, fixture filtering and generated SQL text. It does
**not** prove live-cluster SQL semantics, collation, rounding or timezone parity,
TLS interoperability, or server-side cancellation completion. No AWS calls,
external database connections, deployment or publication were performed. The
rebuilt static demo remains a local artifact requiring a hosted API for sources;
visual fidelity is not measured.
