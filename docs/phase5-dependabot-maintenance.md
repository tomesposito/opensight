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

The December 5 release repair updates only cross-spawn from 7.0.6 to 7.1.2
(MIT), addressing its Windows command/argument injection advisories without
changing the parent dependency range. All other installed versions remain pinned.
The moderate fast-uri advisory remains reported: its patched 3.x release uses
BSD-3-Clause, outside the approved dependency license set. The high/critical CI
audit threshold remains unchanged.

The CI build job allows 60 minutes for the complete offline suite, isolated
PostgreSQL integration, and runtime packaging. Its former 35-minute limit expired
after the offline suite passed and interrupted PostgreSQL integration. All test,
license, audit, packaging, and attestation gates remain required.
