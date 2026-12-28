# Connect a hosted database

Choose the engine your database runs. OpenSight reads approved tables and
uses the shared preparation engine for transformations and charts. Operator registration
validates the configuration offline. Authors can also
[connect a personal Snowflake table](connector-snowflake.md#connect-your-own-table)
with a token and an explicitly authorized, potentially billable metadata query. A successful preview proves a particular
source can return rows. Test other engines, versions and networks separately.

## Coverage and evidence

| Source | Connection method | Evidence for this phase |
| --- | --- | --- |
| PostgreSQL, including RDS and Aurora PostgreSQL | PostgreSQL wire protocol | Local TLS PostgreSQL integration. Aurora cluster metadata replay only |
| RDS MySQL, Aurora MySQL and RDS MariaDB | [MySQL or MariaDB](connector-mysql.md) | Real client against loopback protocol harnesses, TLS settings checked |
| Redshift provisioned and Serverless | [Manual Redshift](connector-redshift.md) | Loopback driver tests and SDK discovery with recorded-format synthetic responses |
| Athena | [Athena query API](connector-athena.md) | Generated SQL, SDK command doubles and hosted preparation |
| Snowflake on AWS | [Snowflake SQL API](connector-snowflake.md) | Synthetic token and OAuth requests, column checks, partitioned reads and hosted preparation |
| Approved files in S3 | [S3 import](connector-s3.md) | SDK doubles and file staging |

No live cloud query was run for this change. The RDS and Redshift discovery
libraries return candidate endpoints. They cannot test connectivity, create
credentials or register a source. See [RDS discovery](connector-rds-discovery.md).

For RDS or Aurora, use the matching engine in `OPENSIGHT_SOURCE_ENDPOINTS`.
Set `connectorId` to `postgresql`, `mysql` or `mariadb`. Use the DNS endpoint
and its actual port, verified TLS and a read-only login. Load the appropriate
[Amazon RDS CA bundle](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html)
in the server trust store. For Redshift use `redshift-manual` and its
cluster or workgroup endpoint. Follow the corresponding driver guide
for the encrypted source registration flow. Never grant access to the
OpenSight metadata database as a data source.

## Which other databases can I use?

An existing [Athena federated catalog](https://docs.aws.amazon.com/athena/latest/ug/federated-queries.html)
can expose data from services such as DynamoDB, DocumentDB, OpenSearch,
Neptune, Timestream, SQL Server, Oracle and Db2. Select Athena and pin
`catalogEnv` in the grant. No native driver or per-service compatibility
is implied. Each catalog needs an accessible table, supported scalar
types, simple non-reserved identifiers and working parameterized reads.
Complex or nested data may need a projection prepared upstream. If no
driver or compatible catalog exists, export a supported file for upload.

## Register an operator-approved Athena or Snowflake table

**Check costs before enabling reads.** An Athena scan can cost money even
if canceled. S3, catalog, network, source, Lambda and Snowflake warehouse
charges may apply. A small result, a timeout or a scan limit cannot ensure
a free query. Use dedicated least-privilege accounts and an approved budget.
Review [Athena pricing](https://aws.amazon.com/athena/pricing/) and
[Snowflake resource monitors](https://docs.snowflake.com/en/user-guide/resource-monitors).

1. Leave `OPENSIGHT_WAREHOUSE_SOURCES` unset until the operator has approval.
   The default is an empty array. The application never provisions a provider
   account, catalog, workgroup, warehouse, route or IAM policy.
2. Configure an entry on the hosted server for one tenant, namespace, user
   and table. Use a read-only view if access should cover only part of a
   database. An approved owner can register the full declared projection.
   Add `tenantColumn` for a shared table. It must name a declared string
   column. OpenSight always ANDs it with the owner's row policy.
3. Populate server variables referenced by the grant. Keep AWS region,
   execution identity and account fixed. For Athena, use an engine version 3
   workgroup with an enforced per-query scan cutoff and restricted S3
   result access.
   Match the database to the grant schema. For Snowflake, specify a dedicated
   role, database and warehouse, and keep the OAuth token on the server.
4. After approval, set `allowBillableReads` to true on the grant and reload
   the server. Missing or false consent rejects the configuration. The
   illustrative grant below is deliberately disabled.

```json
[
  {
    "id": "reporting",
    "connectorId": "athena",
    "tenantId": "example",
    "namespaceId": "analysis",
    "userId": "author",
    "allowBillableReads": false,
    "schema": "reports",
    "table": "monthly_totals",
    "columns": [
      { "name": "region", "type": "STRING" },
      { "name": "amount", "type": "DECIMAL" }
    ],
    "config": {
      "regionEnv": "REPORT_REGION",
      "databaseEnv": "REPORT_DATABASE",
      "workGroupEnv": "REPORT_GROUP",
      "outputLocationEnv": "REPORT_RESULTS"
    }
  }
]
```

For a federated catalog add `"catalogEnv": "REPORT_CATALOG"` to the Athena
config. For Snowflake, use `"connectorId": "snowflake"` and replace the
entire config object with the following. Use uppercase ASCII names for
the schema, table and all declared columns. For the same example these
would be `REPORTS`, `MONTHLY_TOTALS`, `REGION` and `AMOUNT`. Mixed-case
quoted identifiers need a view with supported names.

```json
{
  "accountEnv": "REPORT_ACCOUNT",
  "databaseEnv": "REPORT_DATABASE",
  "warehouseEnv": "REPORT_WAREHOUSE",
  "roleEnv": "REPORT_ROLE",
  "tokenEnv": "REPORT_OAUTH_TOKEN"
}
```

5. Register the source as the approved owner with build permission using
   `PUT /api/sources/monthly`. The example assumes every declared row and
   column is approved for the owner. Match the connector ID to the grant.

```json
{
  "connectorId": "athena",
  "grantId": "reporting",
  "policy": { "rowLevel": false, "rowRules": [] }
}
```

6. Sign in again after policy changes. In **Data → Data sources**, choose
   **Create data source**, select the connector and choose **Next**.
   Select the registered source. Only after cost approval, preview a
   synthetic table and verify the expected values and row count against
   the source. Use **Save pipeline** to keep the preparation.

## Operating limits

A binding stores the declared schema, grant reference and target digest.
Moving the target, role, column set or grant scope requires a new binding.
Rotate OAuth credentials in the server environment. Revoke by removing
the grant and reloading all servers. A change of AWS principal or account
requires retiring the old binding and issuing a new grant ID. The default
AWS identity is resolved at execution and cannot be inferred from the
catalog name. Disable previous processes before reusing a deployment.

Source reads enforce permissions before contacting a provider. Protected
inputs retain the existing preparation restrictions. Cache refresh reads
the granted projection with the tenant predicate and checks user policy
on cache access. It never writes back to the provider. Existing file-only
dashboard grants remain file-only. In serverless mode, warehouse results
must fit inline. Larger replies fail with `WAREHOUSE_INLINE_RESULT_REQUIRED`.
Network egress and provider access must be reviewed separately before any
managed deployment. No public endpoint access or live IAM change ships here.
