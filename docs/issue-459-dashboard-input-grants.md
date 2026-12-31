# Hosted dashboard input grants (#459)

A dashboard share lets a member open the published definition. A separate input
grant lets that member query the publisher's uploaded files through one published
version. Personal uploads remain private by default. The grant gives no access
to source discovery, file downloads, recipe editing, previews or refreshes.

## Before sharing

A workspace administrator or the publisher who owns the inputs needs write
access to the dashboard and its folder. Use the hosted resource
`/api/v1/dashboards/{id}/versions/{version}/input-grants/{principalType}/{principalId}`.
The principal must be a user or group in the current workspace. Use `user` or
`group` as the principal type.

1. **GET** checks the named principal's grant without reading file contents.
   It returns a dashboard revision in the ETag and a status of `INPUT_NOT_GRANTED`,
   `INPUT_NOT_GRANTABLE` or `GRANTED`. The response omits file IDs, columns and
   predicates. A missing or stale grant needs a PUT. An unsupported binding,
   expired input or incompatible projection needs attention before sharing.
2. **PUT** with that ETag in `If-Match` promotes the enumerated inputs for this
   use and replaces this principal's grant atomically. Include every distinct
   file in the saved recipe graph, including joins, appends and unused branches.
   Use the upload IDs and a nonempty column allowlist for each. Supply a source
   row predicate or explicitly use `null` for all rows allowed by source policy.
3. **PUT** the existing [dashboard share](headless-v1-dashboards.md) with the
   updated ETag and the desired dashboard role. Granting inputs alone leaves
   dashboard and folder permissions unchanged.
4. **DELETE** the input grant with the current ETag to revoke that principal's
   access. Other direct or group grants remain independent. An empty grant list
   keeps the version closed even if a reader owns a different same-ID source.

For example, an input grant for an east-only audience uses this PUT body.

```json
{
  "inputs": [{
    "sourceId": "upload_example",
    "columns": ["region", "amount"],
    "predicate": { "column": "region", "operator": "eq", "value": "east" }
  }]
}
```

## Enforcement

The server resolves the durable version, publisher, recipe and source IDs within
the authenticated tenant and namespace. Copies and new versions receive no input
grants. A source version change requires a new grant. Grant checks use the
[version’s recipe and metric revisions](headless-v1-dashboards.md#recipe-and-metric-revisions-460).
Editing a recipe invalidates grants on versions tracking it, while pinned
versions keep their reviewed recipes. Versions never promoted retain the
[reader-owned source path](issue-155-reader-prepared-access.md).

At execution the reader's current user and group grants intersect with the
source policy. All row restrictions and column projections apply before any
recipe step. A denied reference or missing input fails the entire request with
`DASHBOARD_DATASET_ACCESS_DENIED` (403). Reader execution recomputes root and
nested BLAZE and STORED recipes in request memory. An empty filtered result
produces no synthetic total. A real group with null measures remains visible.

Dashboard queries, dashboard-scoped AI Assistant questions and visual exports use the
same checks. The AI Assistant also requires AI capability. Query and export retries repeat
admission and execution. A changed revision prevents reuse of the earlier
response, including when the new grant still allows a narrower result.

Only hosted file uploads qualify. Live connectors, S3 registrations and local
workspaces have no promotion path. [Issue #468](issue-468-prepared-embeds-reports.md)
extends the same version-specific checks to registered fixed embeds, scheduled
reports and alerts.

## HQ-4 proof

The HTTP regression in `packages/api/test/v1-dashboards.test.mjs` passed using
one upload with east 10, west 20 and east 30. The owner saw 60, the east-only
reader saw 40, and the west filter returned zero rows. Private field probes
failed. The CSV and the HTML sent to the PDF protocol fixture both contained
the reader's 40. Revocation denied fresh reads and saved query, CSV and PDF
retries. A grant change during the final access check stopped export bytes
on both initial execution and replay.
The tests in `reader-prepared-dashboards.test.mjs` also passed for nested joins,
aggregation, owner cache isolation, tenant collisions and revocation during
artifact reads. The proof covers the hosted execution paths above.

## Static demo gap notes

The rebuilt offline dashboard and the pre-change capture were byte-identical
at 1440 × 900. The older dashboard reference uses the earlier navigation and
sample. The current demo retains its pinned sample notice. This issue adds no
demo controls. QuickSight visual fidelity remains unmeasured.
