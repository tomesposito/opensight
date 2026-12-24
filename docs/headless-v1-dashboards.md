# Headless v1 — dashboards slice (issue #95)

Status: **✅ Implemented**, 2026-10-14, on `work/issue-95-dashboards-impl`.
The twelve approved dashboard operations run on local durable files and
hosted metadata. Nothing is pushed or deployed. Lambda composition is unchanged.

## Contract and instruction precedence

[D-37](idd/D-37-headless-first-api.md), [D-38](idd/D-38-dashboard-publish-semantics.md),
[D-40](idd/D-40-headless-dashboard-publishing.md), and D-48–D-54 supply the
published-definition, identity, access, lifecycle and export contract.
The implementation brief originally specified an executable-analysis publish
gate that differs from the checked-in decision text. A pre-merge correction
pass (same day) brought the implementation in line with the confirmed
decision:

- [D-49](idd/D-49-dashboard-publish-clean-state.md)'s decision says “Drafts
  permitted with diagnostics.” The correction pass removed the brief's
  executable-analysis gate: drafts now publish with their validation
  diagnostics attached to the version and returned in the 201 response;
  only unvalidatable definitions fail. The IDD is unchanged.
- [D-54](idd/D-54-dashboard-export-shape.md) leaves formats and delivery open
  by format. The original brief selected synchronous CSV and PDF. Issue #509
  adds synchronous XLSX. Job-backed exports remain deferred.

The remaining D-54 discrepancy is recorded for decision-document
reconciliation; no new product answer is inferred and neither IDDs nor
`SOLUTION_DESIGN.md` are edited. [D-48](idd/D-48-dashboard-who-can-publish.md),
[D-50](idd/D-50-dashboard-identity.md), [D-51](idd/D-51-dashboard-version-addressing.md),
[D-52](idd/D-52-dashboard-lifecycle.md), and [D-53](idd/D-53-dashboard-reader-share-access.md)
otherwise apply directly.

## Assets slice contract update (D-58–D-61)

The [assets slice](headless-v1-assets.md) now owns the shared share/delete
handlers. Grant GET/PUT/DELETE requires build plus co-owner; PUT requires the
current asset If-Match. Missing asset-delete preconditions return 428.
Latest dashboard describe ETags identify the asset revision, while `Version`
and pinned-version ETags identify the frozen publication. Share reads use PascalCase. These confirmed rules apply to the endpoints below.

## Endpoints (`/api/v1/...`)

| Method and path | operationId | Shipped behavior |
| --- | --- | --- |
| `POST /analyses/{id}/publish` | `publish_analysis` | Requires the reviewed analysis ETag in `If-Match`. Accepts `{ dashboardId?, revisionMode? }`. Omit `dashboardId` to create a dashboard or supply it to append to its active matching source. Returns 201 `{ DashboardId, Version, RevisionMode, PublishedAt, Errors }` and a quoted-integer ETag |
| `GET /dashboards` | `list_dashboards` | Access-filtered latest-version summaries, sorted by dashboard ID |
| `GET /dashboards/{id}` | `describe_dashboard` | Latest PascalCase envelope with `Version`, `PublishedAt`, `SourceAnalysisId`, and current asset-revision ETag |
| `GET /dashboards/{id}/versions` | `list_dashboard_versions` | Retained `{ version, revisionMode, publishedAt, publishedBy }` entries in ascending version order |
| `GET /dashboards/{id}/versions/{version}` | `describe_dashboard_version` | Exact frozen definition and version ETag |
| `DELETE /dashboards/{id}` | `delete_dashboard` | Removes dashboard and every version; requires latest `If-Match` |
| `DELETE /dashboards/{id}/versions/{version}` | `delete_dashboard_version` | Removes a non-latest version; requires latest `If-Match` |
| `GET /dashboards/{id}/shares/{principalType}/{principalId}` | `get_dashboard_share` | `{ Principal: { Type, Id }, Role }`; build plus co-owner |
| `PUT /dashboards/{id}/shares/{principalType}/{principalId}` | `set_dashboard_share` | `{ role: "viewer" \| "co-owner" }`; build plus co-owner and If-Match |
| `DELETE /dashboards/{id}/shares/{principalType}/{principalId}` | `delete_dashboard_share` | `{ Deleted: true }`; build plus co-owner |
| `POST /dashboards/{id}/versions/{version}/visuals/{visualId}/query` | `query_dashboard_visual` | Live query with optional `{ controlValues: { controlId: [typedValue] } }` |
| `POST /dashboards/{id}/exports` | `create_dashboard_export` | `{ version?, format: "csv" \| "pdf" \| "xlsx", controlValues?, exportKind? }`; synchronous attachment, default latest |

