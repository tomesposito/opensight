# Reading Snowflake tables

In a hosted workspace, authors can connect a personal table or view, or
select a table approved by their operator. Both paths use the
[Snowflake SQL API](https://docs.snowflake.com/en/developer-guide/sql-api/reference).
You need Snowflake access even when your account is hosted on AWS.

## Before enabling a read

A connection test, preview, diagnostics sample, refresh or chart can start warehouse compute
and incur charges. Get cost approval before enabling a grant or testing a
live connection. Use a dedicated read-only role, a small warehouse with
auto-suspend and a [resource monitor](https://docs.snowflake.com/en/user-guide/resource-monitors).
Credit thresholds can be exceeded while a warehouse suspends. Row limits
and timeouts cannot guarantee a free query.

## Connect your own table

1. In **Data → Data sources**, choose **Create data source → Snowflake → Next**.
   If a list appears, select **New connection**. To reuse an existing table,
   choose it under **Saved sources** and select **Select**.
2. Enter your [organization-account identifier](https://docs.snowflake.com/en/user-guide/admin-account-identifier)
   without the domain. Replace underscores in the account URL with hyphens.
   Enter the warehouse and role. The role needs usage on the warehouse,
   database and schema and select on the chosen object.
3. Paste a role-limited [programmatic access token](https://docs.snowflake.com/en/user-guide/programmatic-access-tokens)
   or [OAuth access token](https://docs.snowflake.com/en/developer-guide/sql-api/authenticating).
4. Review possible charges and authorize the test and reads. Choose
   **Test connection**. OpenSight checks warehouse and role access before
   listing databases. Choose a database, schema and table or view. If your
   role cannot list an object, choose **Enter names manually**. Use ordinary
   unquoted names. OpenSight converts them to uppercase.
5. Enter a unique source name and choose **Save source**. A generated
   query with `LIMIT 0` checks the fields before OpenSight stores your
   encrypted settings. If the request was interrupted, check saved sources
   before trying again.
6. Check the field names and types. **Preview data** requests up to ten
   rows. **Create dataset** opens preparation and can start another read.

For an expired token, choose **Manage → Update credentials** on the saved
source, paste a new token and choose **Test and update**. The source and
its dependent datasets keep their IDs. Removing a connection is separate
from revoking a token in Snowflake. See [personal connections](personal-connections.md).

Use a view to expose up to 256 supported fields with distinct uppercase
names, each at most 128 characters. For connection failures, check that
the workspace can reach the public account over HTTPS. The included
serverless stack uses IPv6 for public requests. On AWS, ask your Snowflake
administrator to check [dual-stack access](https://docs.snowflake.com/en/sql-reference/parameters#enable-dual-stack-load-balancer)
and permitted network ranges. The form makes no network or account changes.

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

Use the exact stored case of the database, warehouse and role. Use simple
identifiers beginning with a letter or underscore. The remaining characters
can include digits and dollar signs.

Use uppercase ASCII names for the schema, table and every column, including
the tenant column. Snowflake's
[`QUOTED_IDENTIFIERS_IGNORE_CASE` setting](https://docs.snowflake.com/en/sql-reference/identifiers-syntax)
can silently direct a mixed-case name to another object. The SQL API cannot
override this setting. OpenSight rejects ambiguous names before making a
request. For a mixed-case table, grant access to an approved view with
uppercase names. Data values keep their original case.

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
  A list condition binds each value to a separate equality joined with OR.
- Submit one generated `SELECT` with a server timeout and no submission
  retries. Limit the entire read to 10 seconds or the caller's shorter
  deadline. Cancel a pending statement by its validated handle on a
  best-effort basis. If the initial response never arrives, the server
  timeout still applies.
- Check [result metadata and partition counts](https://docs.snowflake.com/en/developer-guide/sql-api/handling-responses)
  against the projection, including empty results. Enforce the caller's
  row and character limits, a 100,000-row ceiling, 1,000 partitions and
  64 MiB of decoded responses. Only an explicit diagnostic sample may
  consume a probe row. An error on any partition fails the entire read,
  even if its row count matches. Discard all staged results on any error.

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
