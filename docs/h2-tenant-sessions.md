# H2: verified tenant sessions and provisioning (#22)

H2 adds a separate hosted HTTP composition over H1 metadata. It uses built-in
email/password plus mandatory TOTP through `SecurityOptions.authenticate`.
`GET /api/session` reports the current registered user, namespace and tenant.
The verifier seam can route multiple credential adapters; no OIDC adapter ships.
There is no automatic signup or membership creation during login.

## Configuration and startup

Run the API CLI with `OPENSIGHT_MODE=hosted`. The default remains the local
fixture server; supplying hosted authentication configuration without selecting
hosted mode refuses startup. Hosted startup requires durable, reachable H1/H2
metadata, a verifier and the following environment configuration:

| Variable | Value |
| --- | --- |
| `OPENSIGHT_METADATA_DATABASE` | Durable SQLite file for the CLI; never `:memory:` |
| `OPENSIGHT_PUBLIC_ORIGIN` | Exact HTTPS origin, without a path or trailing slash |
| `OPENSIGHT_AUTH_ISSUER`, `OPENSIGHT_AUTH_AUDIENCE` | Explicit nonempty identifiers |
| `OPENSIGHT_AUTH_KEY_ID` | Unique identifier for the active signing key |
| `OPENSIGHT_AUTH_SIGNING_KEY` | Random 32-byte key, canonical base64 |
| `OPENSIGHT_AUTH_ENCRYPTION_KEY` | Separate random 32-byte key, canonical base64 |
| `OPENSIGHT_OPERATOR_KEY` | Third random 32-byte key, canonical base64 |
| `OPENSIGHT_SESSION_SECONDS` | Explicit integer, 900–36000; no default |
| `OPENSIGHT_INVITATION_SECONDS` | Explicit integer, 1–604800; no default |

Issue #63 applies the settled HQ-7 15–600 minute range to hosted sessions.
Existing environment-only SMTP configuration delivers invitations;
provisioning refuses when SMTP is unconfigured. Tests inject the stub transport.
Store configuration and private runtime files outside the repository or under
ignored `.opensight/`. The CLI creates its database with private permissions.

Terminate TLS at a trusted reverse proxy, preserve the configured public Host,
and restrict access to the backend listener. Forwarded host headers are rejected;
they never select identity or tenant. Browser Origin, when present, must exactly
match the configured origin. Operator requests reject browser Origin except for
the explicitly allowed operator UI routes described below.

Library users initialize H1 metadata and call `createBuiltinHostedServer` with
durable membership and tenant databases. `createHostedApiServer` requires an
explicit `security.authenticate` verifier. For PostgreSQL, use separate privileged
membership/operator and restricted tenant pools as in H1. Grant the tenant role
access only to H1 tenant tables; **never grant it access to `h2_*`**. H2 credentials,
invitations, rate limits and session records belong to the privileged store.

## Operator and invitation flow

Operator requests use `Authorization: Operator <base64url encoding of the operator
key bytes>`. This deployment operator has no tenant data access. Tenant sessions,
including administrators, cannot use the operator plane or create namespaces.

- `POST /api/host/tenants`: `{name, displayName, slug?, administrator:{email,name}}` plus an
  `Idempotency-Key`. Reserves opaque tenant/namespace/user IDs, membership,
  invitation and operation atomically. Sends the invitation, verifies the mapping,
  and activates the empty tenant. Returns safe operation progress and current
  state with 201; credentials are delivered only in the invitation email.
  `displayName` is a required nonblank workspace label (up to 512 characters,
  no control characters); `name` remains the namespace name. Optional `slug`
  must match `^[a-z0-9]+(?:-[a-z0-9]+)*$`, up to 64 characters. Omission derives
  it from the display name; a name with no ASCII letters/digits has a null slug.
  Slug collisions return `TENANT_SLUG_CONFLICT` (409). Validation, slug-conflict
  and unconfigured-mail failures create no tenant and do not reserve the form's
  idempotency key. Delivery failures after reservation remain retryable with the
  same key and payload, as described below.
- [`POST /api/host/tenants/{sourceTenantId}/clone`](tenant-template-clone.md)
  accepts the same onboarding body and key header to create a new tenant from
  an active template with independent definitions and empty inputs.