Visual query responses include `elapsedMs` for query execution and `queueMs`
for the preceding admission wait. Both are nonnegative whole milliseconds.
Immediate admission and local execution report `queueMs: 0`. An idempotent
replay returns the original result and its timing.

`principalType` is exactly `user` or `group`, covering both requested share
paths without duplicate OpenAPI operation IDs. Shares attach to the dashboard
and do not increment or modify published definitions. Mutations use
`Idempotency-Key`; all routes share the existing tenant rate limiter and named
`errorCode` errors. Pagination uses **`Limit` / `Cursor` headers** and
`{ items, nextCursor }`, preserving the existing frozen convention that
rejects query strings. The complete schemas are in
[openapi-v1.yaml](api/openapi-v1.yaml).

| Failure | Status / errorCode |
| --- | --- |
| Missing, malformed or stale analysis revision at publish | 428 `V1_IF_MATCH_REQUIRED`, 400 `V1_IF_MATCH_INVALID`, 409 `ANALYSIS_REVISION_CONFLICT` |
| Source mismatch or severed republish link | 409 `DASHBOARD_SOURCE_MISMATCH` |
| Unvalidatable definition at publish | Validation's named error, with `Errors` |
| Missing, malformed or stale asset delete precondition | 428 `V1_IF_MATCH_REQUIRED`, 400 `V1_IF_MATCH_INVALID`, 412 `ASSET_PRECONDITION_FAILED` |
| Version-prune precondition | 412 `DASHBOARD_PRECONDITION_FAILED` |
| Attempt to prune latest | 409 `DASHBOARD_LATEST_VERSION` |
| Undeclared control, ad-hoc filter, SQL or authority envelope | 422 `DASHBOARD_UNDECLARED_CONTROL` |
| Invalid typed control value | 422 `DASHBOARD_CONTROL_VALUE_INVALID` |
| Prepared recipe input unavailable to reader, or another owner's legacy source | 403 `DASHBOARD_DATASET_ACCESS_DENIED` |
| Different payload or analysis revision under an existing retry key | 409 `IDEMPOTENCY_CONFLICT` |
| Tenant rate exceeded | 429 `RATE_LIMIT_EXCEEDED`, with `Retry-After` |

Unresolved/denied datasets and invalid calculations preserve their existing
named admission errors; publication attaches located `Errors` diagnostics to
the version (drafts publish with diagnostics per D-49) and creates no
dashboard/version when the definition cannot be validated.

## Reviewed analysis revision (#461)

Use the ETag from the analysis you reviewed or just saved, for example
`If-Match: "3"`. Both revision modes require this header. If another save
commits first, review the updated analysis before publishing again.
To retry a successful publish after a lost response, keep the same header,
body and idempotency key. The server rechecks access and returns the original
receipt even if the analysis has since changed.

## Recipe and metric revisions (#460)

Each publish defaults to `pinned`. The version retains the reviewed prepared
pipelines, including nested datasets, joins and unused branches, and the
publication numbers of governed metrics referenced by the definition. Rows
stay live. Publish again to adopt edits. A missing pipeline or metric revision
fails with `DASHBOARD_REVISION_UNAVAILABLE` (409).

