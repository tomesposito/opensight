---
status: ✅ Decided — approved by Tom 2026-12-29
owner: Tom Esposito
date: 2026-12-29
labels: [idd]
---

## Purpose

Record the solution design for #514 under Tom's ruling of 2026-12-28:
option (c) — link the person, isolate the tenants. This document is the
design step the ruling requires. No build starts until Tom approves it.

## Scope

Deployment-level identity on the hosted plane and its link to
namespace-local users: the person record, the single credential,
per-tenant memberships, the sign-in workspace picker, merging duplicate
identities, and embedded deployments that host two products on one
deployment.

## Out of Scope

Changing per-tenant roles, grants, or sharing rules (they stay exactly as
HQ-1 and HQ-4 decided them); cross-deployment identity (two separate
deployments are two separate person records — federation is a future
decision, not this one); social/SSO sign-in providers; any cross-tenant
directory, search, or analytics over people.

### ✅ IDD D-114 — How does one person hold memberships in several tenants under one credential, without any tenant learning about the others?

#### CONTEXT

Today the two planes disagree. The hosted plane is already close to the
ruling: `h2_identities` holds one row per person (`subject` primary key,
`email` unique across the deployment, one `password_hash` and one TOTP
secret per subject), `h2_memberships` links a subject to a
`(tenant_id, namespace_id, user_id)` per tenant, and
`h2_login_selections` already backs a post-sign-in tenant choice. The
product plane is not linked at all: a namespace user is
`Identity = {namespaceId, userId}` with its own name and role, and
nothing in that record names the person behind it except the membership
row on the hosted side.

Duplicates still arise in four real ways: (1) the same person is invited
to two tenants under two different email addresses (work and personal,
or an alias); (2) namespace-local users are created per namespace in
self-host and local modes, with no deployment credential at all; (3) an
embedded product provisions its registered users per tenant through the
API, so one person in two products on one deployment gets two unrelated
user records; (4) legacy rows from before the hosted identity store,
where one email exists in two tenants with two different passwords.

#### THE PROBLEM

Give a person one credential and one person record per deployment, keep
memberships, roles, and grants strictly per-tenant, and make it
impossible for any tenant surface to reveal that a member also belongs
to another tenant — including when duplicate identities have to be
merged after the fact.

#### OPTIONS CONSIDERED

1. ✅ **One person record, per-tenant memberships, merge by verified
   credential proof (decided).** `h2_identities` stays the single
   person record and the only credential store. Every namespace user
   that a hosted session can act as must resolve to exactly one subject
   through `h2_memberships`. Duplicates merge only when the person
   proves control of both credentials (or an operator performs the merge
   under the break-glass rule below). Per-tenant profile data never
   moves across tenants during a merge.
2. Keep per-tenant identities and add a cross-tenant directory so a
   person can see and manage all of their identities. Rejected by the
   ruling: a directory is exactly the cross-tenant reveal (c) forbids,
   and it makes tenant membership enumerable by anyone who compromises
   one credential.
3. Treat per-tenant isolation as the feature and link nothing. Rejected
   by the ruling: it is the status quo #514 records — two passwords to
   rotate, two TOTP secrets, and no way to close a departed person's
   access in one step.

#### REASONING

1. The hosted store already made the hard choices (email unique per
   deployment, one credential per subject, sessions bound to one
   membership). Building on it keeps this slice small and keeps the
   isolation audit in one place.
2. The privacy rule is a property of every read path, not a UI choice:
   a tenant-scoped request may only ever read the caller's own
   membership row for that tenant. The person's other memberships are
   visible in exactly one place — the sign-in workspace picker, which is
   a deployment-plane surface shown only to the authenticated person,
   never to a tenant admin, never inside a tenant session.
3. Merge is the dangerous operation, so it is designed around proof, not
   around email equality. Two rows with the same email are a hint, not
   evidence: addresses get reassigned, shared, and typo'd. Control of
   both credentials is evidence.

#### THE DESIGN

**Model.** No new person table: `h2_identities` is the person record
(subject, unique email, one password hash, one TOTP secret, status).
`h2_memberships` stays the only link from a person to a tenant, and its
`(tenant_id, namespace_id, user_id)` target stays the only identity a
tenant session ever sees. Two additions:

- `h2_identity_aliases (alias_email PRIMARY KEY, subject)` — additional
  verified email addresses for one person, so an invitation sent to a
  person's second address resolves to the same subject instead of
  creating a second identity. An alias is added only after the person
  proves control of it (confirmation link or code sent to that address)
  while signed in, or at invitation acceptance by signing in with the
  existing credential instead of enrolling a new one.
- `h2_identity_merges (merge_id PRIMARY KEY, surviving_subject,
  retired_subject, actor, reason, created_at)` — an append-only record
  of every merge, on the operator plane only. Tenant audit logs never
  reference it.

Namespace-local users in self-host/local mode keep working unchanged;
they are deployment-local by definition (one deployment, one workspace
set) and gain a link only when the deployment runs the hosted plane.

**Sign-in and the workspace picker.** Sign-in authenticates the person
(subject), never a tenant. If the person has exactly one active
membership, the session opens it directly. With several, the existing
login-selection step lists only that person's own memberships (tenant
display names only — no member counts, no other members, no tenant
metadata beyond the name the person already works under) and the chosen
membership alone goes into the session, as today. Suspended or removed
memberships are not listed. Nothing about the picker is reachable from
inside a tenant session: switching tenant is a fresh selection on the
deployment plane, and the tenant session that results is
indistinguishable from a single-tenant person's session.

**Non-revelation invariants (testable).**

1. No tenant-plane response includes any field derived from another
   tenant's membership, profile, or activity — including counts,
   ordering, timing, and error differences. "Email already in use"
   style errors are deployment-plane only and never say where.
2. Tenant admins see members of their tenant only, identified by the
   tenant-local user record. There is no admin view of a member's other
   memberships, aliases, or merge history.
3. Profiles stay per-tenant: display name and role live on the
   namespace user record and are never copied, merged, or defaulted
   from another tenant's record. The person-level record holds only
   what sign-in needs (email addresses, credential, TOTP, status).
4. Audit history stays per-tenant and is never rewritten (see merge
   rules). A merged person's past actions in a tenant remain attributed
   to that tenant's local user ID, which does not change in a merge.
5. Support and operator tooling follow HQ-2: no implicit data-access
   superuser. An operator can see that a subject has memberships (the
   operator plane provisioned them) but gets no tenant content access
   from that fact.

**Merging duplicate identities.** A merge retires one subject into a
surviving subject. Rules:

- *Who can trigger one.* (a) The person, self-service: signed in as the
  surviving identity, they start "link another sign-in" and prove
  control of the duplicate's credential (password, plus TOTP when the
  duplicate has one enrolled). (b) A deployment operator, only when the
  person cannot complete self-service (for example a locked duplicate),
  and only with a recorded reason in `h2_identity_merges`; the merge
  forces a credential reset and TOTP re-enrollment at next sign-in, so
  an operator merge never silently hands an account to whoever holds
  the surviving password today. (c) Nobody else: tenant admins cannot
  trigger, request, or be notified of a merge — from their seat nothing
  changes.
- *What moves.* Memberships: every membership of the retired subject is
  re-pointed to the surviving subject. If both subjects hold a
  membership in the same tenant, the tenant-local user records also
  collide: the surviving subject keeps its own local user record, the
  duplicate's local record is removed, and assets owned by the removed
  record are transferred to the surviving record within that tenant
  only, as one audited tenant-plane action (the same shape as removing
  a member and reassigning their assets today). Sessions and refresh
  tokens of the retired subject are revoked at merge time; the
  surviving subject's other-tenant sessions are untouched.
- *What never moves.* Per-tenant profiles (name, role) of the surviving
  record stay as they are; the duplicate's profile values are discarded
  with its local record, never blended. Audit history is append-only
  and keeps the original local user IDs; because local user IDs are
  tenant-scoped and the surviving record keeps its ID, past entries
  stay accurate without edits. Aliases: the retired subject's email and
  aliases become aliases of the survivor, so future invitations to
  either address land on one person.
- *Credentials after a merge.* The surviving credential is the only one
  that works. The retired password hash and TOTP secret are destroyed,
  not kept "just in case".

**The split-credential failure mode (one email, two tenants, two
passwords today).** This is the legacy case (4) and the one the current
schema already prevents for new hosted sign-ups (email is unique). For
deployments carrying pre-H2 or imported rows that violate uniqueness,
the migration is detection-first and fail-closed:

1. A one-time operator report lists email collisions across identity
   stores. Nothing auto-merges on email alone.
2. At sign-in, an email matching a collision resolves to neither
   account: the person is told the deployment carries duplicate
   sign-ins for their address and offered the self-service merge
   (prove both credentials, in either order, in one sitting). Until
   then, both accounts keep working only through tenant-direct entry
   points that name the tenant explicitly, so nobody is locked out of
   work they could reach yesterday — but no new session is issued from
   the ambiguous deployment-level sign-in.
3. If only one credential can be proved (the other is lost), the
   operator path applies: recorded reason, merge, forced reset and
   TOTP re-enrollment. The unproved tenant's membership is preserved
   but suspended until the person completes the reset, so a lost
   password cannot become a takeover of a second tenant's access.
4. New duplicates cannot be created while a collision is open:
   invitations and provisioning for a colliding address resolve to the
   collision flow, not to a third identity.

**Embedded deployments: two products, one deployment.** Each product is
a tenant (HQ-1: one namespace per tenant), so a person registered in
two products is one subject with two memberships — the same model, no
special case. The embed-specific rules:

- Registered-user provisioning (the embed token / registered-user API)
  resolves the person by verified email: provisioning a user whose
  email already names a subject adds a membership to the existing
  subject instead of minting a second identity, and returns the same
  subject-derived registration in both products.
- Isolation is unchanged and stronger than the host product's view: a
  session minted for product A's embed carries only product A's
  membership (existing embed session scoping), and nothing in product
  A's embed responses reveals the product B membership. The workspace
  picker never appears inside an embed; embed sessions are single-
  tenant by construction.
- A person who also signs in on the deployment plane sees both
  memberships in their own picker — that is their view of their own
  access, not a tenant surface, and it is the one place the link is
  visible, per the ruling.

**Migration sequence (build slices proposed, in order).**

1. **Shipped in this change (#514, slice 1).** Alias table + invitation/provisioning resolution by alias; sign-in
   picker copy confirms it lists own memberships only. (No behavior
   change for single-tenant people.)
2. **Shipped in this change (#514, slice 2).** Self-service link/merge flow with both-credential proof, session
   revocation, same-tenant collision handling, and the merge record.
3. **Shipped in this change (#514, slice 3).** Collision report, fail-closed
   deployment sign-in, workspace-direct access, and operator merge with
   forced password reset and TOTP re-enrollment. Invitations and provisioning
   cannot create a third identity while an address is in collision.
4. **Shipped in this change (#514, slice 4).** Registered embedded users
   resolve to the existing subject by primary or verified alias email.
   Two-product tests cover all five non-revelation invariants.

Each slice ships with bypass tests (a tenant credential or token trying
to read another tenant's membership facts must fail with the same
response as a nonexistent target) and help-center coverage per the
help-center standard.

#### IMPLICATIONS

- HQ-1's "one external identity may hold memberships in several
  tenants; each session selects and verifies exactly one" becomes the
  enforced model on both planes, not only the hosted one.
- Account closure becomes one act: disabling a subject disables every
  membership's sign-in at once, while tenant data retention stays
  governed by D-84 per tenant.
- #585 (session lifetime / Remember me) and #582 (in-app error
  reporting) build on this identity model and should not invent their
  own person records.
- Support runbooks gain one operator action (merge with forced reset)
  and one report (email collisions); both are operator-plane only.

## Open questions for Tom

Tom answered all four on 2026-12-29.

1. Operator merge: is the recorded-reason + forced-reset bar enough, or
   should an operator merge also require the person to confirm from a
   verified email before the suspended membership reactivates?
   **A as proposed.** Require a recorded reason, a forced credential
   reset and TOTP re-enrollment. The unproved membership stays
   suspended until the reset is complete.
2. Alias cap: any limit on verified aliases per person (proposed: no
   cap; each must be proved)?
   **A.** No cap. The person must prove control of every address.
3. Tenant-direct entry points during an open collision: keep both
   accounts reachable per tenant (proposed above), or suspend the
   duplicate outright until merged?
   **A.** Both accounts stay reachable through tenant-direct entry
   points. Only deployment-level sign-in fails closed.
4. Should the merge record be visible to the person themselves (their
   own sign-in history on the deployment plane)? Proposed: yes, their
   own merges only.
   **A.** The person sees only their own merge record in their own
   sign-in history.