- `GET /api/host/tenants`: lists display name, slug, lifecycle state, billing
  tier (the legacy absent/null fallback remains the stored `free` value), nonremoved member count and creation time from
  the retained provisioning audit entry (unknown for unaudited legacy rows).
  Deleted tenants remain listed, with zero members.
- `GET /api/host/operations/{operationId}` and `GET /api/host/tenants/{tenantId}`:
  inspect operation progress and lifecycle/version. Tenant detail also includes
  display name, slug and the original provisioning operation ID.
- `POST /api/host/tenants/{tenantId}/invitations`: `{email,name,role}` plus an
  idempotency key. Creates another preprovisioned membership before login.
- `POST /api/host/tenants/{tenantId}/suspend` or `/resume`, and
  `DELETE /api/host/tenants/{tenantId}`: `{expectedVersion}` plus an idempotency
  key. Deletion enters `deleting` and immediately denies admission. Artifact
  cleanup, retention and final tombstoning remain the H1 operator lifecycle/H8;
  H2 does not claim to have purged tenant artifacts.
- `DELETE /api/host/tenants/{tenantId}/users/{userId}` with `{}` removes membership
  admission and revokes sessions. It retains the user resource for existing
  owner/reference integrity. Repeating removal is harmless.

Idempotency keys are scoped to the deployment operator and payload checksum.
Changed payloads after a committed reservation return `OPERATION_ID_REUSED`. Retrying onboarding resumes after
delivery failure without creating another tenant. Delivery is at least once:
a crash after SMTP acceptance can resend the same invitation, never a new grant.
Expired invitations fail closed; renewal/recovery UI is outside this slice.

The invitation email leads with a browser link to
`<OPENSIGHT_PUBLIC_ORIGIN>/#invite=<token>` and names the workspace. New invitees
set and confirm a password, scan the authenticator QR code (or copy the base32
setup key), and confirm a live TOTP code. The page shows the invited account and
issuer. Successful setup clears the invitation hash and continues into sign-in
with the email and password held only in memory. Wait for a fresh authenticator
code before signing in; the setup code has already been consumed. A sole active
workspace opens directly; multiple workspaces use the named picker (D-83).

Already-enrolled invitees sign in with their existing credentials, then accept
the pending invitation through `POST /api/invitations/accept` with `{token}` and
their verified session. Acceptance is bound to that session's identity, activates
only the invited membership, and does not reset credentials or switch workspaces.
Used, expired and revoked invitations fail closed with named errors. No session
or credential is issued by acceptance.

Under [D-114](idd/D-114-deployment-person-identity.md), provisioning,
invitations and login resolve the primary email first, then verified addresses
in `h2_identity_aliases`. All addresses use the same password and authenticator.
Mail and pending invitations use `h2_invitations.invited_email`, falling back
to the primary address for older rows. Tenant admins see only the address
used for their invitation. A revocation in workspace history identifies
the invitation and hides the deployment subject, including on older events.

An invitee can link a new address by opening the emailed invitation and
accepting with an existing MFA session. The address must belong to an
unclaimed identity with just that invitation and membership, no credentials
and no sessions. Acceptance preserves the tenant-local user and role. An
existing membership in that tenant or a separate enrolled account blocks
linking. The administrator's copyable link and pre-upgrade links cannot
prove control of a new address.

