# Hosted multi-tenant architecture — draft

Status: proposal for review, not an implementation or deployment authorization.
The hosted and embeddable/white-label direction is accepted; the recommendations,
API additions, operating targets and rollout below still need design approval.
Single-node self-hosting remains the default product.

**2026-10-10 deployment update:** [ITD D-18](itd/D-18-serverless-development-deployment.md)
confirms Lambda/Aurora automatic idle pause for the first developer/tester AWS
deployment. [The serverless phase specification](aws-serverless-plan.md) is proposed
for review and activates H9/H10 correctness work for ephemeral/overlapping
invocations. Older unscheduled-scale-out language below is the historical survey
baseline, not permission to skip these gates. H11/H12 remain unscheduled, and this
document does not authorize cloud resources or spending.

This draft reads [SOLUTION_DESIGN.md](../SOLUTION_DESIGN.md) as the contract,
especially D13, Phase 5, Phases 3b/3c and §§12–14. It does not amend that document.
The original survey predates the H1–H8 implementation and D-18's revision of
D11/D12. Read its baseline statements with the dated decisions and rollout
updates. Statements labeled **Current** describe surveyed code. **Proposed** and
**Recommendation** describe future work. `HQ-*` references identify open questions
collected in §7; proposed error codes and environment variables are not shipped.

## 1. Goal & non-goals

Provide an optional hosted service in which independent tenants can author and
consume analyses, dashboards and prepared datasets, with authenticated embedding
inside another product. Preserve QuickSight-compatible asset semantics, namespace
principals, sharing, RLS/CLS and portable definitions while adding an operational
tenant boundary. Make branding configurable without presenting security or
unsupported functionality as cosmetic choices.

The hosted option must support a safe first deployment on one node and a measured
path to multiple instances. Scaling must preserve D13's execution modes, refresh
lifecycle, named errors and provenance through the `refresh(key, load)` / `read(key)`
boundary. No customer should receive another tenant's definitions, query results,
cached rows, credentials, report contents or job history. Resource limits must
bound interference; shared infrastructure does not promise physical isolation.

**Non-goals for this draft's first rollout:** billing vendor integration, pricing
or subscription tiers (usage/entitlement hooks only); multi-region operation;
distributed analytical execution; guaranteed service levels without measurements;
anonymous embedding, embedded authoring or cross-tenant sharing by implication;
an organization hierarchy or dedicated tenant deployments without a demonstrated
need. Those product choices remain explicit questions.

The work here is documentation only. It introduces no dependency, implementation,
infrastructure, credentials or external-service operation. A future reference
deployment starts with Docker Compose; Helm is a later packaging option. Neither
is a claim that a service has been deployed. The static demo continues to say
“Needs hosted API” for unavailable functionality and “visual fidelity not measured.”

Success for a future hosted build requires tenant isolation and bypass tests on
every data path, restart and recovery tests, measured fairness under concurrent
tenants, and embed authorization/browser tests. DuckDB, Postgres and fixture/shared
post-processing paths must agree on enabled semantics. Passing local regression
tests is not proof of QuickSight API, rendering or service-level parity.

## 2. Tenancy model

### Existing primitives and limits

The survey baseline is commit `10fea78f`. These are implementation facts, not
inferences from the phase names:

| Current code | What it establishes | What it does not establish |
| --- | --- | --- |
| [security.ts](../packages/api/src/security.ts), [namespace-routes.ts](../packages/api/src/namespace-routes.ts) | `Identity = {namespaceId, userId}`; namespace-local users, groups, roles, invitations and dataset policies; namespace-prefixed routes must match the authenticated identity | A tenant lifecycle, global organization membership, built-in login or platform-operator role |
| [organization.ts](../packages/api/src/organization.ts), [sharing.ts](../packages/api/src/sharing.ts) | Flat folders, analyses/dashboard references or copies, namespace-local viewer/co-owner grants; folder and asset restrictions both apply | An organization entity or parent/child hierarchy; sharing does not grant dataset access |
| [index.ts](../packages/api/src/index.ts), [store.ts](../packages/api/src/store.ts) | Trusted startup data roots per namespace; overlap rejected; unconfigured namespaces have no fallback to default | Dynamic hosted asset storage; the sales bindings still require matching schemas |
| [prep-routes.ts](../packages/api/src/prep-routes.ts), [connector-routes.ts](../packages/api/src/connector-routes.ts) | Prepared datasets and sources resolve by namespace and owner; Blaze keys encode `[namespaceId, userId, datasetId]`; upload staging is per owner | Shared prepared datasets, durable uploads across nodes or arbitrary protected-source execution |
| [automation-store.ts](../packages/api/src/automation-store.ts), [automation-state.ts](../packages/api/src/automation-state.ts) | Cloned in-memory state, optional single-process atomic JSON replacement | Database transactions across stores/processes; legacy refresh/report/alert records have no namespace field |
| [job-store.ts](../packages/api/src/job-store.ts), [job-runner.ts](../packages/api/src/job-runner.ts), [tenant automation](tenant-automation.md) | H7 tenant/namespace/owner jobs, durable occurrences and recipient delivery outbox; transactional transfer-or-stop at member removal; rendering under current recipient permissions | Multi-node scheduler coordination; exactly-once SMTP |
| [ai-settings.ts](../packages/api/src/ai-settings.ts) | Namespace-local provider configuration and encrypted saved keys | A general tenant secret service or distributed configuration store |

Roles currently include `administrator`, `author`, `author_ai`, `reader` and
`reader_ai`. A namespace administrator can create an unused namespace through PUT;
the code copies that administrator into it but issues no credential. This is a
self-hosted registry operation, not hosted tenant onboarding. Legacy automation is
restricted to the default namespace's administrator when security is configured.
Prepared-dataset refresh scheduling is separately keyed by namespace and owner.

### Options and recommendation

| Option | Benefit | Cost or risk |
| --- | --- | --- |
| One namespace per tenant, plus a small tenant lifecycle record | Reuses every existing identity and sharing boundary; simplest isolation audit and migration | A tenant cannot yet have independently administered sub-workspaces; multi-tenant users need explicit tenant sessions |
| Organization with several member namespaces | Supports product accounts containing teams/environments; organization-wide lifecycle and configuration | New identity/membership model, delegation rules, inheritance and namespace switching; `OrganizationService` supplies none of these today |
| One shared namespace with a tenant column in application data | Fewer namespace records | Asset, principal, folder, secret and scheduler separation would need rebuilding; RLS alone cannot isolate metadata; reject for the initial design |
| Separate deployment/database per tenant | Smaller resource and failure blast radius | Provisioning, upgrades and capacity overhead; a placement option if isolation needs justify it, not the default |

**Decision (product owner, 2026-09-30):** introduce an opaque `tenantId` with exactly one
member namespace initially. Keep namespace IDs globally unique within a deployment,
and enforce a unique tenant-to-namespace mapping. Do not rename namespaces to
organizations or change portable QuickSight definitions. The tenant record holds
lifecycle, configuration revision, placement and limit-policy references, not data
grants. This permits a later one-to-many relationship without granting access across
namespaces now. An organization concept, if approved, is separate from folders.

The authenticated request context becomes a server-created
`{tenantId, namespaceId, userId, authorizationRevision}`. Derive `tenantId` from
the verified namespace membership; never accept it as authorization from a body,
query string, imported bundle or arbitrary header. One external identity may map
to several memberships, but each session selects and verifies exactly one. A
tenant administrator is not a platform operator. Operator provisioning credentials
must use a separate audience and permission boundary, with audited operations and
no automatic right to query tenant data.

**Proposed storage invariants:** composite unique keys and foreign keys include
tenant and namespace on assets, policies, users, groups, folders, jobs, sources,
secrets and revisions. Prepared datasets additionally retain `ownerUserId` until
sharing semantics are approved (HQ-4). Globally unique IDs do not replace scoped
lookups. Database accessors require the authenticated context; transactional tenant
row policies provide a second boundary where supported. Imported IDs/ARNs are
portable references to rebind within that context, never storage paths or grants.

### QuickSight tenant model as prior art

Surveyed from public AWS documentation and the AWS QuickSight multi-tenancy
design guidance (no AWS access was used; behavior below is documented, not
measured). The mapping informs this draft but does not override OpenSight's
existing isolation boundaries.

| QuickSight concept | OpenSight analogue | Disposition |
| --- | --- | --- |
| AWS account + subscription (the effective tenant boundary; SPICE capacity pooled per account per region) | No direct analogue; the deployment is the boundary | Diverge: OpenSight has no account construct. The proposed `tenantId` lifecycle record is an addition QuickSight never needed because AWS account lifecycle covers provisioning, suspension and deletion. Keep the record. |
| Namespace (Enterprise): partitions users and groups; sharing UI is namespace-scoped; `default` always exists; 100 per account by default | OpenSight namespace | Diverge carefully: QuickSight namespaces partition **users and groups only** — assets (data sources, datasets, analyses, dashboards) are account-scoped and reachable by permission grant, including cross-namespace grants via API. OpenSight namespaces already scope assets and metadata. Do **not** weaken that to match QuickSight; the current boundary is stronger and the HQ-1 recommendation preserves it. |
| `RegisterUser(namespace)`: one person becomes a separate QuickSight user per namespace; the namespace qualifies the user ARN (`user/<namespace>/<name>`) | Membership records keyed by namespace | Clone: matches the draft's rule that each session selects and verifies exactly one membership. Note QuickSight users cannot be transferred between namespaces — a new registration is required. |
| ADMIN / AUTHOR / READER roles (+ Pro variants, custom permission profiles) | administrator / author (+`_ai`) / reader (+`_ai`) | Mostly clone: the cohort semantics match. OpenSight's `_ai` roles have no QuickSight analogue. Custom permission profiles (e.g. restrict data-source creation) are a later refinement, not a launch requirement. |
| `GenerateEmbedUrlForRegisteredUser`: provisioned users; session lifetime 15–600 minutes; embeds dashboards, visuals, Q, or the full console | Phase 3c signed embed URLs | Clone the shape: prior art for HQ-7 lifetime bounds (15–600 minutes) and for embedding the authoring console, which the draft leaves as HQ-6. Only registered authors can create/own assets in QuickSight — embedded authoring is not an anonymous feature there either. |
| `GenerateEmbedUrlForAnonymousUser` + `SessionTags` for tag-based RLS: URL valid 5 minutes, session 10 hours; namespace passed as the anonymous user's *virtual* namespace for cost attribution; domain allowlist overridable per call (up to 3) | No analogue — anonymous embedding is a draft non-goal | Reference only: if HQ-6 ever selects anonymous embedding, QuickSight's session-tag pattern (tag keys bound to dataset columns, values asserted by the issuing server) is the proven design. Do not pre-build it. |
| Static + runtime `AllowedDomains` for embed origins | Proposed `allowedParentOrigins` + server-owned embed-origin registry | Clone the two-level model; QuickSight's runtime override is itself bounded by an IAM condition (`quicksight:AllowedEmbeddingDomains`), which is the analogue of this draft's operator policy cap on tenant origin lists. |
| SPICE: shared in-memory engine, capacity pooled per account/region, logically (not physically) isolated between tenants | Blaze artifact backend + per-tenant/node budgets | Clone the honesty: QuickSight documents logical tenant isolation over shared regional infrastructure — the same posture this draft's §1 takes. One deliberate behavioral divergence: QuickSight keeps serving the **previous snapshot** while a SPICE refresh runs; this draft's §5 removes readability during refresh (`BLAZE_REFRESH_IN_PROGRESS`). That is a fail-closed choice (never serve data as current when it is known-invalidating), not an oversight. Revisit only with a product decision. |
| Pricing: user-based (authors per seat, readers per seat or per session) vs capacity (bulk reader sessions for embedded/large-scale, no user provisioning); SPICE billed per GB pooled at account level | HQ-14 usage hooks | Inform: the natural OpenSight analogue is per-seat entitlements + tenant storage budgets + reader-session usage events — exactly the units HQ-14 asks to define. QuickSight's capacity-pricing lesson is that unprovisioned embed scale needs bulk sessions, not per-user metering. |

