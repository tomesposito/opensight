# Dependency maintenance (#349–#354)

The November dependency batch updates setup-node to 7.1.0, mysql2 to 3.24.6,
and the S3, Scheduler, SQS and S3 presigner AWS clients to 3.1177.0. The
lockfile resolves exact installed versions; the existing tslib override remains.
Changed npm packages retain MIT or Apache-2.0 licenses. The setup-node action
remains pinned by commit, with its version and MIT license in the action inventory.

The full-app embed entry imports the ordinary application, including its pinned
fixture previews. A clean API build runs before the web workspace's fixture step.
The embed build therefore regenerates those existing fixture inputs itself before
bundling any entry. Fixture hashes are still validated, and no network access or
source connection is added. Generated files remain ignored local build outputs.

These are dependency and build maintenance changes with no new product behavior.
Validation uses a clean checkout without generated fixture files, the complete
root test suite and rebuilt static demo. CI also validates the isolated Postgres
path, exact runtime packaging, release licenses and artifact manifest.

The CI build job allows 75 minutes for the full offline suite, isolated
PostgreSQL integration, packaging and image export (#473). GitHub recorded
35-minute job timeouts during different steps in runs 48488189122,
48768038947 and 49360007609. Audit and publication retain separate ten-minute
limits and all checks are required.

The December CI update (#454) pins setup-node v7.2.0 and records the same
commit in the release inventory. The action remains MIT-licensed. The audit
continues to use Node 24 and the application dependency tree is unchanged.

The production image includes dependencies installed inside each shipped
Node workspace after the offline prune (#473). This preserves the versions
npm selected when two clients need different AWS SDK versions. The runtime
SBOM includes these nested installations in the release license check.
