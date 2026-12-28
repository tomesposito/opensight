# Issue #8 Phase A: connector registry

`@opensight/query-engine` and its browser export expose the same frozen,
typed connector registry and strict validator. Unknown connectors, missing fields,
unknown fields, incompatible options and invalid values produce named
`ConnectorError` diagnostics. Validation never echoes supplied values.

[Personal database connections](personal-connections.md) use encrypted, owner-only settings.
Registry settings for operators store environment variable **names**, never secret values.
S3 additionally stores plain bucket/key/prefix strings.
Database schemas use `hostEnv`, `portEnv`, `databaseEnv`, `userEnv`, `passwordEnv`
and optional `caEnv`. PostgreSQL uses `connectionEnv`. SaaS schemas use
`endpointEnv` and `tokenEnv`. AWS stub schemas use `regionEnv`, `resourceEnv`, and
`credentialsEnv`. Athena requires `regionEnv`, `databaseEnv`,
`workGroupEnv` and `outputLocationEnv`. An existing federated catalog can be
selected with `catalogEnv` on the hosted read path. Snowflake uses
`accountEnv`, `databaseEnv`, `warehouseEnv`, `roleEnv` and `tokenEnv`.
RDS, Aurora and Redshift discovery use `regionEnv` and the AWS SDK default
credential chain. S3 uses `regionEnv`, `accessKeyIdEnv`, `secretAccessKeyEnv` and optional
`sessionTokenEnv` with plain `bucket`, `key` and optional `prefix`. These
configuration contracts are not evidence
of authentication or vendor API compatibility. `connectConnector` validates and
returns availability; it never performs I/O or claims a successful connection.

| Module / connectors | Dialect | Connection semantics |
| --- | --- | --- |
| File (CSV, TSV, JSON, XLS, XLSX) | DuckDB | Local or authenticated staging; static demo requires an API |
| MySQL | MySQL | Personal and operator-approved hosted sources and library executor; see [MySQL](connector-mysql.md) |
| PostgreSQL | PostgreSQL | Personal and operator-approved hosted sources; no local self-serve setup |
| MariaDB | MySQL | Personal and operator-approved hosted sources and library executor; see [MariaDB](connector-mysql.md) |
| Redshift (manual) | Redshift | Personal and operator-approved hosted sources and library executor; loopback verified, live verification pending; see [Redshift](connector-redshift.md) |
| SQL Server, Presto, Trino, Spark, Teradata | None | Not yet implemented |
| Snowflake | Source SELECT only | [Programmatic and OAuth token reads](connector-snowflake.md) through the SQL API, offline transport checks |
| Salesforce, GitHub, Twitter, Jira, ServiceNow | None | Needs a hosted connector implementation |
| Athena | Athena (Presto/Trino forms) | Hosted table reads and library visual execution with workgroup limits, offline SDK checks, live verification pending. see [Athena](connector-athena.md) |
| S3 | DuckDB file pipeline | Operator-allowlisted hosted source snapshots and bounded prefix browse; fake SDK coverage, live AWS verification pending; see [S3](connector-s3.md) |
| RDS auto-discovery, Aurora | None (discovery, not a query dialect) | Library discovery service over the RDS API: engine classification into the manual connectors, endpoints and identifiers only, never credentials; fake SDK coverage, hosted provisioning and live AWS verification pending; see [RDS discovery](connector-rds-discovery.md) |
| Redshift auto-discovery | None | Provisioned and Serverless discovery through their respective AWS APIs. See [Redshift](connector-redshift.md) |
| S3 Analytics, IoT Analytics | None | Needs a hosted connector implementation; no AWS calls |

There are 23 gallery entries: separate Redshift discovery/manual entries plus
Aurora and Trino. Manual Redshift has a dedicated dialect with explicit SQL and
wire tests; those tests do not establish live-cluster equivalence. See [cloud source setup](cloud-sources.md) for grants, cost
controls, verification evidence and unsupported engines. SaaS entries and the remaining AWS stubs share their respective schema
families intentionally, pending hosted implementations. Athena has its own
environment-name schema and dedicated SQL/type allowlists. S3 uses the existing
upload/prep parser, including the XLSX uncompressed-size guards, with no AWS
execution capability in the static demo. CLF is deferred beyond the
Phase A CSV/TSV/JSON/Excel scope. Per-connector tests cover validation, state and
explicit dialect availability; unsupported SQL never falls back to another engine.