For two enrolled accounts, **Account → Link another sign-in** uses
`POST /api/auth/link` with the current browser bearer and the other account’s
`{email,password,code}`. The code is required when the other account has
an authenticator. A successful link returns `{merged:true,mergeId}`. The
current sign-in keeps its credentials and sessions. The other account’s
addresses become aliases, its credentials are destroyed, and its sessions,
refresh tokens, workspace choices and MCP grants are invalidated.
This includes [embedded sessions](embed-sessions.md#register-a-viewer-in-two-products)
that the retired account issued or received. Workspace history keeps the
original local issuer and viewer IDs.

Memberships keep their workspace-local users. When two memberships coincide,
the current account keeps its local profile and receives the other local
user’s owned resources. The retired user’s group memberships, direct shares
and data permissions end. Empty access lists and protected columns stay
restricted. Workspace history shows a local asset transfer and retains the
original actors, including past metric and template authors.
In a workspace only the other account belonged to, schedules and job history
keep the same local user. In a shared workspace, schedules owned by the
retired user move to the surviving user in a stopped state. Pending work
started by the retired user and pending deliveries to that user are cancelled.
Completed runs keep the original owner, initiator and recipient IDs.

Only the signed-in person can read their own
links via `GET /api/auth/merges`, which returns `merges` with `mergeId`,
`createdAt` (milliseconds since epoch), `actor` and `reason`. The person sees who linked the
sign-ins and when. The response always sets `reason` to null. The full
`h2_identity_merges` record stays on the operator plane.

The API workflow remains available for operators and automation:

1. `POST /api/auth/enroll` with `{invitationToken,password}` returns the TOTP
   base32 secret and `otpauth` URI for the enrolling identity. Passwords require
   15 characters and at most 1024 UTF-8 bytes. A retry must prove the same password;
   an active identity's credentials cannot be reset by another tenant invitation.
2. `POST /api/auth/accept` with `{invitationToken,password,code}` confirms MFA
   and activates the membership. Replays acknowledge completion without issuing
   sessions. Existing identities use their existing password and authenticator.
3. Wait for the next authenticator code, then `POST /api/auth/login` with
   `{email,password,code,tenantId}`. The result is `{token,expiresAt,tenantId}`;
   `expiresAt` is Unix milliseconds. Email is normalized to lowercase.

See [browser enrollment (#152)](issue-152-browser-enrollment.md) and
[the sign-in screen](issue-63-signin-screen.md) for browser behavior and errors.

## Duplicate primary addresses and recovery (#514)

Run the owner migration before admitting traffic. New stores keep their unique
email constraint. Existing imports with more than one primary row per
lowercased address need review. The following hosted routes require the
deployment operator credential and reject browser origins. The public
serverless gateway excludes all host routes.

1. Use `GET /api/host/identity-collisions` to list `collisions`. Each item
   contains `email` and `identities` with `subject` and `tenantIds`. The
   report includes subjects without memberships. It changes no data.
2. Ask the member to try [linking from Account](help/sign-in.md) first.
   An ambiguous deployment login returns `AUTHENTICATION_FAILED` (401)
   without a session, workspace list or selection token. A correct password
   and code add guidance for signing in with an explicit `tenantId`. The
   member can then use the same email and the other credential to link.
   Invitations and provisioning refuse the ambiguous address.
3. If the other credential is lost, confirm which sign-in the person still
   controls. Send `POST /api/host/identity-merges` with `survivingSubject`,
   `retiredSubject` and a nonblank `reason` of up to 1,024 characters.
   Never include credentials in the reason. Only a current pair with the
   same primary address qualifies. The response contains `merged` and
   `mergeId`. The operator record and transfers commit together. Rerun
   the report to check for remaining duplicates.

The surviving sign-in keeps its existing sessions. Pending workspace choices
are invalidated. Transferred memberships have `reset_pending` set independently
of their local status. The next login verifies the surviving credentials
and returns `resetRequired`, `resetToken`, `secret` and `uri` for a fresh
authenticator. Send the setup token, a different password and the new code
as `{resetToken,password,code}` to `POST /api/auth/login/reset` without a
cookie or bearer. This proof expires after five minutes and is superseded
by the next successful proof. A successful response of `{reset:true}`
means both credentials have changed and the holds have cleared. Removed
memberships stay removed and invitations still need acceptance. Sign in
again with a fresh code to choose a workspace.

If the original workspace is unavailable, start the reset from deployment
sign-in without a workspace ID. The reset itself opens no workspace. A
suspended workspace stays unavailable after the reset.

## Removed members and asset ownership (#511, #566)

Removal blocks sign-in to the workspace and revokes refresh tokens. The
membership keeps its original user ID, role, direct asset grants, group
memberships and owned resources. Both the operator and tenant invitation
endpoints return `MEMBERSHIP_REMOVED` (409) for that email in this tenant.
Reinstatement can restore access only if the membership was active before
removal. A pending, expired or revoked invitation does not qualify. For
removals that predate the status history, OpenSight requires a record of
an accepted invitation for the same person in the same workspace. The
[job disposition](tenant-automation.md) chosen at removal remains in effect.

Tenant administrators can use these hosted API routes in their current
workspace. Each operation rechecks active membership and administrator
authority under the tenant lock.

| Request | Result |
| --- | --- |
| `GET /api/users/removed` | An array of removed members with `userId`, `namespaceId`, `name`, `role`, `ownedAssetCount`, `grantCount` and `groupCount`. Counts include each owner-scoped resource, each asset with a direct user grant and each group containing the user, respectively. |
| `POST /api/users/{userId}/reinstate` with `{}` | Returns `{"reinstated":true}`. The same membership becomes active. After signing in again the user regains their current grants, group access and any assets they still own. If OpenSight cannot verify prior access, the membership stays removed and the request returns `MEMBERSHIP_NOT_PREVIOUSLY_ACTIVE` (409). Active or invited members return `MEMBERSHIP_NOT_REMOVED` (409), including a repeat after successful reinstatement. |
| `POST /api/users/{fromUserId}/transfer-assets` with `{"toUserId":"..."}` | Returns `{"moved":N}` with the number of owner-scoped resources transferred from an active or removed member. The recipient must be a different active member of the same workspace. |

Transfer moves ownership and updates resource links. Direct grants and group
memberships stay with the original user. Reinstatement does not undo a
transfer. Stored tables require a refresh under the new owner. The transfer
covers metadata and encrypted database payloads. It does not copy external
object storage files.

Unknown members return `RESOURCE_NOT_FOUND` (404). A transfer to an inactive
member returns `TRANSFER_TARGET_NOT_ACTIVE` (409), a transfer to the same
member returns `METADATA_INVALID` (400), and a conflicting resource key
returns `METADATA_CONFLICT` (409). A failed operation leaves ownership and
membership unchanged.

Successful reinstatement and transfer advance the workspace authorization
revision, invalidating existing sessions. Each records the acting administrator
in the audit log and emits `membership.reinstated` or
`membership.assets-transferred` in the same transaction.

## Member activity (#503)

Tenant administrators can review **Last activity** in **Users and invitations**
when deciding which seats to reclaim. `GET /api/users` includes `lastActivityAt`
on each user as a UTC ISO 8601 timestamp or `null`. The browser displays the
time locally. **Never** means no activity has been recorded in that workspace,
including for members who have only used it before the upgrade.

The built-in verifier records successful session admissions and cookie restores
at most once every five minutes per active membership. An open tab can make
authenticated requests in the background. The timestamp is approximate, and
a failed activity write does not interrupt the session. Schema initialization
adds the nullable `h2_memberships.last_activity_at` column (Unix milliseconds)
without backfilling prior activity.

## Sessions, storage and revocation

Tenant requests use `Authorization: Bearer <token>`, held only in memory. Under
[D-99](idd/D-99-session-restore.md), hosted sign-in also sets a separate HttpOnly
refresh cookie. [Session restore](issue-282-session-restore.md) documents its
rotation, lifetime and request boundary. Clients clear their old token and tenant caches on
switch/logout and keep tokens out of URLs. `POST /api/auth/switch` with
`{tenantId}` verifies the target membership and atomically replaces the current
session; a failed switch preserves it. `POST /api/auth/logout` with `{}` revokes
the current session and refresh credential and expires the cookie, including
cookie-only logout after bearer expiry. Switching replaces the cookie's workspace
binding and preserves the original expiry. Restore also preserves that deadline;
neither operation extends login lifetime. Embed sessions are unchanged.

Passwords use Node's built-in scrypt (`N=131072`, `r=8`, `p=1`), independent
128-bit salts and a 256-bit result. This memory-hard choice adds no dependencies
and works throughout the repository's declared Node 24 support range.
At most two password derivations run concurrently per process. TOTP uses random
160-bit secrets, AES-256-GCM encryption bound to the immutable subject, six digits,
30-second steps and a ±1-step window. The last accepted step is updated atomically
to prevent concurrent replay. Hash/signature/code comparisons use constant-time
comparison. Invitation bearer tokens are hashed and their retry-delivery copy is
encrypted with invitation-specific associated data.

Durable rolling-start 15-minute buckets admit at most 10 attempts per primary
email (shared across its verified addresses) or invitation token, 50 per
socket peer, and 200 globally. They survive process restarts;
forwarded client IPs are not trusted. Deployments behind one proxy share its peer
bucket. These conservative pilot limits trade availability for bounded guessing.

Sessions have random opaque IDs, HMAC signatures bound to the issuer/audience/
origin and key ID, and authoritative tenant/namespace/subject/user records.
Every request checks expiry, current key, active membership and tenant state, plus
membership and authorization/policy revisions. There is no auth
cache. Suspension followed by resume does not resurrect old sessions. Membership
removal, authorization/policy revision changes and key rotation deny subsequent
operations. Configuration-only changes preserve H2 sessions (#170). The stored
issue-time configuration revision remains for schema compatibility; independent
content-freshness checks still reject work captured before a configuration change.

To rotate signing keys, supply a new key ID and signing key through the environment
and run `node packages/api/dist/cli.js rotate-auth-key` in hosted mode. Restart
API processes with that configuration. The trusted command atomically retires
previous keys; old processes immediately reject their sessions and cannot issue
new ones. Retired IDs cannot be reactivated. It does not rotate the TOTP encryption
key; changing that key without reencrypting records makes credentials unavailable.

Hosted H2 exposes session reporting and scoped namespace/user/group reads.
Legacy fixtures, sources, prep, queries, embedding and automation have no hosted
fallback: unauthenticated requests are denied, and authenticated unsupported
operations return `HOSTED_CAPABILITY_UNAVAILABLE`. H3 and H6 provide their scoped
data and embed paths; [H7](tenant-automation.md) now provides owned recurring jobs,
durable histories/outbox and the operator transfer-or-stop removal choice. No
ownerless scheduler runs in the hosted composition. The static demo remains a
local artifact, not a deployed server.


## Operator provisioning pages (#192)

In the hosted app, open `#operator-tenants` to list/filter workspaces or create
one. `#operator-tenant/<tenantId>` shows its overview, billing, inline usage,
people and lifecycle controls. All operator pages link to Tenants, Tenant users
Ideas and Signups. These pages are absent from the offline demo.

Each page requires the operator credential. It stays in component memory, clears
on Disconnect/navigation, and is sent with `credentials: 'omit'`; no cookie or
browser storage carries it. Trusted-Origin requests are allowed only for the
existing ideas/users routes and the precise provisioning shapes and methods:
list/create, detail/delete, invitations, suspend/resume, billing read/payment-link, GET/PATCH `/api/host/signups`, and GET `/api/host/usage/<YYYY-MM>/tenants/<tenantId>`. Other host routes
(including audit, operations, health and usage rollups) still reject Origin.
Tenant sessions cannot use any of these operator routes.

Operator creation uses the existing configured quotas; it does not start a trial. Selecting a paid plan generates a payment link
after creation; payment and the billing webhook change the tier. A billing 404
shows a not-configured message and leaves the successful tenant available with its operator configuration. Missing
mail prevents creation with `SMTP_NOT_CONFIGURED`. Each create form session
uses one idempotency key and disables submission while working. Invitations are
emailed by the server; these operator pages never show invitation tokens.

Usage comes from the existing per-tenant usage route. Its additive `overview`
contains current monthly UTC API/query counts and quotas, live logical storage,
and monthly NLQ usage/quota. Quotas come from the billing override or configured
entitlements, never hardcoded plan numbers. Stored monthly `records` keep their
existing rollup semantics. The overview is null for past months. Missing usage
configuration is shown explicitly, rather than as zero use.

Suspend, Resume and Delete refetch the version immediately before submitting.
A conflict refreshes the page data; `RESTORE_REVIEW_REQUIRED` remains explicit.
Paused billing offers payment, export and closure; drop-to-Free is removed.
Retention-due tenants have an entry point into the existing delete confirmation.
Delete requires typing the
slug (tenant ID for a legacy/null slug), revokes access and enters `deleting`.
Deleting and deleted tenants are read-only; a completed deletion shows the
retained tombstone. Full erasure is separate offline maintenance, audit entries
are retained, and serverless object-store erasure remains unsupported and fails
closed. The retention entry point does not execute offline erasure. See
[self-serve signup](self-serve-signup.md) for runtime signup controls and caps.
