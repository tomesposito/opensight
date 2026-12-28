# Data sources gallery

Choose **Data → Data sources**. Choose **Create data source**.
To connect your own Snowflake table in a hosted workspace, select
**Snowflake → Next**. Choose **New connection** if saved sources appear.
Enter the account identifier, warehouse, role, database, schema and table
or view. Paste a programmatic or OAuth access token. After cost approval,
choose **Test and connect**. Even the zero-row test can use Snowflake credits.
Review the fields and choose **Open data preparation**.
See [Snowflake setup and troubleshooting](connector-snowflake.md).

To use an existing database connection, ask your workspace operator to
register a table for your account if needed. Then follow these steps.

1. Search for your database or service. Pick the connector that matches its engine.
2. Choose **Next** and select your table under **Configured source**.
3. Choose **Select** to open data preparation. Confirm your provider's costs
   before you preview data, build a chart or refresh a dataset.

| Database or service | Choose |
| --- | --- |
| Amazon RDS for PostgreSQL or Aurora PostgreSQL | PostgreSQL |
| Amazon RDS for MySQL or Aurora MySQL | MySQL |
| Amazon RDS for MariaDB | MariaDB |
| Amazon Redshift provisioned or Serverless | Redshift (manual) |
| Approved Athena tables and existing federated catalogs | Athena |
| Snowflake on AWS | Snowflake |

If the table is missing, check the workspace and account, then ask your
operator to check the grant. Operator credentials stay on the server.
The static demo lets you explore setup with connections
disabled. In the standalone gallery, **Show unavailable connectors**
reveals the full registry. Search and category matches respect that toggle.

The default fixture API enables a [local file workspace](local-data.md): upload
files up to 8 MiB, inspect their expiry and choose **Prepare this upload**.
After saving a prep pipeline, **Build a chart** opens its fields in Author.
Credentialed connector validation stays disabled. PostgreSQL stays behind the
toggle in local mode: the missing capability is an operator-provisioned hosted
source, not merely an API process.

The hosted picker lists only available, matching raw sources. A
prepared dataset, an API client or a failed lookup cannot enable **Select**.
The standalone gallery links the first matching source to preparation.
See [the operator guide](cloud-sources.md) for access rules, coverage and
limits. Every database and region needs its own connectivity verification.

The hosted app exposes this mode to users with build capability. Its file form
sends selected bytes to the authenticated upload API, reports actual staged row
counts and column types, and clears earlier success when a different file is
selected. The file extension selects the initial format; the format can be
changed explicitly. CSV delimiters can be detected or chosen, and Excel worksheet
selection is available. Invalid uploads show the API's named error. Configuration
metadata uses server environment variable names, never credential values.

See [registry](connector-registry.md), [file staging and API](connector-file-upload.md)
and [MySQL](connector-mysql.md) for supported semantics and limits. The static
artifact is `packages/web/dist/opensight-demo.html`, rebuilt using
`npm run build:demo --workspace @opensight/web`. It is a local preview, not a
deployed server.

[S3](connector-s3.md) supports hosted ingestion and prefix browsing
through the API. Operators can run [RDS and Aurora discovery](connector-rds-discovery.md)
and [Redshift discovery](connector-redshift.md) from the server library.
Discovery gives operators endpoint information. Credentials and registration
are separate steps. The gallery never scans an AWS account.