To track current recipes and metric publications for one version, send
`{"revisionMode":"latest"}` to `POST /api/v1/analyses/{id}/publish`.
Explicit metric references such as `__metric_net@v2` still select that version.
Publish and describe responses show `RevisionMode`. Dashboard and version
lists show `revisionMode`. Older releases without revision records read as
`legacy-unpinned` and keep resolving current definitions. That label is
read-only.

Queries, the AI Assistant and exports use the same revisions and recheck current input
access. Pinned prepared queries recompute from authorized sources for owners
and readers, so newer BLAZE or STORED outputs cannot replace reviewed steps.

## Storage, concurrency and authorization

Publication reuses `validateAnalysisDefinition`, including the shared parser,
compiler, dataset resolver and query planner. Build capability and source
co-owner/folder access are checked before publication. Source version and
current security revisions are checked at commit. Publication preserves
existing dashboard grants and placement; new dashboards receive the creator's
co-owner grant. Delete/prune reuse build capability and dashboard co-owner
access, including folder restrictions. Grant management requires build plus co-owner (D-58).

Local unauthenticated workspaces extend the existing atomic
`.opensight-analyses.json` overlay with dashboard histories. Authenticated
local workspaces persist histories and grants together in the configured
security store; missing durable configuration fails closed. IDs never become
filesystem paths. Copy-on-write, file/directory sync, atomic rename and the
legacy maintenance fence apply. Persisted histories are validated on restart.

Hosted histories live in the dashboard's durable metadata body. Publication,
source checks, append/prune, latest-version comparison and grant changes use
one metadata transaction. Dataset links cover every retained version, including
owner-pinned prepared bindings. The internal metadata row revision is distinct
from the published version; grant changes never consume a published version.

Versions start at 1 and strictly increase, including after pruning. Every
retained version has its own definition, name, typed bindings, owner identity
pin and publication provenance. No rendered rows, images or artifacts are
persisted. Analysis deletion atomically marks the republish link inactive while
leaving frozen versions, including their historical `SourceAnalysisId`, intact.
Recreating the analysis ID does not reconnect that old dashboard.

`OPENSIGHT_DASHBOARD_VERSION_CAP` optionally sets a positive keep-N cap.
Omitting it keeps every version. Append prunes the oldest non-latest versions
first. Explicit version deletion may prune a non-latest version with or without
a configured cap.

Retry keys bind tenant, namespace, user, method, path, payload and delete
precondition. Concurrent retries serialize before the resource operation.
Successful receipts are recorded after commit and before HTTP delivery.
Data-bearing replays also require the original security/data revision stamp;
changed revisions return 409 `DASHBOARD_REPLAY_REVISED`, so a still-permitted
query after a policy reduction cannot expose a previously broader result.
Replays recheck current identity, grants, folders and data admission; deleted
resources do not become replay bypasses. The existing process-local ten-minute
retry convention remains: it is not a distributed or restart-durable receipt
store. Receipt storage is bounded to 1,000 entries and 64 MiB of transient
export bytes; capacity returns 429 `IDEMPOTENCY_CAPACITY_EXCEEDED` with
`Retry-After`, rather than evicting a live key and duplicating a mutation.

## Controls, readers and embedding

Reader bodies contain values keyed by **frozen control ID**, never raw SQL,
columns, expressions, parameter declarations or ad-hoc predicates. Parameter
control values are validated against the declared scalar type/multiplicity.
Supported category filter controls replace the frozen filter's value list on
a request-local clone. Defaults use the frozen declarations. The shared
validator retains its hard errors for invalid structure, unresolved bindings
and denied access. Visual execution diagnostics are frozen with the version
under D-49; publication does not make an incomplete visual executable.

