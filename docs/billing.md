# Hosted billing (Stripe)

Issue #194, provider decided in D-81 (Stripe Billing), prices decided
2026-10-28 (flat tiers, quotas hard-stop overage — there is no metered
billing and no overage charge). Issue #197 adds dark-by-default
[self-serve signup and 14-day trials](self-serve-signup.md), while retaining
the operator payment-link flow. Existing site entry CTAs remain unchanged
until the separately authorized rollout.

## Configuration

Billing is enabled only when the full Stripe configuration is present in
the environment. With no Stripe variables set, conversion uses the
[waiting list](waiting-list-conversion.md) (#241, D-93). Trial and tier quota
settings are independent of Stripe configuration. A partial configuration is an
operator error: the hosted server refuses to start
(`BILLING_CONFIG_INVALID`).

In non-reference, non-invocation hosted deployments, billing always composes
quota enforcement, including when Stripe and self-serve signup are off (#241). Explicit
`OPENSIGHT_ENTITLEMENTS` are validated and supply deployment defaults; without
them, defaults remain unrestricted. Trial and paid tier entitlements override
those defaults fail-closed, while operator tenants without billing keep them.

| Variable | Meaning |
| --- | --- |
| `OPENSIGHT_STRIPE_SECRET_KEY` | Stripe secret API key (server-side only). |
| `OPENSIGHT_STRIPE_WEBHOOK_SECRET` | Signing secret for the webhook endpoint. |
| `OPENSIGHT_STRIPE_PRICE_LIGHT` | Stripe price ID for Light ($29/mo). |
| `OPENSIGHT_STRIPE_PRICE_REGULAR` | Stripe price ID for Regular ($99/mo). |
| `OPENSIGHT_STRIPE_PRICE_HEAVY` | Stripe price ID for Heavy ($399/mo). |
| `OPENSIGHT_TRIAL_ENTITLEMENT` | Trial entitlement JSON, validated by the same shape; trial start requires it. |
| `OPENSIGHT_BILLING_TIER_ENTITLEMENTS` | Optional JSON mapping tier names (`free`, `light`, `regular`, `heavy`) to entitlement objects in the `OPENSIGHT_ENTITLEMENTS` shape. Paid billing records require their tier entitlement; missing mappings deny fallback. A workspace on `free` uses its configured Free entitlement. Without that mapping it keeps the operator defaults, as do tenants without billing records. |

API credentials remain configuration only. Billing operations snapshot the
nonsecret Stripe price ID so a retry uses the original request. No secret key,
card data, or customer payment detail is stored in billing operations; tests
use synthetic Stripe identifiers and credentials.

Tom's remaining steps (outside the product): create the Stripe account,
create the three products/prices, and put the key, webhook secret, and
price IDs in the deploy environment.

## Query metering (#465)

**One query is one admitted compute attempt** (one unit of `computeAttempts`).
The pricing table and the operator overview call this unit “Queries”. Both
hosted runtimes count it per tenant and namespace for the **UTC calendar
month**. Admission and the live overview sum the same daily `h8_usage` rows.
Neither waits for a [monthly rollup](usage-metering.md).

- Ordinary queries, including MCP and dashboard queries, previews, data
  outputs and refreshes each use one attempt. A multi-step operation such as
  a digest preview shares its admission across its internal queries.
- A scheduled job occurrence and each separate delivery render have their
  own admissions. A report with two recipient renders can use three attempts.
  A scheduled refresh uses one attempt in total.
- Admission counts even if execution later fails. Denied attempts consume
  no allowance. At the limit, new operations receive `USAGE_LIMIT_EXCEEDED`
  (429) until the next UTC month or a higher quota. There are no overage fees.

The usage transaction records the decision in `h8_compute_receipts` under the
tenant, namespace and operation ID. A retry with that identity reuses the
original admission or denial, even across midnight or a month boundary.
It creates no second usage event. A fresh operation needs a fresh ID.
Serverless coordination also retains the execution attempt ID. Submitting an
already admitted attempt returns `ATTEMPT_ALREADY_ADMITTED` without granting
another worker a handle. Current authorization and entitlement checks still
apply. An unresolved entitlement returns `ENTITLEMENT_UNRESOLVED` (503).

Self-serve signup starts one 14-day trial with Light quotas. The workspace
pauses at expiry unless a paid plan starts. There is no automatic conversion
to Free. Workspaces on the hosted Free tier have usage quotas and no time limit.

## Operator flow

1. Open `#operator-tenants` in the hosted app and connect with the operator
   credential. Create the tenant with operator-configured quotas; selecting
   a paid starting plan then generates a payment link. The detail page offers
   payment links and paused retention details. See [operator provisioning](h2-tenant-sessions.md#operator-provisioning-pages-192).
2. `POST /api/host/tenants/{tenantId}/billing/payment-link` with
   `{ "tier": "light" | "regular" | "heavy" }` returns a Stripe-hosted
   payment link bound to that tenant. Send the link to the customer; they
   pay on Stripe's pages.
3. Stripe calls `POST /api/host/billing/webhook`. Configure the Stripe
   webhook endpoint for `checkout.session.completed`, `checkout.session.expired`,
   `customer.subscription.created/updated/deleted`,
   `invoice.payment_failed`, `invoice.paid`, and `invoice.payment_succeeded` events. The endpoint
   verifies the Stripe signature against the raw body before trusting
   anything in it; events are applied exactly once (replays are durable
   no-ops), and every entitlement change lands in the operator audit
   trail with the Stripe event ID as the reference.
4. `GET /api/host/tenants/{tenantId}/billing` shows the tenant's current
   tier, subscription status, trial deadline, access state and retention date.

## Retry-safe creation (#227)

Both payment-link and checkout creation first commit a pending row in
`h9_billing_operations`: operation ID, unique idempotency key, tenant, kind,
tier, original price ID, checkout origin when applicable, status and timestamps.
Stripe object ID and URL are recorded on completion. Checkout operations also
retain Stripe's session status and actual `expires_at` in Unix seconds (#248),
separately from the operation's pending/completed/failed retry status.
Every Stripe POST sends
the stored key as `Idempotency-Key`; retries use the stored request, including
after a configuration change or process restart.

Reservation checks and insertion take the tenant lock used by webhook handling
(`SELECT ... FOR UPDATE` on PostgreSQL, `BEGIN IMMEDIATE` on SQLite). A second
transaction takes the same lock, rechecks tenant availability and the checkout
subscription guard, reads the operation, and holds the lock through the Stripe
POST and result commit. Concurrent callers wait and then return the committed
result without another POST. This also coordinates separate service instances.
The tradeoff is that a slow Stripe request holds a tenant lock on PostgreSQL
and the metadata writer transaction on SQLite until it finishes. There is no
in-memory reservation or lease timeout to recover after a process crash.

- **Payment links:** the same tenant and tier reuse the completed `{id, url,
  tier}` indefinitely. Different tenants or tiers have separate operations.
  Completion writes `h9_billing_links` and `billing.payment_link.created` in
  the same transaction, once per creation; reuse writes neither. Legacy link
  bindings remain valid for webhooks, but their URLs were never stored, so
  they cannot be reconstructed as reusable operation results.
- **Checkout:** the second request returns the reserved session's `{id, url}`.
  While the first POST is running, it waits for the database lock. Reservation
  is per tenant across all tiers: requesting another tier still returns the
  original session and its original tier, while it remains usable. A cached
  URL is reusable only with recorded **`open` status and a future Stripe
  `expires_at`**. There is no local 24-hour reuse window. At the exact expiry,
  after consumption, or when lifecycle/expiry evidence is unknown (including
  legacy rows), a fresh operation gets a fresh key. The execution transaction
  rechecks eligibility because expiry or a webhook can intervene after selection.
  Session state comes from Stripe's creation response and verified webhooks;
  reuse does not perform a live Stripe lookup. `billing.checkout.created` fires once per
  recorded creation, and checkout does not insert a payment-link binding.
- **Failure and recovery:** Stripe failures return `STRIPE_REQUEST_FAILED`
  (502) and commit `failed` with the original key and request. A retry resumes
  that operation; a timeout or 5xx never authorizes a new key. If a process
  dies before result commit, the committed reservation survives as pending
  (or retains its earlier failed state) and the database releases its lock.
  A subsequent caller can immediately resume it using the same key, including
  a stale pending operation. Unresolved operations are never discarded because
  of session expiry or a webhook. Reconciliation first resolves the original
  key, then reserves a replacement if the returned session is unusable. It
  never extends Stripe's expiry or overwrites terminal webhook evidence with
  an old `open` POST response. A fresh response with unusable or unknown state
  returns `STRIPE_REQUEST_FAILED` rather than returning its URL or creating
  sessions indefinitely; its completed operation is not reusable.
  Stripe's retention of its idempotency result
  bounds recovery of an ambiguous external creation; this table does not
  provide a separate Stripe-object lookup after that result is forgotten.

The operation table participates in encrypted reference backups and tenant
erasure. Initialization is additive and repeatable on SQLite and PostgreSQL.
No new error code is introduced: invalid paid tiers remain
`BILLING_TIER_INVALID` (400), unavailable tenants `TENANT_UNAVAILABLE` (403),
missing checkout origin/client support `BILLING_CHECKOUT_UNAVAILABLE` (503),
and a bound subscription other than `canceled` or `incomplete_expired` remains
`BILLING_SUBSCRIPTION_EXISTS` (409), including when a reusable session exists.

Checkout completion consumes the matching session even when unpaid or stale
for entitlement reconciliation. Expiration retires the session without changing
entitlements, access or subscription bindings. A stored session ID can resolve
its tenant when a checkout webhook has no metadata. Accepted subscription
lifecycle events conservatively consume earlier checkout reservations for that
tenant, so cancellation followed by re-checkout cannot return the previous URL.
Pending/failed reservations also retain terminal evidence for later timeout
reconciliation. Stripe event creation time fences this invalidation: later
reservations are unaffected (reservations in the same second are conservatively
included). Terminal state never returns to `open`; replayed events remain no-ops.

## Event reconciliation (#211, #242)

The verified event must include a nonnegative integer `created` timestamp
in Unix seconds; missing or invalid timestamps return `STRIPE_EVENT_INVALID`
(400). Only the exact event types listed above can change billing. Other
types, including unlisted `customer.subscription.*` types, are recorded in
`h9_billing_events` as `ignored` without resolving or changing a tenant.

Subscription and invoice events must refer to the tenant's currently bound
subscription. A missing or different subscription is recorded as
`foreign_subscription` and cannot change the tier, status, access, retention
dates, customer or subscription binding. Tenant metadata and customer lookup
locate a tenant; they do not authorize arbitrary updates or invoices to bind
a subscription. Binding creation or replacement is limited to checkout
completion with tenant metadata (or the existing stored operator payment
link), and `customer.subscription.created` for the already-bound customer.
Checkout resolved only through customer lookup cannot replace a binding.

The billing row keeps independent subscription, invoice and checkout creation
times in `stripe_ordering` (internal JSON). An event strictly older than its
domain's watermark is `stale`; equal-second events are reconciled. The public
`lastStripeEventCreated` remains the maximum creation time of any applied
event, for diagnostics only. Invoice bookkeeping cannot suppress subscription
updates, or vice versa. Rejected or ignored events advance neither value.
The subscription check precedes ordering, so an event for a foreign
subscription is classified as `foreign_subscription` even if it is older.

Stripe timestamps have one-second precision and event IDs do not establish
chronology. Reconciliation uses these explicit tie rules, without a Stripe
lookup or treating delivery order as chronology:

- Subscription status precedence, strongest first: `canceled`,
  `incomplete_expired`, `unpaid`, `past_due`, `incomplete`, `trialing`, `active`.
  Other statuses rank below these, with lexical ordering to resolve ties.
  Access-changing subscription evidence follows the same precedence; a pause
  wins over activation at the same second. Equal cancellation snapshots use
  the earlier pause deadline. Incomplete and past-due events do not themselves
  grant or revoke access.
- Successful transitions supply tier evidence independently of status. A paid
  checkout or an active subscription with a recognized price can convert a
  trial (#212); invoices and incomplete/unpaid transitions cannot. A
  trialing subscription also supplies tier evidence, but it does not convert
  a trial (#243): while the trial deadline survives, the trial entitlement
  and expiry govern, whatever paid tier is recorded, until an active
  subscription or a paid checkout clears the deadline.
  This evidence is retained even when a restrictive subscription status wins
  the same-second tie: a paid tier may coexist with paused access. Newer tier
  evidence wins; at the same second subscription evidence outranks checkout,
  then the lower paid tier wins if successful prices conflict.
- Invoice success wins over failure at the same second. A failed invoice
  temporarily reports `past_due` only over an `active` subscription snapshot
  that is strictly older. An equal/newer subscription snapshot takes priority.
  Invoice success removes that invoice-only indication; invoices never grant
  a tier, clear a trial deadline or restore paused access.
- Checkout is a binding/conversion domain, not a subscription status snapshot.
  Verified payment may grant a tier and restore access, subject to newer
  subscription access evidence (and subscription precedence at equal seconds).
  Replacing a different bound subscription still requires a strictly newer
  checkout/subscription binding event than the existing binding, subscription
  and checkout watermarks. Replacement resets the old subscription's ordering;
  events older than the new binding remain stale. Same-binding checkout does
  not prevent equal-second subscription or invoice reconciliation.

Resolution, checks, event recording, billing writes and audit entries share
one database transaction. PostgreSQL locks the tenant row before reading the
billing state, including when no billing row exists yet; SQLite serializes
writes with `BEGIN IMMEDIATE`. Replayed IDs remain durable no-ops, including
IDs previously recorded as stale, foreign or ignored. Stale and foreign events
do not send pause notifications or entitlement-change audits.

Initialization adds the nullable ordering column using the existing guarded
column migration and is safe to repeat. Legacy rows seed each domain from the
old global watermark and their committed billing state, conservatively
preserving the older-event fence; the old event log lacks Stripe creation
times and cannot recover domain history from receipt times. Equal-second
events can still reconcile. Rows without a historical watermark preserve their
stored billing state without rejecting any valid creation time (including zero).
Only compact billing evidence is stored, not raw Stripe
payloads. Reconciliation evidence survives reload and shares the billing row's
backup and erasure lifecycle.

## Past-due behaviour (amended by #197)

- A failed payment puts the subscription `past_due` while Stripe retries;
  access continues during the retry window.
- When the subscription goes `unpaid` (retries exhausted), the tenant's
  hosted product access **pauses**: product requests are refused with
  `BILLING_ACCESS_PAUSED` (403). Data is retained; nothing is deleted.
  Identity, billing, authorized export and closure remain available. A
  cancelled subscription pauses the same way at period end.
- The operator is notified when a tenant enters the paused state (audit
  entry `billing.access.paused`, plus email to the operator notification
  address when mail is configured).
- Resolution is payment in Stripe, authorized export, or workspace closure.
  When the subscription returns to active, the webhook restores the paid tier.
  There is no drop-to-Free method, route or UI action.
- Data is retained for 30 days from `pauseEffectiveAt`; erasure then enters the
  existing D-84 operator maintenance flow. Trial expiry uses this same state
  with `TRIAL_EXPIRED` (403) and audit reason `trial_expired`.
- There is no automatic downgrade and no grace window beyond Stripe's
  retry cycle.

## Scheduled work (#226)

The hosted scheduler expires trials and checks billing access before admitting
due jobs. Paused tenants create no new scheduled occurrences; their jobs stay
enabled and due so the next tick can run them after payment restores access.
Already queued occurrences fail with `TRIAL_EXPIRED` or
`BILLING_ACCESS_PAUSED` before source access or `computeAttempts` admission.
Execution rechecks and delivery checks also enforce billing, including before
shared-digest rendering and its compute charge. A pause during work stops it at
the next recheck; previously admitted compute is not refunded. Delivery denials
record the billing code on the cancelled delivery without stopping the job.
The hook is optional for compositions without hosted billing; manual enqueue
retains its existing request gate and claim semantics.

## Scope notes

- Composed on the single-node hosted server. The serverless invocation
  composition keeps `/api/host` closed (404), so billing routes —
  including the webhook — are not exposed there yet.
- Tests stub the Stripe client; the suite never calls Stripe.
