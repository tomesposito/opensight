# Phase 5 — release requests and production status

Contract: [D-78](itd/D-78-release-requests.md). Related issue: #86.

The public build publishes an attested release. It does not deploy. A remote
developer can request that exact release without AWS access; an independent
operator approves it and dispatches the existing private OIDC controller.

## Remote developer

Select an attested master build and its full SHA in **Request a production
release**. Choose `application` for `build-<sha>` or `marketing` for
`marketing-<sha>`. The workflow returns a request ID and exact manifest
digest. The [release procedure](phase5-faster-releases.md) covers eligibility.
The equivalent CLI uses one request command per release.

```sh
export OPENSIGHT_PUBLIC_REPOSITORY=owner/repository
# For an application build
node ops/serverless/release-requests.mjs request "$RELEASE_SOURCE"
# For a marketing build
node ops/serverless/release-requests.mjs request-marketing "$RELEASE_SOURCE"
# For either type
node ops/serverless/release-requests.mjs list
```

Use the pinned GitHub CLI documented in the workflow, authenticated to GitHub.
`OPENSIGHT_GH_BINARY` selects its local executable if needed. The request tool
downloads the manifest/provenance, verifies the trusted master build, and creates
a deployment request. It never checks out or executes the requested source.
No request can override compatibility, write an AWS approval or dispatch private
CI. Public status records are informational and cannot authorize deployment.

GitHub exposes the records in the repository's deployment history and through
its [deployment API](https://docs.github.com/en/rest/deployments/deployments).
`list` prints the newest twenty requests and the most recent successful AWS
observation. That observation distinguishes the runtime source from marketing
source and includes its timestamp. It is not a continuously refreshed health
signal. The `production-observed` environment records observation; `production`
holds requests and their outcome.

| Display/API state | Meaning |
| --- | --- |
| Build release exists | Tested artifacts published; no promotion implied |
| Requested / `pending` | Exact artifact requested; awaiting independent review |
| Approved / `queued` | AWS approval read back; expires after four hours |
| Deploying / `in_progress` | Private dispatch attempted; outcome still unverified |
| Deployed / `success` | Matching private run passed and AWS state matched |
| Failed / `failure` | Private run did not succeed; operator must reconcile |
| Blocked / `error` | Compatibility or state review is required |

Historical queued/success states are dated events, not perpetual approval or
health promises. Only the private AWS approval and current release authorize the
controller. A changed schema/authority compatibility digest needs a separately
reviewed maintenance activation; merging or retrying a request cannot bypass it.

## Independent AWS operator

Keep the existing owner-only `ci-config.json` outside both repositories. Set
`OPENSIGHT_OPERATOR_DIR` to that directory and use independent local AWS access.
The scripts reject the CI read/deploy role as the approving operator. Neither
the request workflow nor private controller receives a new IAM permission.

After independent review, approve the exact request. The next command
automates dispatch, polling and production verification.

```sh
node ops/serverless/release-requests.mjs approve "$REQUEST_ID" &&
  node ops/serverless/release-requests.mjs promote "$REQUEST_ID"
```

`promote` requires an existing approval. It checks for a matching run up to
80 times with 15 seconds between checks. After a timeout or interrupted
response, run only `promote` again with the same ID. It resumes an existing
intent without a second dispatch. The individual `dispatch`, `reconcile`
and `observe` commands remain available for manual operation.

1. Review the source and semantic compatibility before `approve`. It repeats
   attestation/digest verification, checks private configuration against AWS,
   refuses an active operation or incompatible baseline, and writes the existing
   exact-source/manifest/current/configuration approval. It reads the approval
   back before saving a private receipt and reporting queued.
2. `dispatch` revalidates all of those bindings and the unexpired approval. The
   private dispatch wrapper must support the request correlation input/run name
   and still pin the configured immutable controller. Save a single-use private
   intent **before** the network call. It contains no authority to approve itself.
3. `reconcile` finds exactly one original private run with the saved token, event,
   branch and workflow. It refuses duplicates/reruns. Pending or unconfirmed
   dispatch remains pending; it never retries dispatch. A failed/cancelled run is
   reported as failure. Private URLs, logs and resource configuration stay private.
4. A successful run is insufficient by itself. Read back the current release
   twice around inspection; require an unchanged ETag, exact requested source and
   manifest, all four images/configuration fingerprints, current request alias,
   active functions with positive bounded concurrency, both expected enabled
   mappings, and no active operation. Only then publish observation and success.
5. `observe` independently records the current runtime/marketing source and date,
   after the same AWS inspection. It makes no application request or SQL query,
   sends no mail and does not wake Aurora. Its only write is the sanitized GitHub
   deployment record. API failures never become a successful observation.

A public status publication failure cannot undo an approval or authorize
redispatch. Application releases retain the watchdog, drain, smoke and rollback
protocol. A marketing promotion checks the signed predecessor, backs up and
verifies changed site files and keeps the runtime source unchanged.

## Recovery and activation

The operator bridge serializes local commands with an exclusive
`release-requests.lock`. A hard crash deliberately leaves it behind. Confirm the
recorded process has stopped, inspect the private request receipt and actual
private run/AWS state, then remove that local lock explicitly. Do not delete an
attempted request receipt to retry. An uncertain dispatch must be reconciled;
if there truly was no dispatch, a new independently reviewed request is required.
The AWS operation lock is separate and must never be removed by this procedure.

The marketing path requires activation of the updated private controller
and matching immutable pin. Reconcile the dispatcher, private configuration
and existing OIDC trust as described in the [activation notes](phase5-faster-releases.md).
Public workflow changes alone confer no production authority.

## Original D-78 verification

The live operator exercised manifest/provenance verification and public request
creation for the already published master release. Its compatibility mismatch
correctly reported blocked before any AWS approval or runtime promotion. A live
AWS observation verified the existing deployment and published separate runtime
and marketing SHAs. No runtime, database, DNS or IAM change was made.

Local acceptance covers untrusted requests, wrong digests/refs/repositories,
expired or stale approvals, compatibility rejection, pre-dispatch receipts,
response loss, public-status failure, duplicate runs, reruns, failed/cancelled
runs, mismatched/unknown production state and sanitized publication. A CLI
boundary test exercises S3's streaming outfile/required flags and Lambda reads.
The demo was rebuilt; its HTML and Home screenshot match the prior reference
byte for byte. No product UI changed.

Full root `npm test` in isolated Linux ARM64 with real PostgreSQL and Chromium:
**3,008 passed / 0 failed / 0 skipped / 0 cancelled**. The sixteen new request
tests also passed independently. Both workflow YAML files parsed; staged secret
and portable-path checks passed. No new dependency was added.

The owner merge and an independently approved **compatible** release are still
needed to exercise the new correlated private dispatch end to end. Existing
compatible promotion remains live. Generic saved-plan/migration/restore execution
and #85's report/alert delivery acceptance are not completed by this slice.