QuickSight parameter defaults now enter the same typed binding and expression
path as interactive queries; DuckDB and prepared/fixture execution share it.
The definition converter recognizes the supported parameter/filter control
variants so PascalCase descriptions preserve them correctly.

A dashboard grant allows definition access. Hosted readers also need access
to every input of the publisher's recipe. By default, [D-85](idd/D-85-share-the-recipe.md)
resolves source IDs under the reader's tenant, namespace and user. With
[explicit input grants](issue-459-dashboard-input-grants.md) (#459), a published
version instead uses the publisher's granted files with reader-specific row and
column restrictions. Use the hosted input grant resource to check access before
sharing. Each new version and dashboard copy starts without input grants.

The recipe stays pinned to the publisher. The reader's own same-ID recipe
cannot substitute for it. Admission checks nested datasets, joins, appends and
branches outside the selected output. Source access and policies apply before
preparation and aggregation. Missing access or an unexecutable recipe fails
with `DASHBOARD_DATASET_ACCESS_DENIED` (403).

Reader execution recomputes the entire recipe in bounded request-local memory,
including root and nested BLAZE and STORED recipes. Revision and activity
checks through publication prevent stale results and query or export replay
after revocation. See the [original reader security proof](issue-155-reader-prepared-access.md).
Source and dataset policies still intersect for legacy hosted bindings.

The existing local `POST /dashboards/{id}/embed-url` accepts optional `version`.
For published dashboards omission pins the latest version at issuance; the
signed token retains that selection through subsequent republishes. Pruned
versions fail closed. Session origin, signing and lifetime rules are unchanged.
Legacy imported dashboards retain their existing unversioned behavior; explicit
version selection requires a publication. Unversioned definition reads see the
latest published definition, and existing local visual-query/embed seams use
the same owner-pinned published bindings. Existing hosted embed/report paths
also reject prepared-to-legacy same-ID substitution and delegation of a
published dashboard's legacy bindings. Their prepared-version rendering and
anonymous published-dashboard integration remain deferred; they fail closed
with `EMBED_DATASET_UNSUPPORTED` / `JOB_DATASET_UNSUPPORTED` or
`DASHBOARD_ANONYMOUS_UNSUPPORTED` instead of using another data path.

## Export and SDK

Exports render the frozen version against currently authorized live data and
return `Content-Disposition: attachment`, a version ETag and `Cache-Control:
no-store`. All three formats default to `exportKind: "current-controls"`
(#469). Pass the reader's filter and parameter selections in `controlValues`
using the same declared control IDs and typed values as a visual query.
Omitted controls keep their published defaults.

- **CSV** exports one visual as its compiled table. Several visuals share
  one spreadsheet-safe table with leading `sheetId,visualId` columns and the
  union of their columns. Missing columns are empty.
- **XLSX** (#509) exports one worksheet per compiled visual table in dashboard
  order. Each worksheet starts with its own column headers, followed by the
  table rows in display order. Numbers stay numeric, text stays literal
  (including a leading `=`), and nulls leave empty cells. A table with no
  rows keeps its headers. A dashboard with no visuals returns 422
  `DASHBOARD_EXPORT_NO_TABLES`.
- **PDF** uses the report compiler's ordered tables. It does not reproduce
  the dashboard's graphical layout.

For example, send this body to `POST /api/v1/dashboards/{id}/exports` to
download `{id}-v1.xlsx` for the west region on a dashboard with that control.

```json
{"version": 1, "format": "xlsx", "controlValues": {"region-control": ["west"]}}
```

XLSX worksheet names start from `sheetId-visualId`. The exporter removes
Excel's forbidden characters (`[ ] : * ? \ /`) and shortens the name to 31
characters. It replaces the leading underscore of escape sequences such as
`_x0041_` with a hyphen so Excel cannot reinterpret the name. Case-insensitive
collisions get `-2`, `-3` and so on in dashboard order, shortening the base
to fit the suffix.

Each worksheet allows **100,000 data rows**, excluding the header. If any
compiled table exceeds that bound, the whole request fails with 413
`DASHBOARD_EXPORT_ROW_LIMIT`. The writer also limits each worksheet to 16,384
columns and each text cell to 32,767 characters after escaping literal Excel
sequences. Exceeding either returns 413
`DASHBOARD_EXPORT_TOO_LARGE`. No partial workbook is returned.

Explicit `exportKind: "whole-dashboard-legacy"` ignores supplied controls,
uses the published defaults and adds `-whole-dashboard-legacy` before the file
extension. CSV then uses `sheetId,visualId,row,column,value` rows. XLSX
still uses one worksheet per visual.

Operators install an open-source Chromium binary and set
`OPENSIGHT_PDF_CHROMIUM` to its executable path. No browser binary or new
external dependency is bundled. Without it PDF returns 503
`DASHBOARD_PDF_RENDERER_REQUIRED`. Rendering uses private debugging pipes,
blocks network requests, excludes operator credentials from the subprocess
environment, limits execution to 30 seconds, and kills the browser process
group and removes its temporary profile. For every format, the combined
query results (JSON) and the final attachment each have a 16 MiB limit.
Oversized exports return 413 `DASHBOARD_EXPORT_TOO_LARGE`. CSV and XLSX
require no renderer configuration.

The headless SDK maps all twelve operations with typed request/result shapes,
quoted ETags, pagination, idempotency keys and mandatory delete preconditions.
`queryDashboardVisual` accepts only typed control values.
`createDashboardExport` returns bytes and content/ETag metadata; API failures
still use `OpenSightApiError` with named codes, diagnostics, status and 429
`retryAfter`. The OpenAPI coverage guard includes every dashboard operation.

## Verification and deferred work

Contract coverage lives in `packages/api/test/v1-dashboards.test.mjs` and runs
through root `npm test`. It covers both persistence planes, all twelve
operations, immutable reads, retention, latest-version concurrency, retries,
access-filtered pagination, user/group shares, cross-tenant and cross-owner
attempts, typed controls, revoked data policy, pinned embeds and transient
CSV, PDF and XLSX output. PDF protocol tests use a local fixture; a real Chromium
render was also exercised. Shared engine tests compare parameter semantics
between DuckDB and the prepared evaluator.

The full root `npm test` rerun after the D-49 correction passed:
**2,720 passed / 0 failed / 18 skipped**.
All skips require live Postgres (`DATABASE_URL` is unset). The static demo
was rebuilt; all three captures are byte-identical to the analyses baseline,
with zero page errors or external requests. Per-suite counts and reference
comparisons are recorded in [gap notes](issue-95-dashboards-gap-notes.md).

The original brief deferred serverless `/api/v1` integration and distributed
rate/retry adapters. [D-86's hosted authoring integration](phase5-serverless-authoring.md)
now supplies those adapters for analysis/dashboard routes and the shipped hosted
UI, including sharing and deletion. Other v1 surfaces remain closed in Lambda.
Still deferred: anonymous/delegated data access, stored snapshots,
job-backed large exports, dashboard MCP tools. The assets decided core is implemented separately. No product decision
is required to use the implemented slice. Decision-document housekeeping is
deferred: D-49's recommendation and implications still describe the older
executable-only gate, and D-54 can record the brief's synchronous CSV/PDF
choices. The confirmed decisions are unchanged.

## Web editor integration (#151)

The hosted web editor now uses these routes to save analyses and publish
versioned dashboards. Hosted Home and My stuff list accessible publications;
the reader view queries their frozen visual definitions with live data and
supports authored parameter controls. Administrators can grant definition
access through the existing share route. D-53's independent dataset access
remains enforced through D-85's reader-authorized prepared execution. See
[the editor publication guide](issue-151-editor-publish.md) for recovery drafts,
retry behavior, reader limitations and visual verification.
