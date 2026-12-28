# Personal database connections

Hosted authors can [choose a table or view](connector-gallery.md) using
their own credentials. Each source is bound to one owner and one object.
Use another source for a different target. Existing operator grants continue
to work independently. Personal connections are unavailable in embedded
sessions, local file workspaces and the static demo.

## Before connecting

Use read-only access. Get cost approval before testing. Metadata calls can
start compute, and limiting the number of rows displayed does not bound
the work a provider performs. OpenSight does not provision resources.

| Connector | What to enter |
| --- | --- |
| [PostgreSQL](images/postgresql-source-setup.png), including RDS and Aurora | Public DNS hostname, initial database such as `postgres`, username and password. Port 5432 |
| [MySQL](images/mysql-source-setup.png), including RDS and Aurora, or [MariaDB](images/mariadb-source-setup.png), including RDS | Public DNS hostname, initial database such as `information_schema`, username and password. Port 3306 |
| [Redshift (manual)](images/redshift-source-setup.png) | Public provisioned cluster or Serverless workgroup DNS hostname, initial database such as `dev`, username and password. Port 5439 |
| [Snowflake](connector-snowflake.md) | Organization-account identifier, warehouse, role and programmatic or OAuth access token |
| [Athena](images/athena-source-setup.png) | Region, workgroup, catalog such as `AwsDataCatalog`, S3 result location, access key ID, secret access key and session token for temporary credentials |

For Athena, use an enabled engine v3 workgroup with the required scan
limit and matching results location. The personal identity needs permission
to inspect the workgroup, catalog and selected table. Reads additionally
require query execution, results, data and S3 access. OpenSight uses the
supplied credentials for these operations without falling back to the
server role. See [Athena limits](connector-athena.md).

## How access works

Testing and browsing use authenticated POST requests. The server generates
the statements or metadata requests and discards the settings after each
request. Setup keeps credentials in memory until you save, go back to
connection details or close the dialog. Saving checks the selected object
and obtains the field names and types from the provider before encrypting
the settings on the server. A saved source cannot be shared or embedded.

In **Data sources**, choose **Manage** to preview or update a personal
source. Choose **Update credentials**, enter a replacement login and choose
**Test and update**. The server checks the same object and column definitions
before replacing the credentials and invalidating cached reads. A failed
check leaves the old credentials in place. Existing datasets keep the same
source ID. If the columns changed, create a new source.

Confirm **Remove connection** to retire the source and remove its stored
credentials. Dependent datasets lose access. Revoke the credentials at the
provider separately if they should no longer work there.

## Network requirements for operators

Database drivers require a public hostname, a standard port and verified
TLS. The server checks resolved addresses, rejects private and special
destinations, pins a validated address for the connection and checks the
certificate against the original hostname. Install the issuer in the server
trust store if needed, for example with `NODE_EXTRA_CA_CERTS` for the
appropriate RDS CA bundle. Use operator-managed sources for private routes.

The included serverless network has IPv6 internet egress on TCP 443 and
465 by default. Snowflake and Athena need reachable HTTPS endpoints.
Direct PostgreSQL, MySQL, MariaDB and Redshift connections need an explicit
network rule. In private deployment configuration, scope an
`aws_vpc_security_group_egress_rule` on the network module's
`lambda_security_group_id` to the approved destination IPv6 range and
the one database port. Allow the application's source range at the database
and verify the route and TLS trust. Keep unrelated destinations closed.
An IPv4-only endpoint needs a separately approved connectivity plan.
Saving credentials cannot add routes or change security groups.

See [D-112](itd/D-112-personal-connections.md) and
[local verification](phase8-cloud-source-checks.md) for scope and evidence.
