# Create a tenant from a template

`POST /api/host/tenants/{sourceTenantId}/clone` provisions a new workspace
from an active tenant on the same deployment. Use the
[operator credentials and invitation settings](h2-tenant-sessions.md#operator-and-invitation-flow)
for tenant creation. Send a unique `Idempotency-Key` and the usual JSON body.
Browser requests with an Origin header and tenant sessions, including workspace
administrators, cannot call this operation.

```json
{
  "name": "Regional reporting",
  "displayName": "West reporting",
  "slug": "west-reporting",
  "administrator": { "name": "Workspace owner", "email": "owner@example.test" }
}
```

The slug is optional. Its default comes from the display name. The server
assigns all IDs. A successful response (201) includes `operationId`, `tenantId`,
`namespaceId`, `action` (`provision`), `status` (`complete`), `step` and `state`
(both `active` at completion). Use `GET /api/host/tenants/{tenantId}` for
current state after subsequent lifecycle changes.

## What the new workspace contains

- Folders, analyses, dashboards, datasets and their row and column rules get
  fresh IDs. Folder placement, dataset declarations and published bindings
  point to the new copies. Each published dashboard starts at version 1 with
  the latest published definition. The draft is copied separately. Earlier
  versions and the original republish relationship do not transfer.
- Each referenced hosted source becomes an empty file with the same column
  schema and remapped source rules. Datasets that shared an input share one
  new input. No source rows, samples, live connections, credentials or stored
  query results transfer. A dataset without an input remains definition-only.
- Only the invited administrator owns the new folders, analyses and dashboards.
  Sharing permissions and dashboard input permissions are cleared. Rules for
  the source's sole administrator with a current membership map to the new
  administrator. Referenced groups start empty. Other user-specific rules
  block the clone. No accounts, memberships, jobs or invitations are copied.

## Failure and retry

Creation, the copies, the invitation and the operation record commit together.
A failure during copying rolls back all four. The workspace remains in
`provisioning` if invitation delivery fails after commit. Retry with the same
key, source and body to resume delivery and activation using the saved copies.
After completion the same request returns the original result. Changing the
source or destination for a committed key returns `OPERATION_ID_REUSED` (409).

An unknown source returns `TENANT_TEMPLATE_NOT_FOUND` (404). An inactive
source returns `TENANT_UNAVAILABLE` (403). A taken slug returns
`TENANT_SLUG_CONFLICT` (409). Private prepared datasets block the whole copy
with `TENANT_TEMPLATE_PREPARED_DATASET_PRIVATE`. Unmapped users return
`TENANT_TEMPLATE_PRINCIPAL_UNMAPPED`. Unresolved dependencies, including
references to governed metrics, return `TENANT_TEMPLATE_UNRESOLVED`. Correct
the template before retrying. No asset is silently skipped.