What this validates: AWS's own ISV guidance says the first multi-tenancy design
decision is whether tenants create or edit resources — if they do, namespaces are
the recommended isolation unit. That is precisely the draft's HQ-1 recommendation
(one namespace per tenant, lifecycle record separate), so the recommendation stands
with prior art behind it. The second AWS design decision (RLS vs a dataset per
tenant; true isolation between cached datasets requires a dataset per tenant) is
already reflected in the draft's prepared-data gate: tenant-scoped raw snapshots
or security-partitioned artifacts, never shared snapshots with per-reader
filtering after aggregation.

What this cautions against: cloning QuickSight's namespace semantics verbatim
would *reduce* OpenSight's current isolation (assets would leak from
namespace-scoped to deployment-scoped). The tenant lifecycle record, the
asset-scoped namespace, and the fail-closed refresh behavior are deliberate
divergences, recorded here so a future "match QuickSight" instinct does not
accidentally regress them. QuickSight-compatibility-first (AGENTS.md §2)
applies to asset and security *semantics*, not to weakening OpenSight's tenant
boundary to QuickSight's account-scoped asset model.

### Onboarding and lifecycle

**Proposed operator API:** `POST /api/host/tenants` accepts a display name and an
initial administrator's verified external-subject reference. A required idempotency
key is scoped to the operator and payload hash. It returns `201` with
`{tenantId, namespaceId, state: "provisioning", operationId}`; replay returns the
same operation, while reuse with a different payload returns `409`.
`GET /api/host/operations/{operationId}` exposes safe progress/errors, and
`GET /api/host/tenants/{tenantId}` returns lifecycle and configuration revision.
These are OpenSight administration proposals, not QuickSight API action shapes.

1. In one metadata transaction, reserve opaque IDs, record the operation, create
   the namespace and administrator membership, set default limits and keep data
   access disabled. Do not copy fixture assets, default secrets or another
   tenant's source bindings.
2. Idempotently establish server-owned source/storage prefixes, configuration and
   invitations. Any external work is recorded durably for retry, not hidden inside
   a database transaction. Failed provisioning stays inaccessible with a safe
   error and resumable operation; compensation removes only resources it owns.
3. Verify authentication mapping, tenant constraints and required configuration,
   then atomically mark `active`. Missing optional embedding/SMTP/AI configuration
   leaves those capabilities explicitly unavailable, not the tenant falsely ready
   for them. Credentials are delivered through the identity system, never returned
   in metadata responses or committed configuration.
4. Hosted mode restricts the existing namespace-creation path to this provisioner;
   tenant administrators cannot create untracked tenants or escape quotas. Signup
   and tenant-admin delegation are product choices in HQ-2.

`POST /api/host/tenants/{tenantId}/suspend` and `/resume` are proposed audited,
idempotent transitions. Suspension increments the authorization revision, blocks
new requests and job admission, revokes sessions/embeds and cancels queued work;
in-flight work rechecks before publishing. `DELETE` starts a tracked `deleting`
operation, not immediate blind row removal. Revoke access first, then remove
artifacts, uploads, secrets and metadata under the approved retention policy.
Retain a deletion tombstone so retries/restores cannot resurrect access. Retention,
backup purge timing and tenant-admin deletion authority remain HQ-10.

## 3. Isolation guarantees

These are **proposed acceptance guarantees** for a hosted release, not claims that
today's API is ready for untrusted multi-tenant traffic. The threat model includes
authenticated tenants guessing other tenants' IDs, forging identity assertions,
replaying embeds, importing malicious references and exhausting shared resources.
It does not claim isolation from a compromised host administrator or shared runtime;
stronger process/deployment boundaries are a separate requirement (HQ-8).

### Data and authorization

**Current:** [security.ts](../packages/api/src/security.ts) resolves registered
namespace users through an injected credential verifier. The HTTP boundary rejects
forged principal headers and query bodies. The query engine's
[security resolver](../packages/query-engine/src/security.ts) binds policy to both
namespace and dataset, rejects unresolved principals, ORs matching row rules and
denies protected columns unless explicitly allowed (deny wins). The
[planner](../packages/query-engine/src/planner.ts) applies RLS before user
aggregation/calculation stages and rejects denied-column references.

There are important limits: the API policy service is bound to `sales`, and absent
stored policy produces a local `rowLevel: false` default. That is not an acceptable
implicit default for an unresolved hosted dataset. Prep accepts trusted
`unrestricted` source bindings and rejects protected ones; cached prepared queries
do not yet implement general per-reader RLS/CLS. Asset sharing is independent of
dataset permissions. Administrators bypass folder/asset restrictions, not row and
column policies.

**Required hosted ordering:**

1. Authenticate the session/service credential, resolve active tenant membership
   and required capability, then perform a scoped asset lookup. Unknown or foreign
   resources use the same not-found response, including list/search/history paths.
2. Resolve the entire dataset/source dependency graph through trusted bindings.
   Require explicit security metadata for every leaf. Reject absent policy,
   unsupported protection or cross-tenant references before opening a source,
   compiling a preview or reading an artifact.
3. For a physical relation containing multiple tenants, apply an immutable
   server-bound tenant predicate **AND** the user's RLS predicate. User row-rule
   ORs, parameters, joins, PRE_FILTER calculations and administrators cannot widen
   this outer boundary. A tenant-specific source still requires ownership and
   source authorization; a namespace name alone does not filter shared rows.
4. Resolve CLS over all dependent physical columns, including calculations,
   filters, sorts, grouping and exports. Reject denied references by name rather
   than silently removing columns. Execute SQL-mappable rules in the dialect
   layers and retain equivalent server-side semantics for cached/fixture paths.
5. Recheck authorization, policy and resource revisions before publishing results
   after asynchronous execution. A change during execution cancels publication.
   No metadata/auth availability failure permits a fallback to default or stale
   policy. Already delivered browser data cannot be recalled.

Use composite database constraints plus transaction-local tenant context, including
pooled-connection cleanup; application roles must not bypass row policies or own
tables in a way that defeats them. Test missing context and reused connections.
Apply the same checks to preview, output rows, visual queries, downloads, reports,
alerts, AI/schema access and source discovery. Never hand object-store credentials
or raw Blaze URLs to a browser.

**Prepared data gate:** initially retain owner-scoped prep and the protected-source
refusal (`PREP_SECURITY_REJECTED`). Before sharing or embedding arbitrary prepared
datasets, choose and prove either (a) tenant-only raw snapshots with per-reader
RLS/CLS before every aggregation, or (b) snapshots partitioned by a stable effective
security context, with policy/principal revision in their identity. Aggregation can
erase security columns, making later row filtering impossible. Until that is solved
for a pipeline, protected materialization is unsupported; neither a refresher's
administrator identity nor a tenant-prefixed key grants readers its data. HQ-4
covers the product scope; the isolation requirement is mandatory in either model.

§14's prep graph remains authoritative: earlier-step `from`, explicit/default
output, at most five consumers, full-stage validation and output-path
materialization rules. Namespace isolation applies to all reusable dependencies
and disconnected preview branches, not just the selected output. Preserve graph,
expansion and result budgets; importing a pipeline grants no source access.

### Auth, sessions and embedding

**Current:** `/api/session` reports the verified user; it is not a login/session
store. `SecurityOptions.authenticate` supplies verification. The shipped CLI does
not wire a hosted verifier, and SDK SSO is a stub. HQ-3 (decided 2026-09-30):
built-in email + password with TOTP MFA ships first; external OIDC is the
designed follow-on verifier behind the seam.

**Proposed:** hosted startup must refuse to expose tenant routes without a verifier,
durable membership store and trusted public-origin configuration. Keep session
records or revocation/version records in authoritative metadata, scoped by tenant,
namespace, subject and audience. Verify issuer, audience, expiry and current
membership; switching tenant requires an explicit verified session exchange.
Cookie sessions, if selected, use secure, HTTP-only, host-only cookies and CSRF
protection; never share cookies across customer domains. Browser storage and cache
keys include the tenant and are cleared on switch/logout. Service credentials stay
on the embedding product's server and cannot become broad browser API credentials.

Tenant suspension, user removal, policy changes and key/config rotation must take
effect for subsequent authorized operations on every node. The safe initial model
reads authoritative revisions on each request; any later caching requires a
specified revocation bound and tests. Signing keys include key IDs and tenant-bound
claims; a token valid for one tenant/origin/audience must fail everywhere else.

### Compute, Blaze and scheduler fairness

