# Phase 5 — Shorter verified releases

[ITD D-105](itd/D-105-release-latency.md) updates the recurring release
procedure for #86. The public workflow builds and signs artifacts. A separate
operator selects the exact release and approves promotion.

## Which release to use

| Change | CI output on master | Public request command |
| --- | --- | --- |
| Existing marketing content, optionally with its docs, tests or offline tour scripts | `marketing-<sha>` | `request-marketing` |
| One [verified history entry](help-center.md) for the immediate predecessor and the corresponding existing Help Center pages | `marketing-<sha>` | `request-marketing` |
| Application, demo, asset inventory, policy, infrastructure, dependency or mixed changes | `build-<sha>` | `request` |
| Manual CI run on master | `build-<sha>` | `request` |

The marketing path requires at least one existing delivered file. The planner
checks file types and both sides of renames against the parent, with additions
allowed only for supporting files. Source checks, dependency audit, site
validation, offline tests and archive verification still apply. The signed
manifest binds the source, predecessor, workflow run, file digests and archive.
The archive excludes the offline demo. A manual full build remains available
if production is behind the signed predecessor or the inventory has changed.

## Application verification

The compiled Docker stage prepares shared dependencies in order. The four API
workers distribute every test file exactly once, largest first by file size.
The fifth worker runs the other workspaces and conformance checks. It also
runs Python explicitly on the runner. The application build runs alongside
them, including isolated PostgreSQL, infrastructure checks, runtime startup,
the license inventory, demo and frontend. Standalone builds test by default.
For application releases, use the [independent verification procedure](#independent-verification)
to run root `npm test` once on the final reviewed tree.
Changes to workspace recipes must remain covered by the CI plan.

A master merge may reuse the five successful test results for 24 hours.
The planner checks the GitHub workflow, repository, landed PR, run attempt,
required jobs, merge parents and exact Git tree. The successful PR job name
identifies the tested synthetic merge commit. A missing or ambiguous record,
a policy change or a different tree runs the suites again. PR caches are
isolated by run. Only master writes the trusted cache. Master always builds
and attests its own artifacts.

Under [D-116](itd/D-116-release-verification.md), both generated CloudFront
viewer copies may accompany changes to the route inputs. The planner checks
the old and new blobs and file modes on both branches, then requires a
successful regeneration step in the PR audit. The master audit regenerates
them again. All other changes under `ops/serverless/` still force full CI.
An initial deployment of this policy therefore requires full verification.

## Independent verification

1. Reconcile upstream changes first. Start independent verification on the
   final candidate while the PR runs. At release time repeat the same
   command from a clean checkout of the exact attested source. Use a trusted
   Linux ARM64 image from the Dockerfile's `browser` stage, available locally.
   Keep a private, owner-only directory outside all checkouts and CI.
2. During dependency acquisition, use the locked manifests with `npm ci`
   in a disposable Linux ARM64 workspace and an empty, dedicated npm cache.
   Save only that cache's content directory as an uncompressed tar. Leave
   it unchanged between checks. Never use a PR-supplied cache or result.

   ```sh
   umask 077
   mkdir -m 700 "$STORE"
   tar -C "$NPM_CACHE/_cacache" -cf "$STORE/cache.tar" .
   ```

3. From the repository root on the operator host, run the following with
   Node 24 or later, Git and Docker. Use a canonical absolute store path.

   ```sh
   node ops/serverless/verify-local.mjs "$BROWSER_IMAGE" "$STORE"
   ```

   A fresh run unpacks the Git tree into a disposable network-disabled
   container, installs offline, verifies tracked files before and after
   `npm test`, and records the log digest and totals only on success.
   The JSON result identifies the private log path, tree, image and whether
   the run was reused. Keep the original completion time. The same tree,
   image ID, dependency archive and recipe qualify for less than 24 hours.
   A new merge SHA alone does not invalidate the run. A changed tree,
   missing report, expired receipt or corrupt log requires a new suite.
   Append `--fresh` to force it. An unsafe store or dirty checkout stops
   the command. If interrupted, confirm the old worker is stopped before
   removing its empty lock directory and rerunning.
4. Always run the Python SDK tests explicitly and the isolated TLS
   PostgreSQL checks with `ops/serverless/ci-postgres.mjs` on the same source.
   Match every skipped root test to a passing PostgreSQL test. Keep both
   reports and the independent log with the operator evidence. This local
   receipt grants no deployment authority.

## Connector acceptance before activation

The Docker test stage opens the packaged app in isolated Chromium after
site assembly. A loopback server serves verified frontend bytes and a
synthetic author session, withholding both catalog responses until all
six forms open. The check exercises a failed load, retry, preservation
of typed input and saved-source selection. It rejects unexpected API calls
and duplicate lookups. To repeat it offline in the matching test image,
run `node ops/serverless/connector-preflight.mjs /frontend` before maintenance.
Keep live authentication, browser checks and source read-back after activation.
The synthetic check neither exercises a warehouse nor predicts AWS timings.

For #578, the local browser observed one request to each catalog endpoint
for the Data page and dialog together. Both requests began before either
completed. The API fixture used three metadata transactions for ordinary
discovery and one additional build check for personal sources. Release
measurement should separate fresh local verification, CI, maintenance,
browser checks and recovery, recording any fallback reason.

## Promotion and recovery

1. Choose the release kind and full source SHA in **Request a production
   release**. Review the diff, manifest and deployment prerequisites.
2. Follow the [independent operator procedure](phase5-release-requests.md).
   After approval, `promote` verifies the request again, records one dispatch
   intent, follows the matching run and reads back production. It checks
   the runtime source, marketing source and manifest before recording success.
3. If polling expires or the dispatch response is lost, repeat `promote` with
   the same request ID. A saved intent permits observation only. Inspect
   ambiguous or failed runs before requesting another release.

A marketing approval binds the current composite release, exact new digest
and source, private configuration and expiry. The controller checks the live
runtime and holds the usual exclusive operation lock. It verifies the old
bytes, backs up changed files, publishes assets before HTML, invalidates the
CDN, and verifies HTTPS digests, content types and host separation. It then
conditionally updates the composite release while keeping the previous
runtime and demo. Application admission, database and watchdog stay unchanged.

A failed publication restores and verifies the old bytes. If recovery fails
or the current pointer write is uncertain, retain the operation lock. Inspect
the recorded phase, both release records, current pointer, backups and public
bytes together before resolving the operation. Never redispatch to discover
whether the first attempt committed.

## Activation and measurement

Coordinate the reviewed private controller pin, the existing OIDC trust and
private configuration before using the new dispatcher. Confirm the deployed
edge policy and full frontend inventory match, including the analytics asset
from #477. Start with a verified full application release. A marketing release
requires the current marketing source to equal its signed predecessor.
The existing backup, compatibility, maintenance and rollback rules continue
to apply to application releases.

The local ARM64 trial finished the four API groups in 5m45s, 4m52s, 8m25s
and 7m27s. The prior #481 GitHub run spent about 24 minutes on the API
workspace. The hosts and workloads differ. Measure the first hosted runs
from queue to attestation, then from approval to verified production. Record
the selected path, cache hits, longest job and any repeated suites.

## Visual check

For #578, the rebuilt 1440 × 1000 demo matched the previous release capture
byte for byte. The connector grid fit 390, 768 and 1280 pixel viewports.
The hosted fixture matched the existing six setup screenshots after loading.
The README tour was recaptured. The loading and retry messages are specific
to hosted setup.

The rebuilt demo screenshot at 1440 × 1000 matched the #481 reference byte
for byte. Both hosted demo files also matched the prior release digests. The
homepage retained its layout, video controls and calls to action in Chromium.
No product UI changed in this phase.
