# Data sources gallery

In a hosted workspace with author access, open **Data → Data sources →
Create data source**. Search for your engine, choose it and select **Next**.

| Database or service | Choose |
| --- | --- |
| Amazon RDS for PostgreSQL or Aurora PostgreSQL | PostgreSQL |
| Amazon RDS for MySQL or Aurora MySQL | MySQL |
| Amazon RDS for MariaDB | MariaDB |
| Amazon Redshift provisioned or Serverless | Redshift (manual) |
| Athena and existing federated catalogs | Athena |
| Snowflake | Snowflake |

## Connect your own table

1. Choose **New connection** if saved sources appear. Enter your
   [connection details](personal-connections.md). For Snowflake, use
   your account identifier, warehouse, role and a programmatic or OAuth token.
2. Review potential charges. With approval, check the consent box and
   choose **Test connection**. Testing and browsing can incur charges.
3. Choose a database, then a schema if shown. Choose a table or view.
   Each list shows up to 200 names. Use **Enter names manually** if you
   have access to a table but cannot list it.
4. Give the source a unique name of up to 128 letters, digits, underscores
   or hyphens. Choose **Save source** to check the fields and save the
   connection to your account.
5. Review the fields. **Preview data** requests up to ten rows.
   **Create dataset** opens data preparation, which can run another preview.
   Save your prepared dataset there. Providers can charge for each read.

Choose **Manage** beside a personal source to update credentials or remove
the connection. For a saved or operator-approved source, choose it under
**Configured source** and select **Select** to open preparation.
If an approved table is missing, ask the operator to check your grant.

The static demo shows the connector choices without requesting credentials.
In the standalone gallery, **Show unavailable connectors** reveals the
full registry. Search and category matches respect that toggle.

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