**Current:** Blaze has global byte/row/cell caps, LRU eviction and one intake
reservation per process for refresh/direct materialization. Keys distinguish
namespace and owner, but one tenant can consume capacity or force another's
eviction. Accounted bytes are not a process RSS limit. Upload staging/queues and
DuckDB working memory add separate costs. These are bounds, not fair scheduling.

**Proposed:** admission requires both a tenant budget and a node budget. Bound
concurrent queries, refreshes, source connections, uploads, queued jobs, decoded
snapshot bytes, artifact/disk bytes, result bytes and execution time. Start with
equal tenant admission shares and bounded per-tenant queues; weights/tier values
remain HQ-8. Reserve refresh capacity so a query burst cannot starve freshness,
and retain global headroom. Evict within a tenant's allotment before borrowing
unused shared capacity. Decline work explicitly (`TENANT_LIMIT_EXCEEDED`, proposed
429 with retry guidance); never truncate a dataset to fit. Stop/cancel execution
when budgets expire, with a safe diagnostic.

Worker processes with memory/CPU limits are the recommended next boundary when
untrusted analytical work can block the API event loop or cause process-wide
failure. Fair queues alone do not bound native memory, garbage-collection pauses,
disk pressure or shared source load. Before admitting unrelated hosted tenants,
measure contention and cancellation; reject workloads that cannot be bounded in
the chosen execution mode. Dedicated placement remains optional and unpriced.

Every job carries tenant, namespace, initiating/owning principal, target revision,
run ID and due occurrence. Reauthorize at execution and before output delivery;
never execute as an all-tenant administrator. Tenant suspension/deletion cancels
admission and publication. Scope recipients, histories, alert state and usage
records as carefully as data. Legacy default-only records require the offline
[H7 migration](tenant-automation.md) before hosted execution. The hosted renderer
uses the durable dataset/source authorization path and recipient identities;
the unscoped legacy snapshot service is not used.

The hard problems are revocation racing with long queries, security through
aggregated caches, tenant restore in shared metadata, native-memory fairness,
lost invalidations, and duplicate externally visible job effects after crashes.
The release gates in §8 require failure tests for these; they are not solved by
adding tenant IDs or a distributed lock alone.

## 4. Embedding & white-label API surface

### Shipped Phase 3c contract

The [embedding service](../packages/api/src/embedding.ts),
[SDK](../packages/embedding-sdk/src/index.ts) and
[renderer](../packages/web/src/embed-main.tsx) implement the following:

| Surface | Current behavior |
| --- | --- |
| `POST /dashboards/{id}/embed-url` (also `/api/dashboards/...`) | Authenticated caller only; body `{parentOrigin, visualId?, expiresInSeconds?}`; TTL 60–900 whole seconds, default 300; response `{url, expiresAt}` |
| `GET /embed/dashboards/{id}?token=...` | Single-use HMAC-SHA256 signed bearer URL for a namespace, user, dashboard, optional visual and exact parent origin. The signed claims include issue and expiry times and a random nonce. Anyone holding the URL can read its claims. It grants no general API access. |
| Server configuration | One trusted public origin and parent-origin allowlist for the process; signing secret from `OPENSIGHT_EMBED_SECRET`; no caller-selected host or client signer |
| Authorization | Current membership and folder/asset grants rechecked on load, viewer query security applied, expiry and asset grants rechecked after asynchronous rendering |
| Browser boundary | Credentialed CORS only for issuance; exact origins, CSP `frame-ancestors`, script nonce, `no-store`, `no-referrer`; URL removed from frame history after load |
| SDK | `createEmbeddingClient`, `generateEmbedUrl`, `embedDashboard`, `embedVisual`; `refresh()` and `destroy()`; ready/expired/error callbacks with origin/window checks |
| Authentication hook | `getAuthorization` plus `onAuthenticationRequired`; OIDC/SAML/exchange are not implemented; `ssoNotConfigured` is an explicit stub |

