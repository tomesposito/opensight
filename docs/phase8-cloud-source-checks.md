# Cloud database checks

The rebuilt Linux single-file demo matches the preceding Snowflake phase
pixel for pixel on the sample chart at 1440 × 1000. The [picker](images/data-sources.png)
keeps the product icons. The demo explains hosted requirements and never
requests credentials. The grid and all six hosted setup forms fit at 390,
768 and 1280 pixels. The [catalog](images/database-catalog.png) keeps
table names readable beside the selection controls and stacks fields on
narrow screens. The rebuilt README tour has 272 frames.

A local browser session used the authenticated hosted API with a synthetic
Snowflake service. Consent gated the test. The author browsed databases,
schemas and tables, saved a source, checked [fields](images/snowflake-connected.png)
and [sample rows](images/database-preview.png), replaced credentials in
[Manage](images/database-manage.png), canceled removal and opened the table
in data preparation. The token stayed out of browser storage.
Loopback TLS harnesses exercised the PostgreSQL and MySQL clients across
the four relational connectors. Athena used synthetic SDK responses.
No hosted cloud database was contacted.

Hosted tests exercise grant registration over HTTP, direct and cached
reads, prepared charts, denial and revocation using synthetic provider
responses. A separate read-only PostgreSQL 16 session confirmed TLS in
`pg_stat_ssl`. Direct and cached reads returned the same two synthetic rows
and the chart sum was 30. The operator-only Aurora replay classified an earlier cluster
response as PostgreSQL without printing identifiers or opening a socket.
No claim of live cloud connectivity follows from these tests.
See [cloud source coverage](cloud-sources.md) for remaining checks.
