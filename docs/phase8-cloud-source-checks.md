# Cloud database checks

The rebuilt Linux single-file demo matches the previous connector release
pixel for pixel on the sample chart at 1440 × 1000. The [picker](images/data-sources.png)
shows product artwork, including the Snowflake symbol and AWS service icons.
Compared with the prior gallery, the tiles have distinct graphics and the
[Athena setup](images/athena-source-setup.png) omits the empty selector and
disabled action. The demo never asks for credentials. The search, grid and
hosted Snowflake form fit at 390, 768 and 1280 pixels without horizontal
overflow. Narrow screens stack the fields. The README tour has 272 frames.

A separate local browser run used the hosted client with intercepted,
synthetic session and API responses. The [new connection form](images/snowflake-source-setup.png)
opens directly with no saved sources. An invalid host and a missing consent
both blocked submission. A rejected token showed safe recovery guidance.
A successful retry showed [example fields](images/snowflake-connected.png)
before preparation, cleared the token and updated the source list. Reopening
the dialog allowed both a new connection and reuse of the saved table.
Neither browser run contacted a live warehouse.

Hosted tests exercise grant registration over HTTP, direct and cached
reads, prepared charts, denial and revocation using synthetic provider
responses. A separate read-only PostgreSQL 16 session confirmed TLS in
`pg_stat_ssl`. Direct and cached reads returned the same two synthetic rows
and the chart sum was 30. The operator-only Aurora replay classified an earlier cluster
response as PostgreSQL without printing identifiers or opening a socket.
No claim of live cloud connectivity follows from these tests.
See [cloud source coverage](cloud-sources.md) for remaining checks.
