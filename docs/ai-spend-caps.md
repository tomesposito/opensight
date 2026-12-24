# Issue #114: per-tenant AI spend caps

`HostedUsage` records `aiCalls` and `aiTokens` alongside existing usage in
`h8_usage` and `h8_usage_events`. Counters, denials and warning deduplication survive
new service instances and invocations. Issue #138 adds `h8_ai_warnings` for durable
warning-delivery intents; no new dependency or provider SDK is required.
[D-82](itd/D-82-ai-spend-caps.md) records the original spend-cap engineering choices.

## Configuration and admission

Use the optional AI fields in [OPENSIGHT_ENTITLEMENTS](hosted-single-node.md#entitlements-events-and-audit):

```json
{
  "defaults": {
    "apiCalls": 1000,
    "storageBytes": 1048576,
    "computeAttempts": 100,
    "aiSpendCapCents": 500,
    "aiWarnPct": 80,
    "aiCostCentsPerMillionTokens": 200
  },
  "tenants": {
    "example-tenant": {
      "apiCalls": 1000,
      "storageBytes": 1048576,
      "computeAttempts": 100,
      "aiSpendCapCents": 100,
      "aiCostCentsPerMillionTokens": 200
    }
  }
}
```

Overrides replace the complete entitlement. Cap/rate must be nonnegative safe
integers; warning percentage must be an integer in 0–100. Invalid values fail
with `ENTITLEMENT_UNRESOLVED` (503). Absent cap is uncapped; absent warning is 80;
absent/zero rate disables spend checks and warnings but keeps metering. With a
positive rate, zero cap blocks immediately. These example rates are synthetic,
not provider prices. Operators choose the blended total-token rate.

Spend in cents is `aiTokens × aiCostCentsPerMillionTokens / 1_000_000`. Before
transport, recorded spend at/above the cap returns `AI_SPEND_CAP_EXCEEDED` (429).
The response message names the tenant, UTC day, recorded cents and cap, and tells
the caller to contact the operator to raise `aiSpendCapCents` or wait for the next
day. A denied `aiCalls` event commits even though no provider request occurs.
Unknown namespaces, missing entitlements and unavailable/corrupt counters fail
closed before transport, including uncapped tenants.

## Composition and accounting

Spend callers include `/api/admin/ai/test`, the generative AI Assistant routes
(`/api/o/generate`, `/api/o/calculation`, `/api/o/plan`, `/api/o/revise`) and
`POST /api/v1/ai/ask` (#329). In `createApiServer`, supply its trusted
`hostedUsage` option to attach `HostedUsage.aiMeter()` to `AISettings.load`;
hosted accounting overrides any optional caller-provided meter. Resolution uses
the authenticated namespace and H1's immutable, unique tenant/namespace mapping.
Neither tenant IDs nor price settings come from request fields or headers.
Existing role, namespace and dataset checks still run before completion.

`HostedUsage`, `entitlementConfig` and the owner-only `initializeUsage` migration
are exported from `@opensight/api/metadata` for trusted compositions. Runtime
requests use already migrated tables; they never run this migration.
The serverless owner migration also installs the warning table and its operator
grants. Registered backups preserve pending and delivered intents; pre-warning
backups remain readable and migrate to an empty warning table.

`createHostedApiServer` serves the existing generative flow through `HostedAI`
and `HostedAISettings`, including hosted configuration and dataset authorization.
Managed completions check `HostedUsage.aiMeter()` before transport and record token
spend on completion; validated delivered answers consume monthly credits separately.
The durable meter also reaches invocation compositions. Plain self-hosted use
without a meter retains its previous unmetered behavior.

### Headless AI questions (#329)

`POST /api/v1/ai/ask` accepts exactly `{ question, datasetId }`, with a nonblank
question of 1–2000 characters. MCP exposes `ask_question` (60 tools total); the CLI
command is `opensight ai ask-question --question "sum revenue by region" --datasetId sales`.
The TypeScript and Python SDK methods are `askQuestion` and `ask_question`.
The response is the existing `{ interpretations, errors, question }` answer.
Generation does not execute queries or return rows: submit the selected
interpretation through the dataset query API to obtain results.

Both `ai` and `build` capabilities are required. Hosted requests resolve the
member's dataset through the same scope and field-name PII guard as `/api/o/generate`;
unknown or inaccessible datasets fail closed. Managed calls use the same spend
meter, so recorded spend at the cap returns 429 `AI_SPEND_CAP_EXCEEDED` before
provider transport, independently of the remaining monthly answer credits.
Hosted `Idempotency-Key` requests retain the existing answer-receipt replay and
authorization checks. Local/self-hosted requests use `AISettings.complete` for
the configured `sales` binding and its optional meter; other dataset IDs return
404. Without the required local AI/auth composition or a configured provider,
the operation returns 503 `AI_NOT_CONFIGURED`. The static demo cannot serve it.

OpenAI Responses and Anthropic use `usage.input_tokens + usage.output_tokens`;
compatible Chat Completions use `usage.prompt_tokens + usage.completion_tokens`.
Both fields and their sum must be nonnegative safe integers. Missing, incomplete
or malformed usage falls back to
`ceil((system.length + prompt.length + response.length) / 4)` using JavaScript
string lengths. Reported zero is valid. The token event unit is `token` for
reported usage and `estimated-token` for the fallback; both contribute to
`aiTokens`. The call event unit is `call`. Usage records contain no prompts,
answers or provider keys. Hosted idempotent requests retain validated answers in
the existing expiring receipt store (#229). Provider-key redaction remains intact.

Successful provider completions are recorded before AI Assistant grammar validation or its
post-I/O authorization checks. Those later failures still consume usage. Provider
transport/invalid-response failures without usable completion text are unmetered.
Failures to commit the charge withhold the answer; audit-delivery failures do not.
The UTC day is the completion day; a call crossing midnight is recorded in the new
day. Rate changes reprice
recorded tokens on restart (serverless uses its existing stored entitlement
snapshot configuration lifecycle).

Transactions lock the tenant row for counter updates and warning deduplication;
they do not hold locks during provider I/O or reserve maximum output tokens.
An admitted call and concurrent in-flight calls can overshoot the cap. A process
crash between provider completion and the accounting commit can lose that charge.
This is the brief's recorded-spend circuit breaker, not a hard invoice ceiling.

## Alerts and observability

At or above the warning threshold, the charge commits with a durable
warning-delivery intent in `h8_ai_warnings`. A separate transaction appends
`ai.spend.warning` to the operator audit and marks the intent delivered. Delivery
is retried on later admission checks (including denied checks) and usage recording;
an undelivered warning stays pending until the audit store recovers. Audit delivery
can never erase or block the charge. A failure of the warning-intent store itself
(missing table, permission or write failure) also cannot erase or block the charge:
the intent attempt is savepoint-guarded inside the charge transaction and only the
intent is lost for that crossing — recorded usage still advances, and a later charge
in the same period retries the intent once the store recovers. Durable tenant/day deduplication gives one
alert per UTC day across instances and restarts, including alerts delivered before
intents were introduced. Zero percent alerts on the first successful completion;
100 percent alerts at the cap. A single call may cross both warning and cap.
Audit detail preserves the crossing snapshot: period, spend, cap, warning percentage
and whether the triggering call used an estimate, with the original timestamp.
No email or external billing integration is added. Operators inspect the existing
`/api/host/audit` path; retention follows existing audit retention.

`HostedUsage.metrics()` emits `opensight_ai_calls`, `opensight_ai_tokens` and
`opensight_ai_spend_cents` gauges with tenant, namespace and UTC-period labels.
The common `opensight_usage_admitted`/`opensight_usage_denied` series also expose
the AI metrics and denials. Metrics retain the existing operator access boundary.

Tests live in `packages/api/test/ai-spend-{caps,routes}.test.mjs` and are included
by the root `npm test` workspace glob. They use fake transports and local metadata
databases; no paid provider or AWS calls run.