This renders a snapshot of supported visuals using the namespace's sales binding.
The API stores a hash of the signed nonce and its expiry at issuance. The first
valid GET atomically deletes that record before rendering. Concurrent or later
replays receive the same `401 INVALID_EMBED_TOKEN` as expired URLs (#492).
The SDK's `refresh()` obtains a fresh URL for each snapshot. Expiry replaces the
view, but cannot erase data already received. Current SDK validation requires the returned
origin to equal `apiOrigin` and the v1 token shape; custom origins or a new token
format need an explicit SDK upgrade. The iframe title includes OpenSight and the
renderer has fixed presentation. There is no tenant branding/custom-domain API.
See [Phase 3c documentation](folders-sharing-embedding.md) for existing limits.

### Proposed tenant configuration

All additions below are OpenSight-local versioned contracts, **not implemented**.
Continue the plain `node:http` resource/validation patterns. Preserve v1 issuance
for its current semantics; do not silently turn its token into a session token.
QuickSight compatibility applies to asset/security meaning and, per the
2026-09-30 product decision (HQ-12), to API shapes for tenancy, identity and
embedding: match QuickSight's action/parameter/session semantics wherever they
do not weaken the tenant boundary. The documented AWS embed actions, lifetimes
and options are surveyed as prior art in §2 ("QuickSight tenant model as prior
art"); the remaining compatibility specifics (naming/versioning policy, adapter
scope, evidence bar) are HQ-12.

| Proposed endpoint | Authority and contract |
| --- | --- |
| `GET /api/embedding/config` | Tenant administrator; returns effective non-secret config, revision and supported capabilities |
| `PUT /api/embedding/config` | Tenant administrator within operator policy; `If-Match` revision required; replaces validated config, increments revision and revokes sessions when security settings change |
| `POST /api/embedding/sessions` | Registered user, or explicitly authorized server credential acting through a verified subject mapping; creates a bounded embed grant |
| `DELETE /api/embedding/sessions/{id}` | Issuer or tenant administrator in the same tenant; revokes grant, redemption and future requests |
| `POST /api/embedding/sessions/{id}/renew` | Reauthenticate original authority and reauthorize the subject and asset; issue fresh bootstrap URL; an expired embed token alone cannot renew |
| `POST /api/embedding/domains` | Tenant administrator if operator permits; creates a pending hostname claim and verification challenge, no active routing |
| `POST /api/embedding/domains/{id}/verify` | Verifies domain control and certificate readiness; activation is an audited state transition |
| `GET /api/embedding/domains`, `DELETE /api/embedding/domains/{id}` | Tenant administrator; inspect status or revoke routing and affected sessions |

Proposed configuration fields are `enabled`, `allowedParentOrigins`,
`embedOriginId`, `maxSessionSeconds`, `appearance` and `features`. A server-owned
registry resolves `embedOriginId`; a body cannot supply an arbitrary signing or
redirect origin. `appearance` can reference a tenant-owned theme and validated
logo/favicon assets, plus bounded text such as product name and iframe title.
Use approved color/font/layout tokens, not executable HTML, arbitrary CSS or
unrestricted external asset URLs. Theme resources retain their existing portable
meaning; service chrome/branding metadata lives separately. Light/dark behavior,
which chrome can be removed and whether branding removal is available to everyone
are HQ-5. Required legal notices are not a UI theme switch.

`features` describes supported capabilities such as parameter controls, filtering
or export; it cannot confer authorization. Unsupported flags fail with proposed
`EMBED_FEATURE_UNSUPPORTED` (422), not a simulated control. Embedded authoring,
anonymous access, exports and saved reader state require explicit product choices
(HQ-6). Configuration edits use optimistic concurrency (`412` on revision conflict),
reject unknown fields and enforce operator caps. A tenant cannot widen its origin
list beyond operator policy or set an unbounded session lifetime. Exact caps and
default session lifetime remain HQ-7; the existing v1 TTL is unchanged.

### Proposed session issuance and browser flow

The session request contains `{dashboardId, visualId?, parentOrigin,
requestedDurationSeconds?, initialParameters?}`. The server resolves tenant and
user from authentication. A product backend integration may additionally submit
an external-subject reference **only** when its server credential is allowed to
use a preconfigured subject-to-membership mapping. No request may assert groups,
roles, raw policy or an arbitrary target namespace. Unresolved subjects fail closed;
no implicit just-in-time user creation is assumed (HQ-3).

The response is proposed as `{sessionId, url, bootstrapExpiresAt, sessionExpiresAt,
configRevision, capabilities}`. Bind the signed bootstrap to tenant, namespace,
subject, dashboard/version or visual scope, exact parent and embed origins,
audience, key ID, revision, nonce and expiry. A durable atomic redemption record
makes the new bootstrap single-use; concurrent replay fails. Authorize again on
redemption, renewal and every data request. Parameters are typed interaction
values, not tenant predicates, and unsupported interactions fail explicitly.

After redemption, deliver only an embed-scoped credential to the frame, held in
memory for API authorization. Remove the bootstrap URL from history and prohibit
logging its query string at every proxy hop. Keep session state/revocation in
metadata, not coordination pub/sub. This proposed bearer flow avoids requiring
third-party cookies; cookie-based alternatives and browser coverage need HQ-7's
decision. Do not transfer the frame credential to the parent through `postMessage`.
The signing and encryption keys always remain server-side.

The SDK extension adds a versioned session transport, explicit allowed embed
origins from trusted application configuration, and `sessionExpired`,
`authorizationRevoked` and structured error events. Validate both message origin
and source window and associate events with the active session/refresh generation.
Never disable origin checks to support custom domains. The renderer polls or
reauthorizes on interaction according to the approved revocation bound; a hosted
status loss makes protected content unavailable. Immediate recall of a captured
snapshot is impossible and must not be promised.

Proposed safe errors include `EMBEDDING_NOT_CONFIGURED` (existing, 503),
`EMBED_ORIGIN_DENIED` (existing, 403), `INVALID_EMBED_TOKEN` (existing, 401),
`EMBED_SESSION_EXPIRED` / `EMBED_SESSION_REVOKED` (new, 401),
`EMBED_SUBJECT_UNRESOLVED` (new, 403), and `EMBED_DOMAIN_UNVERIFIED` (new, 409).
Responses must not reveal another tenant's membership or domain owner. Unrelated
existing API error envelopes are not silently standardized by this proposal.

### Custom domains and white-label gaps

Treat product parent origins and OpenSight embed origins as distinct allowlists.
A verified customer hostname may route only to its registered tenant. Check the
trusted host mapping against authenticated tenant and token audience; never choose
tenant identity from `Host` alone. Enforce globally unique active/pending hostname
claims, HTTPS certificate lifecycle, exact parent origins, trusted proxy headers
and safe handling of unknown hosts. Domain removal/reassignment invalidates old
sessions and certificates/routing; stale DNS must not permit takeover. Ownership
verification, certificate automation, renewal failure and quotas need a reviewed
operational design before enabling domains (HQ-9).

White-label completeness also includes loading/empty/error/expiry pages,
accessibility titles, help links, favicon, emails and exports if those surfaces
are offered. Branding must not hide data freshness, permission failures or
unsupported functionality. Theme preview and screenshot tests should cover these
states. Which surfaces are in the first release is HQ-5, not inferred from the
phrase “like QuickSight.”

## 5. Scaling plan

### Triggers and placement of state

D13 is the architectural decision: content-addressed Parquet on shared object
storage, per-node local memory/loading or memory mapping, and Redis **or an
equivalent** for distributed refresh locks and invalidation pub/sub only. Do not
store columnar snapshots, sessions, authoritative manifests, metadata or durable job
queues in that coordination service. A specific Redis distribution is not selected;
the license constraint and a permissively licensed candidate are discussed in §6.

| Step | Evidence that triggers it | What changes | What stays single-node |
| --- | --- | --- | --- |
| Default self-hosted | Existing local workload fits one node | Nothing: file/ephemeral stores, host auth callback, in-process Blaze and scheduler remain supported | Everything; restart empties Blaze |
| Hosted correctness foundation | Decision to admit independent hosted tenants, already made in direction | Durable tenant metadata, verified auth, tenant-bound data paths, limits, lifecycle and embed configuration; storage migration required before real tenant admission | One API/query node, one scheduler, in-process Blaze; no coordinator or distributed artifact backend required yet |
| Serverless development deployment | D-18 selected Lambda/Aurora automatic pause, 2026-10-10 | H9/H10 durability and replica-safety prerequisites; invocation-scoped SQL connections, externally dispatched jobs and reviewed AWS packaging (SR0–SR6) | H8 stays a separate single-node reference; low Lambda concurrency does not establish single-process semantics |
| Worker separation/fairness | Load tests show refresh/query contention, event-loop stalls, inadequate cancellation or memory isolation | Bounded worker processes and tenant admission; durable jobs if workers run independently | One placement/node may still suffice; this is not distributed analytical execution |
| Shared Blaze backend and multiple instances | A second serving instance, an HA requirement, or measured concurrent load exceeds a node at approved limits | D13 artifacts, shared manifests, distributed coordination, node caches; shared identity/asset/source state must already be complete | Each individual query still executes on one worker; metadata and object services may initially have a single endpoint, which is not HA |
| Operational HA and later placement | Approved availability/recovery targets or measured single-service bottlenecks | Redundant supporting services, tested failover, optional tenant placement pools; Helm only when operators need it | No multi-region or distributed query engine is implied |

Measure query/refresh p95/p99 latency, queue delay, rejection rates, working memory,
source connection pressure, disk/cache churn and scheduler lag. Establish workload
fixtures, observation windows and targets before choosing capacity thresholds
(HQ-8/HQ-10); tenant count alone is not a useful trigger. A business HA requirement
can trigger multiple nodes before throughput does. Sticky sessions cannot satisfy
the shared-state prerequisite or replace D13.

Before a load balancer targets a second node, migrate security/folders/shares,
AI settings, prep metadata, imported definitions, sessions, source bindings and job
state from startup/file snapshots to authoritative tenant-scoped storage. Uploads
need durable tenant-owned objects and metadata, or an explicit expiration/re-upload
contract; in-process DuckDB staging cannot be reached safely from arbitrary nodes.
Do not place `AutomationStore` JSON files on a shared volume: atomic rename does
not provide cross-process serialization or coherent readers.

### Artifact identity and publication

**Current:** [blaze.ts](../packages/api/src/blaze.ts) keeps `BlazeTable` JS column
vectors in the API heap. Refresh releases old readable rows, reserves capacity,
builds a bounded table and publishes only if its generation still matches. Reads
are synchronous and return a `BlazeTable`; there is no Parquet backend or memory
mapping implementation today.

**Proposed D13 extension:** retain the semantic `refresh(key, load)` / `read(key)`
boundary but introduce an internal adapter for asynchronous artifact hydration and
a compatible table/sink interface. The current synchronous method signatures cannot
perform remote I/O unchanged. Mode/status/error/provenance behavior remains the
external contract; compiler/evaluator callers need bounded adaptation and
differential tests, not a claim that changing a storage class is sufficient.

Use a server-constructed key such as
`blaze/{tenantId}/{namespaceId}/{ownerId}/{datasetId}/{generation}/{sha256}.parquet`.
Each segment is encoded/validated from trusted metadata; no imported ID becomes
a path. `sha256` is the digest of the final immutable artifact bytes; a monotonic
generation is a concurrency/version identifier, not a content hash. Do not
deduplicate across tenants or expose digest-existence checks. This scopes D13's
illustrative `blaze/{dataset}/{generation}.parquet` to the actual owner boundary.

An authoritative manifest contains the complete key, definition/policy/source
revisions, generation, fencing token, state, digest, format/schema revision,
row count, encoded/decoded byte bounds, successful refresh time, dependency
generations/refresh times and safe failure information. Keys, artifacts and local
cache entries all carry the full tenant/namespace/owner identity. The manifest
lives in metadata; the artifact never grants authorization by possession.

Refresh protocol:

1. Admit against tenant/node limits, authorize current owner and dependency graph,
   and acquire a bounded per-dataset coordinator lease. Allocate a monotonically
   increasing fencing token and claim the manifest through a metadata transaction.
   All publication updates must match this token, revision and unexpired durable
   claim; a lease alone cannot fence a paused or partitioned worker.
2. Atomically record `running`, remove readable authority for the old snapshot and
   append an invalidation event to the metadata outbox. Readers on every node now
   receive `BLAZE_REFRESH_IN_PROGRESS`, even if they still hold old bytes. Retain
   old files only for cleanup/recovery, never as a stale serving fallback.
3. Run the complete saved output pipeline using bounded batches. Validate schema,
   scalar semantics and row/byte limits; record exact dependency versions. Stage
   the Parquet output privately and compute/verify its digest. Upload and verify
   a complete immutable object before publishing its reference; abandoned uploads
   must be reclaimable. Network timeouts cannot expose partial output.
4. In a compare-and-swap transaction, verify active tenant/owner authorization,
   definition and policy revisions, dependency validity, current lease/fence and
   unchanged generation. Only then publish `ready` and its artifact metadata, and
   append the completion event. A late worker cannot overwrite newer work.
5. On failure, publish a safe failure only if the worker still owns the claim;
   otherwise discard its staged output. A recovery process marks expired running
   claims unavailable and schedules bounded retry. Failed/cancelled refreshes
   never resurrect the old readable artifact.

A metadata transaction/outbox records mode switches, pipeline saves/deletions and
dependency invalidations as well as refresh transitions. Descendant generations
are invalidated consistently before requests can authorize their old manifests;
large graphs may be conservatively blocked while a durable invalidation walk
finishes. Preserve current explicit cached-input freshness: a valid previously
materialized dependency can be used with its recorded refresh time, but an
invalidated dependency or changed definition cannot silently satisfy a new refresh.

### Reads, invalidation and recovery

Before each read, resolve current tenant authorization and authoritative manifest
state/revisions. Pub/sub accelerates local eviction; it is never the sole proof
of freshness. An outbox dispatcher publishes invalidations after commit and can
retry. Nodes reconcile on reconnect and before serving; missed, duplicate and
out-of-order messages must be harmless. If authoritative metadata is unavailable,
protected reads fail closed even when local bytes remain.

Hydrate a ready artifact into a private local file with verified digest/schema
and bounded decoded size; atomically promote it to a cache entry. Per-node readers
reuse the immutable local artifact, loading bounded columns into memory or using
a proven file-backed/memory-mapped reader. D13's DuckDB memory-mapping suggestion
is a performance hypothesis to validate: a Parquet file is not automatically a
zero-copy substitute for JS scalar vectors. Account for decoding, SQL workspaces,
page cache, result copies and process RSS. Preserve null, numeric, string and
datetime semantics across the existing engines/evaluator.

Check current revisions again before returning asynchronous results. Process
restart can hydrate a still-ready distributed snapshot, preserving its original
refresh time; the single-node backend still starts empty. Local byte eviction
does not mean that an authoritative ready artifact was invalidated: a node may
reload that same artifact within admission limits. If it cannot obtain a valid
readable snapshot, return the existing applicable unavailable state, including
`BLAZE_NOT_READY` or `BLAZE_EVICTED`, rather than query live sources implicitly.

`BLAZE_REFRESH_FAILED`, `BLAZE_PIPELINE_INVALID`, `BLAZE_INVALIDATED`,
`BLAZE_REFRESH_IN_PROGRESS`, `BLAZE_DATASET_TOO_LARGE` and provenance retain their
meaning. Artifact corruption/storage failures surface as `BLAZE_REFRESH_FAILED`
with a safe artifact cause code; do not fall back to an older manifest. Coordinator
loss prevents new distributed refresh admission; reads may continue only with
authoritative ready metadata and verified local/artifact bytes. Metadata loss
blocks both authorization and publication. Supporting-service HA is required for
an HA claim, regardless of API replica count.

Garbage collection removes only unreferenced objects after a grace interval that
covers in-flight readers, failed uploads and restore requirements. Persist deletion
tombstones, bound artifact retention, and reconcile manifests against objects.
Backups must capture metadata and all referenced artifact versions consistently;
an older backup is not allowed to reverse a revocation or tenant deletion.

### Durable schedules and external effects

Keep the current single scheduler until worker separation or multi-instance
operation requires durable claims. Its replacement claims due occurrences in a
metadata transaction, names jobs by tenant/resource/occurrence and uses the same
lease/fencing discipline for manual and scheduled refresh. Coalesce missed
intervals, avoid catch-up storms, and preserve Blaze's completion-based next due
time after success or failure. A timer on each API replica is not coordination.

Workers retry durable jobs with bounded backoff; publication is idempotent for a
given generation. Reports/alerts need a durable delivery outbox keyed by tenant,
job and recipient, with current permission checks at render and send. Crashing
after SMTP accepts mail but before the send receipt is committed can still cause
duplicates. Promise at-least-once processing with deduplication where supported,
not exactly-once email. Delivery retry/ambiguity policy is HQ-13. Metering events
are similarly idempotent; no billing vendor is integrated.

HQ-11 confirms DuckDB as the hosted analytical executor and PostgreSQL as the
metadata plane. D-18 now selects Lambda/Aurora for the first developer/tester
deployment, without changing the artifact and authorization contract above.
Measure cold starts, artifact hydration and memory before setting deployment
limits. The H8 lifetime-lock launcher remains a separate reference; the proposed
SR0–SR6 work must replace its guarantees before ephemeral execution is safe.

## 6. Operational concerns

### Configuration and secrets

Follow [aiFromEnvironment](../packages/api/src/ai-settings.ts): translate deployment
environment into typed options at the composition boundary, validate once, and
inject options into services. Configuration that enables hosted mode must fail
startup on missing required authentication, storage, encryption or origin settings.
Optional capabilities report named “not configured” states. Do not let an absent
setting silently select the unauthenticated fixture configuration.

**Current:** `aiFromEnvironment` reads `OPENSIGHT_AI_STORE`,
`OPENSIGHT_AI_ENCRYPTION_KEY`, provider/model/API-key settings and the compatible
endpoint allowlist. Saved keys use AES-256-GCM with namespace/provider/endpoint
as authenticated context; the bootstrap environment key is default-namespace-only
and is not serialized. The encryption key is separate from ciphertext. Embedding
reads its signing key from `OPENSIGHT_EMBED_SECRET`. Blaze limits are also
environment-derived. Security and embedding origins are currently library options,
not a complete environment-driven hosted CLI.

| Proposed deployment setting | Purpose |
| --- | --- |
| `OPENSIGHT_HOSTING_MODE` | Explicit `self-hosted` or `hosted`; no inferred production mode |
| `OPENSIGHT_METADATA_URL` | Authoritative metadata connection, supplied through the secret channel |
| `OPENSIGHT_AUTH_CONFIG_REF` | Trusted verifier/issuer configuration reference; selected adapter still HQ-3 |
| `OPENSIGHT_PUBLIC_ORIGIN` | Canonical public HTTPS origin; verified custom origins live in metadata |
| `OPENSIGHT_SECRET_PROVIDER`, `OPENSIGHT_SECRET_CONFIG_REF` | Deployment-selected secret resolver and bootstrap reference |
| `OPENSIGHT_EMBED_KEYSET_REF` | Versioned signing key set with active key ID and rotation metadata |
| `OPENSIGHT_BLAZE_BACKEND` | Explicit local or shared-artifact backend, gated by implemented capabilities |
| `OPENSIGHT_BLAZE_OBJECT_ENDPOINT`, `OPENSIGHT_BLAZE_OBJECT_BUCKET`, `OPENSIGHT_BLAZE_OBJECT_CREDENTIAL_REF` | Trusted object-store location and secret/workload-identity reference, never a request-selected URL |
| `OPENSIGHT_COORDINATION_URL` | Coordination-only endpoint required by the distributed backend |
| `OPENSIGHT_NODE_LIMITS`, `OPENSIGHT_TENANT_LIMIT_DEFAULTS` | Validated budgets; metadata overrides cannot exceed deployment ceilings |
| `OPENSIGHT_WORKER_ROLE` | Explicit API, query or scheduler role; avoids accidental per-replica timers |

These names are proposed, not a working configuration recipe. Existing environment
variables retain their meaning during migration. Runtime resolution may use a
secret manager or deployment-injected environment; select no vendor here. Secret
references are server-owned and resolved only after tenant authorization. Tenant
administrators may manage allowed tenant credentials through protected APIs, but
never deployment master keys, another tenant's references or arbitrary endpoints.

Generalize the AI pattern to authenticated encryption context including tenant,
namespace, secret purpose and key version. Persist ciphertext/references only,
use separate encryption and signing keys, and audit access/rotation without values.
Plan re-encryption, overlapping verification keys, emergency revocation and recovery
before enabling multi-node secrets. No default-namespace fallback or shared source
credential is implied. Tenant-specific versus shared versioned signing key sets
is HQ-7. Redact authorization headers, bootstrap URLs, connection strings, SQL
values, row contents and provider prompts from logs/errors/traces. Public examples
contain environment-variable names and synthetic identifiers only.

Tenant connector/AI endpoints also need server-controlled egress authorization,
DNS/address validation and redirect restrictions. Imported URLs or connection
strings cannot confer network access to another tenant or internal host services.
Continue the existing trusted source-binding and endpoint-allowlist approach.

### Observability, recovery and usage hooks

Emit structured events with request/job IDs, opaque tenant/namespace IDs, operation,
resource revision, outcome/error code, latency and accounted usage. Scope audit
read access per tenant; operator cross-tenant access is separately authorized.
Measure queue wait, admission rejection, query/source duration, cancellations,
refresh success/failure/age, cache hit/hydration, node RSS/disk, lock lease loss,
manifest revision lag, scheduler delay and embed issue/redeem/revoke failures.
Avoid unbounded tenant-ID metric labels; use controlled per-tenant views from
metering/audit records and aggregate service metrics. Never include row values.

Proposed internal `usage.recorded` and `entitlement.changed` hooks contain an
idempotent event ID, tenant, interval/resource, units and schema revision. Usage
units might include query time, refresh bytes, storage byte-hours and session
creation; choose billable meaning later (HQ-14). Durable outbox delivery permits
replay and reconciliation. These hooks do not choose prices, a payment vendor or
automatic billing-driven suspension.

Separate liveness from readiness. Readiness requires authoritative auth/metadata
access and the capabilities of the node's role; shared-refresh workers also need
coordination and artifact writes. Drain admission before shutdown, bound in-flight
work, and expire/fence abandoned claims. Back up metadata, tenant secrets and
referenced artifacts with recoverable key versions. Exercise tenant-specific
restore, tenant deletion tombstones, total loss and interrupted migrations before
promising recovery targets (HQ-10). A restored tenant must retain newer revocations
or remain suspended until reconciled. Use versioned schemas and staged migrations;
do not roll old writers onto incompatible new metadata. Retain an offline backup
of legacy stores until migration is validated, without running dual writers.

### Reference deployment shape and dependency gate

**Proposed first reference:** Docker Compose on one host with an HTTPS ingress,
static web assets, one authenticated API/query process, one active scheduler role,
and durable metadata plus secret injection. The scheduler may initially share the
API process. Keep tenant data and database ports private; publish only ingress.
Persist metadata and keys independently of replaceable containers. In-process
Blaze is initially ephemeral and retains its restart behavior. Separate bounded
workers when the selected execution model requires them.

The later shared-artifact profile adds private object storage, a coordination
service, local per-node artifact directories and multiple API/worker processes:

```mermaid
flowchart LR
  Parent[Product with embedded frame] --> Edge[HTTPS ingress and verified domains]
  Web[OpenSight web] --> Edge
  Edge --> API[Authenticated API replicas]
  API --> Meta[Authoritative tenant metadata and sessions]
  API --> Workers[Query and refresh workers with local artifact cache]
  Scheduler[Scheduler with durable claims] --> Meta
  Scheduler --> Workers
  Workers --> Meta
  Workers --> Objects[Private immutable Parquet objects]
  Workers --> Coord[Refresh leases and invalidation pub/sub only]
  Workers --> Sources[Authorized tenant source bindings]
```

This is a dependency diagram, not a deployed topology or a claim of HA. Single-host
Compose has a host failure domain even with several containers. A later Helm chart
should package the already-tested health checks, secrets, migrations, resource
budgets and worker roles after an operator requirement, not introduce a new
application architecture. AWS-compatible object storage can be an implementation
option; this draft provisions nothing, makes no AWS calls and assumes no free-tier
pricing or cloud budget.

No new dependency is approved or installed by this draft. New libraries/services
must have MIT or Apache-2.0 license evidence for the exact selected release and its
distribution dependencies before a build. Relevant upstream license sources:

| Component | Evidence and disposition |
| --- | --- |
| DuckDB, already used locally | [MIT](https://raw.githubusercontent.com/duckdb/duckdb/main/LICENSE); production artifact-reader suitability remains HQ-11 |
| Docker Compose reference tooling | [Apache-2.0](https://raw.githubusercontent.com/docker/compose/main/LICENSE); selecting Compose does not require a commercial desktop product |
| Helm, later packaging only | [Apache-2.0](https://raw.githubusercontent.com/helm/helm/main/LICENSE) |
| Garnet, possible coordination equivalent | [MIT](https://raw.githubusercontent.com/microsoft/garnet/main/LICENSE); candidate only, lease/atomic-operation/pub-sub/failover behavior and packaged dependencies still require validation |

These upstream links establish license candidates, not pinned release approval.
Object-store, auth, ingress and secret-manager implementations remain unselected;
an S3-compatible protocol or Redis-compatible protocol is not a license. D13's
word “Redis” does not override the MIT/Apache-2.0 requirement or approve a commercial
distribution.

**Resolved design conflict, HQ-15 (decided 2026-09-30):** D3/D12 mandate Postgres,
whose server uses the
[PostgreSQL License](https://www.postgresql.org/about/licence/), not MIT/Apache-2.0.
The policy scope is clarified rather than the database decision revised:
MIT/Apache-2.0 governs bundled code; operator-installed server infrastructure
must be open-source and freely available, which the PostgreSQL License
(permissive, OSI-approved) satisfies. What OpenSight ships is the MIT-licensed
`pg` client. PG-wire-compatible databases remain usable for the SQL surface;
Postgres is the tested reference. No D3/D12 change, and no implied exception
for bundled commercial licenses.

## 7. Open questions

Hosted app session decision:

| ID | Contract | Status / gate |
| --- | --- | --- |
| [D-99](idd/D-99-session-restore.md) | Hosted session restore (#282) | ✅ Silent HttpOnly refresh-cookie exchange before access gates; wake first when needed; supersedes HQ-7's no-cookie posture for hosted app sign-in only, embeds unchanged |
| [D-114](idd/D-114-deployment-person-identity.md) | One person across tenants (#514) | ✅ Decided 2026-12-29. One credential per person and isolated tenant memberships. Slice 1 adds verified email addresses for invitations and sign-in. |

Renderer decision:

| ID | Contract | Status / gate |
| --- | --- | --- |
| [D-104](idd/D-104-byo-renderer.md) | Bring-your-own renderer (#412–#414) | ✅ Pluggable renderer seam with Highcharts as first target, self-hosted only in v1, customer-supplied library loaded only from deployment files or the pinned integrity-verified vendor CDN (never bundled), core kinds with per-visual ECharts fallback, one tenant-level admin setting with license attestation + OEM notice, exports stay ECharts in v1, option-shape conformance tests; Q1–Q8 ruled 2026-12-03 |

Headless API decision register (issue #95):

| ID | Contract | Status / gate |
| --- | --- | --- |
| [D-70](itd/D-70-mcp-runtime-boundaries.md) | MCP runtime boundaries | ✅ Explicit operator OAuth exchange configuration; MIT-only bundled stdio SDK runtime |
| [D-95](idd/D-95-connectable-mcp.md) | Connectable MCP (#332) | ✅ Hosted Streamable HTTP, in-app public-client OAuth/PKCE, member authority, consent and self-serve revoke; supersedes D-70 transport/exchange exclusion |
| [D-97](idd/D-97-quicksight-migration.md) | QuickSight migration (#334) | ✅ Customer-run extractor, shared versioned reports, two v1/MCP import operations, and propose-and-confirm Ask O guidance; Q1–Q7 ruled 2026-11-25 |
| [D-71](itd/D-71-pilot-migration-release.md) | Pilot additive migration release | ✅ Bounded operator bridge, registered backup, real promotion before the new compatibility baseline |
| [D-37](idd/D-37-headless-first-api.md) | Headless-first API foundation | ✅ REST/OpenAPI, no raw SQL, tenant-scoped user credentials and rate limiting |
| [D-38](idd/D-38-dashboard-publish-semantics.md) | Dashboard publish semantics | ✅ Immutable versioned definition, live data; publish authorization remains with the dashboards slice |
| [D-39](idd/D-39-headless-analysis-authoring.md) | Analysis authoring verbs and behavior | 🚧 Analyses implementation waits for the [slice proposal](headless-v1-analyses.md#product-questions-requiring-answers): granularity/names, access, concurrency, dataset binding and incomplete drafts |
| [D-90](idd/D-90-shared-metric-digests.md) | Shared metric digest destinations | ✅ Explicit active members, strictest-recipient intersection, one shared message and whole-list unsubscribe (#162) |
| [D-91](itd/D-91-notebook-sql-boundary.md) | Local notebook SQL boundary | ✅ DuckDB AST validation, caller-governed materialization and isolated read-only execution (#164) |

SR0 implementation decision register (issue #81; proposals, no AWS authorization):

| ID | Contract | Status / gate |
| --- | --- | --- |
| [D-19](itd/D-19-serverless-egress.md) | Egress and real mail | 🚧 IPv6-first validation selected; resource/cost approval and transport proof pending; confirm source scope before pilot |
| [D-20](itd/D-20-serverless-ingress.md) | Trusted routing and peer | 🚧 Origin trust, prefix and embed contract review |
| [D-21](itd/D-21-aurora-readiness.md) | Wake and idle behavior | ✅ Approved as drafted by the product owner on 2026-12-08 (recorded on #444); D-26 confirms idle embed UX; preserve HQ-7; WAF ACL creation remains the owner's AWS operator step |
| [D-22](itd/D-22-serverless-object-transfers.md) | Upload and result transfers | 🚧 Detailed transfer implementation contract; D-28 confirms control ceiling/async UX |
| [D-23](itd/D-23-serverless-state-and-fencing.md) | SQL/admission/claims/artifacts | 🚧 SR2a coordination contract frozen; artifact/integration checkpoints remain |
| [D-24](itd/D-24-serverless-job-dispatch.md) | Event work and delivery | ✅ SR3 envelope, prearmed recovery, bounded execution and SMTP contract frozen; cloud evidence remains separate |
| [D-25](itd/D-25-serverless-release-artifacts.md) | Terraform/artifacts and private releases | 🚧 Tom: tooling/licenses, OIDC protections, secret-state custody and retention/cost; migration/rollback review |
| [D-26](idd/D-26-idle-embed-reconnect.md) | Initial test deployment's idle embed experience | ✅ Hide after maximum 45s authority display lease; explicit Connect and successful authorization before redisplay |
| [D-27](itd/D-27-serverless-build-tooling.md) | SR4a tooling and dependency pins | ✅ OpenTofu/AWS provider operator tools, ARM64 Node 24 image, standard AWS SDK and explicit tslib 2.8.1 exception |
| [D-28](idd/D-28-serverless-upload-experience.md) | Initial serverless upload experience | ✅ Preserve 8 MiB files through direct transfer, asynchronous status, 1 MiB control JSON ceiling |
| [D-29](itd/D-29-manifest-dependency-validation.md) | Manifest invalidation | ✅ Validate complete dependency certificates at read/publication time; no idle descendant walker |
| [D-30](itd/D-30-patched-spreadsheet-parser.md) | Patched spreadsheet parser | ✅ Pin the Apache-2.0 maintainer distribution with verified archive and lockfile integrity |
| [D-31](itd/D-31-on-demand-clients.md) | On-demand client lifecycle | ✅ Explicit finite startup, idle display expiry and connection-required SDK event for the serverless test deployment |
| [D-32](itd/D-32-initial-public-ingress.md) | Initial public ingress | ✅ Free CloudFront profile, edge-derived viewer IP and private origin configuration; cutover follows application acceptance |
| [D-33](itd/D-33-initial-pilot-activation.md) | Initial pilot activation | ✅ Retain validated resources, IAM-only initial tester bootstrap, one-time admission and real application acceptance before DNS |
| [D-34](itd/D-34-compatible-release-automation.md) | Compatible releases and revocable CI access | ✅ Public isolated CI, private immutable promotion, dedicated OIDC roles and independent emergency shutoff; general migrations remain separate |
| [D-77](itd/D-77-marketing-cutover.md) | Marketing cutover | ✅ Shared private edge, attested site/demo and operator-owned hostname transition |
| [D-78](itd/D-78-release-requests.md) | Release requests and status | ✅ Public exact-artifact requests, independent approval and sanitized AWS observations |
| [D-79](itd/D-79-cloud-delivery-acceptance.md) | Cloud delivery acceptance | ✅ Dedicated replay boundary and bounded isolated delivery/failure checks |
| [D-80](itd/D-80-maintenance-execution.md) | Maintenance execution | ✅ Exact saved plans, transactional migration and isolated held restore |
| [D-81](itd/D-81-startup-readiness.md) | Deployment startup readiness | ✅ Bounded explicit wake retries for exact generic gateway cold-start failures |
| [D-84](idd/D-84-tenant-erasure-audit-retention.md) | Tenant erasure audit history | ✅ Retain audit entries, including deletion completion, under normal retention |
| [D-86](itd/D-86-serverless-authoring.md) | Serverless hosted authoring | ✅ Atomic SQL retry receipts, shared rate windows and literal invitation/authoring/dashboard ingress |
| [D-87](itd/D-87-preserved-cleanup-maintenance.md) | Governed constraint maintenance | ✅ Preserve epoch and scheduled cleanup through a fenced additive constraint upgrade |
| [D-89](itd/D-89-access-request-maintenance.md) | Access-request maintenance | ✅ Preserve scheduled cleanup through the exact registered access-request table transition |
| [D-92](itd/D-92-ideas-analytics-maintenance.md) | Ideas and analytics maintenance | ✅ Bind the exact additive ideas table and analytics delivery-marker upgrade while preserving cleanup |
| [D-94](itd/D-94-egress-receipt-maintenance.md) | Egress and AI receipt maintenance | ✅ Bind three private tables and the delivery dead-letter constraint while preserving retained rows, epochs and scheduled cleanup |

Related confirmed deployment decision: [ITD D-18 — serverless development
deployment](itd/D-18-serverless-development-deployment.md) (2026-10-10). Lambda
and Aurora zero-ACU auto-pause are selected; detailed SR0–SR6 contracts remain
proposed in [the phase specification](aws-serverless-plan.md). This supersedes
D12's RDS-first assumption and activates H9/H10 correctness prerequisites without
claiming production HA or authorizing infrastructure creation.

Related confirmed client decision: [ITD D-35 — operation-status poll retry on
stale reads](itd/D-35-operation-status-poll-retry.md) (issue #92, 2026-10-12);
the upload UI re-reads status on 403 `METADATA_REVISED` at most twice, never
retries mutations or other denials, and preserves the fail-closed contract.

Related confirmed editor decision: [IDD D-15 — field assignment creates a
visual](idd/D-15-field-assignment-creates-visual.md) (issue #43, 2026-10-06).

Related confirmed persistence decision: [ITD D-17 — local draft auto-save](itd/D-17-local-draft-autosave.md)
(issue #54, 2026-10-08); browser storage only, with no hosted persistence change.
It applies to the shared Author UI, including hosted authoring, and creates
no additional hosting requirement.

The hosted/white-label direction and D13 are accepted inputs. Everything in this
register is unresolved **except HQ-1, HQ-2, HQ-3, HQ-4, HQ-12, HQ-15 and HQ-16, decided 2026-09-30, and HQ-5, HQ-6, HQ-7 and HQ-13, decided 2026-10-02**; recommendations above do not imply product approval. The
product owner decides product scope and operating commitments. Engineering supplies
measurements and proposes contracts before the corresponding build slice starts.

| ID | Decision needed | Recommendation or evidence still needed | Blocks |
| --- | --- | --- | --- |
| HQ-1 | Is a customer exactly one namespace, or an organization with several namespaces? Can one person belong to several customers? | **Decision (product owner, 2026-09-30): one namespace per tenant.** Each tenant gets exactly one member namespace initially; the separate `tenantId` lifecycle record is preserved so a future one-to-many relationship needs no schema rework. One external identity may hold memberships in several tenants, but each session selects and verifies exactly one. An organization/hierarchy concept needs its own spec if ever wanted. | Tenant schema and onboarding |
| HQ-2 | Who may provision, suspend, resume and delete tenants? Is signup operator-managed, self-service or delegated through a product backend? | **Decision (product owner, 2026-09-30): operator/administrator provisions tenants.** The operator plane (`POST /api/host/tenants` and the lifecycle transitions) is separate from the tenant plane — the direct analogue of AWS, where the account administrator subscribes and configures QuickSight and end users never self-provision. Self-service signup, if ever wanted, is a product layer whose backend calls the operator API, not a tenant capability. Define support access without an implicit data-access superuser. | Provisioning and support APIs |
| HQ-3 | Which authentication model, external identity provider/protocols, service credentials and subject-mapping rules ship first? Are users preprovisioned or created on verified first login? | **Decision (product owner, 2026-09-30): built-in email + password with TOTP MFA ships first.** OpenSight owns the user store for the pilot; external OIDC is the designed follow-on verifier behind the existing verifier seam (`/api/session` reporting, `SecurityOptions.authenticate`). Users are preprovisioned by the operator (invitation → membership record before first login); no implicit just-in-time creation. Credential storage must meet modern standards: memory-hard password hashing (Argon2id preferred), unique per-user salts, TOTP secrets encrypted at rest, constant-time comparison, and rate-limited authentication attempts. | Hosted login and delegated embed issuance |
| HQ-4 | Can prepared datasets be shared/published, and which protected pipelines may be embedded? | **Decision (product owner, 2026-09-30): owner-only for the pilot.** Prepared datasets stay private to the user who built them; sharing a prepared dataset and embedding protected pipelines are refused. Widening requires an explicit engineering proof of tenant and reader security through joins/aggregation. The natural second step is share-the-recipe (each recipient executes against sources they are authorized for); full sharing with security-partitioned artifacts stays a later slice with its own proof requirement. [IDD D-113](idd/D-113-prepared-dashboard-delivery.md) extends recipe sharing to registered fixed embeds and scheduled rendering for proved cases (#468). | General dataset access and embedded prepared data |
| HQ-5 | What is white-labelable: iframe chrome, full authoring app, errors, help links, emails, exports? Is branding removal universal or entitlement-controlled? | **Decision (product owner, 2026-10-02): A — narrow white-labeling for now.** Appearance/chrome white-labeling (logo, colors, domain) ships first; full rebranding (removing OpenSight identity everywhere, e.g. errors, help links, emails, exports) is out of scope initially and needs its own decision later. Required legal notices are not a UI theme switch. | Appearance schema and UI acceptance |
| HQ-6 | Are anonymous/registered-user embeds, authoring, interactions, export/download and persistent reader state required in the first release? | **Decision (product owner, 2026-10-02): B — full scope.** Both anonymous embeds and embedded authoring enter scope for H6 (not just registered dashboard/visual consumption). This also resolves the HQ-12 sub-question: anonymous embedding enters scope, so the `GenerateEmbedUrlForAnonymousUser` shape (5-min URL, 10-h session, session tags for RLS, virtual namespace) is a required contract alongside the registered-user shape. Unsupported features beyond these remain rejected until their own decision. | Session capabilities and SDK/UI scope |
| HQ-7 | What session/bootstrap lifetime, renewal policy and revocation bound are acceptable? Per-tenant signing keys or a shared versioned key set? Which browser storage/cookie model? | **Decision (product owner, 2026-10-02): A — QuickSight-compatible model.** Embed sessions live 15–600 minutes; bootstrap tokens are single-use; revocation takes effect within 60 seconds; signing uses shared versioned keys (not per-tenant); credentials stay in memory, not cookies. The v1 60–900 second TTL is unchanged. Test replay, tenant switch, key rotation, blocked third-party cookies and suspended/expired frames. | Embed sessions and key management |
| HQ-8 | What workload, tenant limits, admission shares and isolation class must hosting support? When are dedicated workers/placements necessary? | Benchmark latency, cancellation, event-loop stalls, RSS and source pressure with competing tenants. Define ceilings and triggers before choosing sizes/weights. No tier sizes are invented. | Safe tenant admission and scale-out thresholds |
| HQ-9 | Are custom embed domains required at launch? Who owns verification, certificates, renewal and DNS support? | **Decision (product owner, 2026-10-05): Option 1 — canonical origin only.** No customer hostnames at launch; embeds run on the OpenSight canonical origin under the existing `AllowedDomains` origin policy. Custom domains explicitly unscheduled; H11 stays unscheduled. Revisit trigger: a customer requires a custom hostname. Recorded as IDD `docs/idd/HQ-9-custom-embed-domains.md`. | Custom-domain slice |
| HQ-10 | What availability, recovery, retention/deletion and data-location commitments apply? | **Decision (product owner, 2026-10-03): B — best-effort reference only.** Backups exist, but no SLA, RPO or RTO promises are made; the pilot is clearly disclosed as "pilot, single-node, no HA claims." Backup/restore is still exercised in the H8 reference drills, but with no promised recovery targets. Specify audit/artifact retention and deletion completion (including backups) and permitted single-region locations as documented behavior, not committed targets. No multi-region or compliance certification promised. | Production pilot and HA claims |
| HQ-11 | How should D11 serverless hosting, D12 production Postgres/local-only DuckDB and D13 local Parquet readers be reconciled? | **Decision (product owner, 2026-10-05): Option 1 — serverless-first stands.** DuckDB in-process is the hosted analytical executor, reading shared Parquet artifacts on cache miss (D13); Postgres remains the metadata plane (D12); "local-only" in D12 means DuckDB is not the production metadata store. Short-lived containers stay the target; deployment lifetimes remain provisional until cold-start and artifact-loading measurements (§5) are taken. Recorded as ITD `docs/itd/HQ-11-hosted-analytical-executor.md`. | Hosted analytical executor and distributed artifacts |
| HQ-12 | Which QuickSight embedding/API behavior must be compatible, beyond current asset/security semantics? §2 prior-art survey resolved the reference shapes: `GenerateEmbedUrlForRegisteredUser` (15–600 min sessions; dashboard/visual/Q/console; authors only for authoring), `GenerateEmbedUrlForAnonymousUser` (5-min URL, 10-h session; session tags for RLS; virtual namespace), static + runtime `AllowedDomains` (≤3 per call), namespace semantics (users/groups only, 100/account default, assets account-scoped). **Decision (product owner, 2026-09-30): compatibility matching** — the project is an open-source QuickSight clone (AGENTS.md §2.1), so hosted tenancy, identity and embedding APIs match QuickSight's shapes and semantics by default. Explicit carve-outs that compatibility does not override: OpenSight namespaces keep scoping assets and metadata (QuickSight's account-scoped assets are weaker isolation — do not adopt), the `tenantId` lifecycle record stays, and refresh stays fail-closed (`BLAZE_REFRESH_IN_PROGRESS`, never serve known-invalidating data as current). | Remaining: action-name and parameter naming/versioning policy (adopt AWS names verbatim vs OpenSight-local names with AWS-shaped adapters); adapter scope — which actions, which parameters, alias/version selection; what evidence counts as compatibility proof. **Decision (product owner, 2026-10-02): A — clone the compatible shapes now for H6.** The required H6 contracts are `GenerateEmbedUrlForRegisteredUser` (15–600 min sessions; dashboard/visual/Q/console embedding) and, per the HQ-6 decision, `GenerateEmbedUrlForAnonymousUser` (5-min URL, 10-h session, session tags for RLS, virtual namespace), plus static + runtime `AllowedDomains` (≤3 per call). No AWS-shaped adapter is built or promised by this decision. | Compatibility promises and optional AWS-shaped adapters |
| HQ-13 | Who owns recurring jobs after user removal? What recipient authorization and delivery retry/duplicate policy is acceptable? | **Decision (product owner, 2026-10-02): A — jobs stop, with a transfer-or-delete choice at user-deletion time (QuickSight's model).** Deleting a user prompts the operator: transfer their refresh/report/alert schedules to another user, or stop them. No service-principal continuation; no orphaned job keeps running silently. Delivery is at-least-once with dedupe keys; recipient authorization is re-checked at each delivery. | Tenant reports/alerts and scheduler migration |
| HQ-14 | What usage/entitlement events are needed, and does entitlement affect features or just limits? | **Decision (product owner, 2026-10-03): B — usage actively gates features or limits.** Emit usage events/hooks for API calls, storage and compute with defined units, accuracy and retention, and enforce entitlements against them: usage actively gates features or limits (not advisory-only metering). Pricing, payment providers and billing-driven suspension remain outside scope. | Metering integration, not core tenant isolation |
| HQ-15 | Does the strict MIT/Apache-2.0 rule permit the already-decided Postgres server license, or must D3/D12 change? Which compliant coordination/object-store/auth packages and releases pass review? | **Decision (product owner, 2026-09-30): no D3/D12 change.** The MIT/Apache-2.0 rule governs bundled code (libraries, embedded binaries). Server infrastructure the operator installs and configures is not bundled: it must be open-source and freely available, and the PostgreSQL License (permissive, OSI-approved) qualifies. What OpenSight ships is the MIT-licensed `pg` client. Excluded server terms: SSPL, RSAL, BSL and other source-available-but-not-open licenses. PG-wire-compatible databases remain usable for the SQL surface; Postgres is the tested reference. Remaining: verify exact release/distribution/transitive licenses for any newly bundled coordination/object-store/auth package. D13's coordination role does not select a Redis package. | Any hosted dependency selection affected by that conflict |
| HQ-16 | Which production source/upload lifecycle ships first, and who supplies tenant source/AI credentials? | **Decision (product owner, 2026-09-30): tenant-supplied credentials as encrypted secret references, scoped catalog.** Tenants register their own source credentials, stored encrypted at rest as secret references (the H2 TOTP-secret pattern); sources reference the secret, never the value. First connectors: file uploads plus PostgreSQL (the tested reference); the catalog widens later. Uploads carry explicit expiry rather than indefinite retention. Egress endpoints stay operator-authorized. | Durable data bindings and meaningful multi-node restart behavior |
| HQ-17 | Should newly created assets inherit current namespace visibility or start private? Are tenant templates or cross-tenant collaboration wanted? | Preserve existing Phase 3c semantics until changed by an explicit product decision. If templates are offered, copy definitions into the destination and rebind dependencies; no live cross-tenant grants. | Onboarding templates or changes to default sharing |

The inherited design's older hosted non-goal, deployment decisions and dependency
policy must be reconciled through an approved update to SOLUTION_DESIGN before any
dependent build. That update is outside this branch. Experimental results may
resolve engineering choices; they cannot silently decide branding, entitlements,
identity onboarding or customer service commitments.

## 8. Phased rollout

**Sequencing update, 2026-10-10:** D-18 activates H9/H10 as prerequisites for the
serverless deployment, including all artifact/security/failure gates below.
SR0–SR6 in [the AWS phase specification](aws-serverless-plan.md#8-sequenced-work-and-acceptance-gates)
sequence this work with runtime adaptation, background dispatch and CI/CD. Their
contracts need approval before builds. H11/H12 are not activated by this choice.

These are proposed slice names for later planning, not scheduled work or GitHub
issues. Each needs an approved contract in SOLUTION_DESIGN before its build branch.
Dependency order is explicit; optional slices do not become launch requirements
unless the product decisions select them. Resolve the listed questions before the
dependent slice, rather than inventing answers during implementation.

| Slice | Depends on / decision gate | Buildable outcome | Acceptance gate |
| --- | --- | --- | --- |
| H0 — Accept hosted boundaries and reconcile design | Review this draft; HQ-1, HQ-2, HQ-11, HQ-15 | Record approved tenant, deployment/executor and dependency decisions in a separate design change; choose pilot feature scope | Approved contract clearly separates launch scope from triggered scale-out; no infrastructure implied |
| H1 — Tenant metadata and migration | H0 | Tenant/namespace mapping, scoped repositories/constraints, revisions, operator lifecycle records and durable outbox; migrate security/organization/prep/AI records and imported definitions | Concurrent write/rollback tests; identical IDs in two tenants; foreign-key and missing-context bypass tests; restart and interrupted migration recovery |
| H2 — Verified tenant sessions and provisioning | H1; HQ-3 | Hosted composition/config validation, selected verifier, tenant-scoped sessions/revocation, provisioning operations and suspend/resume/delete admission gates | Forged headers/body/host/subject rejection; operator versus tenant-admin separation; idempotent onboarding and tenant switch/logout; no unauthenticated fallback |
| H3 — Durable sources and complete data authorization | H1–H2; HQ-4 and HQ-16 | Tenant-owned source/upload lifecycle and secret references; explicit policy binding beyond sales; common authorization gates for discovery/query/preview/output/AI; retain protected-prep refusal where unsupported | Cross-tenant source/dependency/import attempts fail before I/O; owner isolation survives restart; RLS/CLS tests across SQL and server cached paths; graph/output-path conformance |
| H4 — Tenant budgets and worker containment | H2–H3; HQ-8 | Tenant/node admission, bounded queues and resource accounting; worker/process cancellation as required by the chosen executor | Adversarial load from one tenant cannot bypass another's limits or authorization; measured bounded memory, time, queue and source usage; rejection/cancellation without partial results |
| H5 — Embed configuration and appearance | H2–H4; HQ-5, HQ-6 | Tenant config API, revision checks, exact origin policy, safe appearance schema and selected renderer states; v1 compatibility retained | Wrong-origin/config-revision tests; no executable theme inputs; screenshots for loading/error/expiry/empty states and permitted branding changes |
| H6 — Registered embed sessions and SDK evolution | H5; HQ-7 and required HQ-12 contracts | Scoped bootstrap redemption, revocation/renewal, verified backend subject mapping if selected, versioned SDK events/transport | Replay/race/key-rotation/suspension tests; viewer RLS/CLS; forged postMessage tests; browser checks with third-party cookies blocked; credentials never escape to parent or logs |
| H7 — Tenant automation and durable job ownership | H2–H4; HQ-13 | Migrate legacy refresh/report/alert resources and rendering identities; durable occurrence records and delivery outbox; retain single scheduler initially | Fake-timer coalescing, permission changes while queued/running, tenant-scoped histories/recipients, orphaned jobs, interrupted delivery and stub-mail duplicate policy |
| H8 — Single-node hosted reference and pilot gate | H1–H7 for selected features; HQ-10; HQ-14 only for selected usage hooks | Compose reference, environment/secret injection, health/drain, audit/metrics, backup/restore and operator runbook; unsupported optional surfaces disabled | Fresh install/migration/restart/restore and tenant deletion drills; full isolation/load suite; documented measured limits. Single node and ephemeral Blaze are disclosed; actual deployment requires separate authorization |
| H9 — Shared Parquet artifact adapter | H8; D-18 serverless trigger in §5, HQ-11/HQ-15 | Bounded artifact writer/reader, digest/schema manifests, async hydration adapter, local cache/GC and backup linkage behind D13 seam; test with one serving node first | Differential output versus in-process Blaze; oversize/corrupt/partial artifact handling; no stale fallback; restart hydration and bounded memory measurements |
| H10 — Distributed refresh and replica safety | H9 and H7; D-18 ephemeral/overlapping invocation requirement | Verified coordination adapter, leases/fencing, manifest CAS, outbox invalidation/reconciliation, durable scheduler claims; remove every remaining startup/file-only serving dependency | Two nodes with identical tenant IDs/resource IDs, dropped pub/sub where used, partitioned/paused workers, lease expiry, crashes at each publication step, concurrent delete/save/refresh, manual-versus-scheduled contention and authoritative-store outage; no obsolete publication or cross-tenant read |
| H11 — Verified customer embed domains (optional) | H6 and H8; HQ-9 | Domain registry, proof of control, certificate/routing lifecycle and explicit SDK trusted-origin support | Unknown-host and tenant mismatch denial, DNS reassignment/takeover attempts, revoked-domain sessions, certificate failure/renewal and browser origin tests |
| H12 — Supporting-service HA and later packaging | H10; approved HQ-10 targets and measured demand | Redundant supporting state/services, tested failover and recovery, optional placement pools; Helm reference only if needed | Dependency-failure and rolling-upgrade drills against stated targets; no HA claim with a single metadata/object/coordination failure point |

H7 may be omitted from the first pilot only by explicitly disabling tenant reports
and alerts in the approved scope; its legacy default-only handlers must remain
inaccessible to other tenants. H3 must not broaden protected prepared execution
until its security proof exists. H9–H10 are a paired multi-node release gate:
artifact storage alone does not make independently scheduled replicas safe.
H11 is independent of scale-out once its listed prerequisites pass. Hierarchical
organizations, anonymous embeds and dedicated tenant deployments require new
approved slices if selected; they are not hidden work inside these rows.

### Migration and release discipline

Use an explicit maintenance/frozen-write migration from legacy stores. Inventory
namespace roots, owners, grants, policies, invitations, prepared definitions,
source bindings and encrypted AI configuration; map `default` to an explicit
self-hosted/hosted tenant only through operator configuration. Do not sweep fixtures
into a customer. Validate referential integrity and duplicate IDs before commit,
preserve portable definitions, and record counts/checksums without data contents.
Reject unresolved rows for repair rather than silently dropping them. Legacy
automation belongs to default until H7 assigns and validates an execution owner.
Keep a versioned backup and an explicit rollback boundary; do not dual-write the
old JSON files and new metadata indefinitely. In-process Blaze rows never become
ready simply because metadata migrated.

Every future build slice runs root `npm test` and reports passed/failed/skipped
counts; only live-Postgres tests may skip when no server is available. Add meaningful
tests beside the changed component: identical users/groups/assets/dataset IDs in
different tenants; authorization/policy changes during async work; every preview,
query, report, export, cache and SDK bypass path; pooled-context reset; missed
invalidation and lease loss. Fault injection must prove each distributed guarantee,
including delivery ambiguity. Source-conformance and real-browser/load evidence
are separate from unit-test success. UI slices rebuild the static demo, compare
available reference screenshots, record limitations, and refresh affected README
images/GIF under AGENTS.md; the demo is never described as a deployed server.

### Verification of this draft

The code survey above used baseline `10fea78f`; the only tracked change in this
draft is this document. No implementation, dependency or SOLUTION_DESIGN change
is included. The full root suite was run with `TZ=UTC` and `DATABASE_URL` unset:

| Suite | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| API | 144 | 0 | 0 |
| Bundle parser | 197 | 0 | 0 |
| Embedding SDK | 4 | 0 | 0 |
| O interpreter | 32 | 0 | 0 |
| Query engine | 496 | 0 | 2 |
| Web | 477 | 0 | 0 |
| Conformance | 3 | 0 | 0 |
| **Total** | **1,353** | **0** | **2** |

There were 1,355 tests, zero cancelled and zero todo. The two skips are the live
Postgres executor and live Postgres branched-prep integration tests. The successful
run used local socket access for loopback/stub tests. An initial restricted run
failed on denied loopback listeners and a timezone-sensitive date test; rerunning
with socket access and explicit UTC passed. This validates the existing baseline,
not the proposed hosted behavior. No UI changed, so screenshots/demo media were
not regenerated for this documentation-only draft. No service was deployed.

- [ITD D-95: bounded AWS/GitHub operator readiness](itd/D-95-operator-readiness.md) — #110/#117/#209/#236, 2026-11-21.

- [D-96 — Retry counters and analytics quarantine maintenance](itd/D-96-retry-analytics-maintenance.md): exact additive registered transition with retained cleanup and ITD D-95 sender configuration evidence.

- [D-100 — Registered MCP and hosted refresh deployment](itd/D-100-mcp-refresh-maintenance.md): five additive authentication tables, exact discovery routing and retained recovery/cleanup authority.

- [ITD D-105 — Shorter verified releases](itd/D-105-release-latency.md) updates SR4c verification, marketing promotion and approved request follow-through.
- [ITD D-107 — Canonical marketing host and missing pages](itd/D-107-marketing-edge.md) covers www, the public 404 and the approved analytics rollout.
- [IDD D-108 — Help center](idd/D-108-help-center.md) covers public task guides, restricted member guidance and dated release notes.
- [ITD D-109 — Help delivery](itd/D-109-help-delivery.md) covers static publication, administrator authorization and release evidence.
- [ITD D-110 — Scoped warehouse access](itd/D-110-cloud-sources.md) separates discovery from authorized database reads.
- [ITD D-111 — Connect a personal Snowflake table](itd/D-111-personal-snowflake.md) adds owner-only setup alongside operator grants.
- [ITD D-112 — Personal database connections](itd/D-112-personal-connections.md) extends owner-only setup, browsing and credential updates to all supported database engines.
- [ITD D-116 — Release verification and connector readiness](itd/D-116-release-verification.md) scopes test reuse and checks the packaged connector flow before activation.
