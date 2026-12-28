# Cloud database checks

The fresh Linux single-file demo and the previous Help Center reference
matched pixel for pixel on the sample chart at 1440 × 1000. This compares
two local artifacts only. The [source picker](images/data-sources.png)
adds Athena and Snowflake, plus engine hints for RDS, Aurora and Redshift.
At 390, 768 and 1280 pixels the search and grid fit the dialog width.
The [Athena](images/athena-source-setup.png) and
[Snowflake](images/snowflake-source-setup.png) screens show the cost
warning and keep selection disabled without a registered table.
The capture visited both screens and the MySQL and Redshift setup
screens without page errors or external requests. The refreshed README
tour has 272 frames.

Hosted tests exercise grant registration over HTTP, direct and cached
reads, prepared charts, denial and revocation using synthetic provider
responses. A separate read-only PostgreSQL 16 session confirmed TLS in
`pg_stat_ssl`. Direct and cached reads returned the same two synthetic rows
and the chart sum was 30. The operator-only Aurora replay classified an earlier cluster
response as PostgreSQL without printing identifiers or opening a socket.
No claim of live cloud connectivity follows from these tests.
See [cloud source coverage](cloud-sources.md) for remaining checks.
