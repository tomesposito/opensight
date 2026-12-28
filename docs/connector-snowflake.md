# Reading Snowflake tables

OpenSight can read one approved table or view through the
[Snowflake SQL API](https://docs.snowflake.com/en/developer-guide/sql-api/reference).
This includes Snowflake accounts hosted on AWS. Authentication uses Snowflake
OAuth. AWS credentials alone do not grant access. The server reads the
selected columns under the source policy and hands those rows to OpenSight
for preparation and analysis. There is no free-form SQL input.

## Before enabling a read

A preview, diagnostics sample, refresh or chart can start warehouse compute
and incur charges. Get cost approval before enabling a grant or testing a
live connection. Use a dedicated read-only role, a small warehouse with
auto-suspend and a [resource monitor](https://docs.snowflake.com/en/user-guide/resource-monitors).
Credit thresholds can be exceeded while a warehouse suspends. Row limits
and timeouts cannot guarantee a free query.

## Operator configuration

Create a scoped `snowflake` grant in the hosted server's
`OPENSIGHT_WAREHOUSE_SOURCES` configuration only after approval. Pin the
owner, tenant, namespace, schema, relation, typed columns and any tenant
column. Enable `allowBillableReads` explicitly. The grant's `config` stores
only environment variable names.

| Field | Server value |
| --- | --- |
| `accountEnv` | [Organization-account identifier](https://docs.snowflake.com/en/user-guide/admin-account-identifier) in its single DNS label form, with dashes in place of underscores |
| `databaseEnv` | Database name |
| `warehouseEnv` | Warehouse name |
| `roleEnv` | Role authorized to use the warehouse and read the table |
| `tokenEnv` | [OAuth access token](https://docs.snowflake.com/en/developer-guide/sql-api/authenticating) issued for that account and role |

Use the exact stored case of the database, warehouse, role, schema, table and
column names. Ordinary Snowflake names are generally uppercase. For the
database, warehouse and role, use simple identifiers beginning with a letter
or underscore. The remaining characters can include digits and dollar signs.
OpenSight constructs the account HTTPS origin and refuses redirects. Custom
hosts, PrivateLink URLs and account locator URLs are unsupported. The
operator supplies a fresh OAuth token when needed and reloads the server
configuration. The application never refreshes tokens on its own.

The source owner registers the grant ID, connector ID and policy. Registration
checks scope and configuration offline. A successful read is separate
evidence of provider access. A changed target requires a new binding.

## Read contract

The server library exports `validateSnowflakeConnection` for offline checks
and `streamSourceSnowflake(read, connection, limits, sink, control)` for
execution. Use the latter only with trusted server settings. Its caller
must enforce grant scope, cost authorization and the lifetime of any cache.

- Resolve permissions, validate projected columns and combine the immutable
  tenant condition with row rules before contacting Snowflake. Quote
  identifiers, use UTF-8 comparisons for string predicates and send values
  as [typed bindings](https://docs.snowflake.com/en/developer-guide/sql-api/submitting-requests).
- Submit one generated `SELECT` with a server timeout and no submission
  retries. Limit the entire read to 10 seconds or the caller's shorter
  deadline. Cancel a pending statement by its validated handle on a
  best-effort basis. If the initial response never arrives, the server
  timeout still applies.
- Check [result metadata and partition counts](https://docs.snowflake.com/en/developer-guide/sql-api/handling-responses)
  against the projection, including empty results. Enforce the caller's
  row and character limits, a 100,000-row ceiling, 1,000 partitions and
  64 MiB of decoded responses. Only an explicit diagnostic sample may
  consume a probe row. Discard all staged results on any error.

Supported columns include text, Boolean, fixed-point numbers, floating-point
numbers, dates and timestamps. Integer columns require scale zero. Large
integers keep their decimal text when they exceed the safe JavaScript integer
range. Decimal columns use OpenSight's finite-number semantics. Dates and
timestamps become UTC ISO values with millisecond precision. Timestamps
without a time zone are treated as UTC. For other types, expose supported
scalar columns through an approved view.

## Verification

Offline tests exercise the HTTP request and response boundary with synthetic
data, including polling, pagination, cancellation and denied access. They
establish no live Snowflake connection, account permissions or billing status.
