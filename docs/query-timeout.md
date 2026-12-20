# Per-tenant query timeout (#506)

In an authenticated self-hosted workspace, open **Admin → AI provider settings →
Query timeout**. Enter a whole number of seconds and choose **Save**. Choose
**Use default** to remove the workspace setting. Only a workspace administrator
can read or change it. The setting applies to subsequent queries for all users
in that workspace. Running queries keep the deadline they started with.

## Defaults and limits

The default is the tenant's `executionMs` from the
[operator budget](h4-budgets-containment.md). The self-hosted API reads
`OPENSIGHT_NODE_LIMITS`, `OPENSIGHT_TENANT_LIMIT_DEFAULTS` and optional
`OPENSIGHT_TENANT_LIMIT_OVERRIDES` at startup. The override key is the
authenticated namespace ID. Without those settings it uses the local work
budget of 30 seconds.

Set `OPENSIGHT_QUERY_TIMEOUT_MAX_MS` to a positive safe integer in milliseconds
before opening the store. It defaults to `120000` (two minutes). New values
above the maximum are rejected. If the operator lowers the maximum below an
existing value or the default, the smaller limit applies. The admin page shows
the saved value, the default, the maximum and the time actually allowed.
Changing the maximum leaves the saved value intact.

The timeout covers query execution, including dataset and dashboard visual
queries. Queue waits, refresh budgets and separate source limits are unchanged.
Expired work returns `EXECUTION_CANCELLED` without publishing a partial result.

## Administrator API

`GET /api/query-timeout/config` returns the current revision as a quoted
`ETag`. For example, a workspace with a 45-second timeout might return

```json
{
  "configuredMs": 45000,
  "defaultMs": 30000,
  "deploymentMaximumMs": 120000,
  "effectiveMs": 45000,
  "revision": 1
}
```

Send that ETag in `If-Match` on `PUT /api/query-timeout/config`. The only
body field is `queryTimeoutMs`. Supply a safe integer from `1000` through
the deployment maximum, or `null` to reset. The initial revision is `0`.
A successful write returns the updated values and ETag. A missing revision
returns 428, a stale one returns 412, and an invalid setting returns 422.
Read again before retrying a conflict.

With a persistent security store, settings and their audit entries are saved
together in `<storePath>.query-timeout.sqlite`. Without a store path, they
last for the life of the process. The local API uses a single writer.

## Deployment-managed timeouts

Without the authenticated self-hosted store, including in hosted mode, the
API returns 409 `QUERY_TIMEOUT_UNAVAILABLE`. The static demo has no admin
controls. On serverless deployments the D-21 invocation deadline still binds
synchronous work. It defaults to 25 seconds from the request and reserves
three seconds of remaining invocation time for cleanup. A longer query
timeout cannot extend that window.
