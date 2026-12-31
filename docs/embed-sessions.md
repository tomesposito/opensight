# H6: scoped embedded sessions (#26)

H6 implements the recorded HQ-5/HQ-6/HQ-7/HQ-12 decisions. Registered dashboard,
visual, Q search and authoring experiences, and anonymous dashboard/visual sessions
use the hosted tenant stack. The H5 configuration API and Phase 3c v1 signed URL
API remain available. No AWS adapter, infrastructure
or deployment is supplied. The static demo is still an offline fixture.

## Configuration and keys

Configure H2–H5 first. H5 `enabled`, exact parent allowlists, canonical
`embedOriginId`, appearance and lifetime ceilings apply. H6 sessions require a
ceiling of at least 900 seconds; 36,000 permits the default ten-hour session.
Existing lower H5 ceilings remain valid configuration but cannot authorize an H6
session. Set `features.anonymous` and/or `features.authoring` explicitly to enable
those experiences; both default to false. Registered consumption flags retain
their meaning. Filtering and parameter controls are opt-in. Readers can
[bookmark their selections](#durable-reader-bookmarks-505) across sessions.
Export and download remain unsupported.

Two additional environment variables configure the shared embed signing key:

- `OPENSIGHT_EMBED_SESSION_KEY_ID`: a unique immutable version identifier.
- `OPENSIGHT_EMBED_SESSION_KEY`: a base64-encoded random 32-byte key.

There is no default key, body-supplied key, tenant-specific signer or client signer.
Missing keys leave issuance unavailable. Malformed keys fail startup. Initial
startup registers the key fingerprint in the operator-owned `h6_keys` table.
Explicit operator rotation uses `activateEmbedKey(database, embedSessionKey(env))`
from `@opensight/api/metadata` after validating that a key is configured. Rotation
retires the previous version immediately, invalidating its bootstraps and sessions.
Start serving nodes with the new environment; stale nodes cannot issue or validate
retired keys, and retired IDs cannot be reused. No key material is stored in SQL.
Keep `h6_keys`, `h6_sessions`, `h6_reader_bookmarks` and the v1 `h6_embed_urls`
table private to the operator SQL role.

### Tenant design tokens (#339, D-102 Q5)

Fixed dashboard, visual, Q and console frames and registered full-app sessions
read `appearance.tokens` from the API-served shell. The session's configuration
revision binds the appearance at issuance. The browser maps validated values to
frame-scoped CSS variables and uses the same colors and local fonts in the chart
compiler. Existing preset-only sessions keep their styling. See the
[configuration values and replacement example](embedding-config.md#design-tokens-339).

### Per-embed appearance presets (#490)

Tenant administrators can save up to eight complete appearances in the optional
`appearance.presets` array through `PUT /api/embedding/config`. Each entry needs
a unique, case-sensitive plain-text `name` of 1–40 characters. The remaining
fields follow the base appearance rules, including tenant-owned logo and favicon
checks and optional design tokens. Presets cannot contain other presets.

For example, a tenant can keep its default appearance and include this array
as `appearance.presets` in the configuration replacement.

```json
[
  {
    "name": "Partner",
    "palette": "plum",
    "font": "sans",
    "layout": "compact",
    "productName": "Atlas",
    "iframeTitle": "Atlas report",
    "logoAssetId": null,
    "faviconAssetId": null,
    "tokens": { "accent": "#552255", "radius": 4 }
  }
]
```

Both registered and anonymous H6 requests can select a saved appearance with
`"AppearancePreset": "Partner"`. Omit the field to use the tenant's base
appearance. An unknown name or a non-string value returns HTTP 422
`EMBED_APPEARANCE_PRESET_UNKNOWN`. The server binds the name and complete
appearance to the signed grant. The frame receives only the selected appearance
and links to its logo and favicon, if configured.

Each session check resolves the name again. Removing the preset or changing
any of its fields revokes the session with HTTP 401 `EMBED_SESSION_REVOKED`.
The existing configuration revision checks still apply to all sessions,
including those using the base appearance. Renewal requests the original name
against the current configuration. Surface limits and data permissions are
unchanged. Issuance and mount accept only a preset name for styling, and
parent messages cannot change the appearance.

## Issuance contracts

These are native OpenSight endpoints with the selected compatible request shapes,
not an AWS protocol or ARN adapter. Resource references use
`urn:opensight:{namespaceId}:{kind}/{id}`; namespaces continue to scope assets.
Issuance, renewal and revocation are product-backend operations authenticated by
H2. Requests carrying a browser `Origin` are rejected; broad API credentials stay
on the product backend. An active user can issue for themself; only a tenant
administrator can delegate to another active registered membership or issue an
anonymous session. No external subject mapping, JIT user or service identity is
inferred from browser input.

### Register a viewer in two products

For two products on one hosted deployment, invite the viewer to each
workspace using their primary email or a verified alias. Operators use
`POST /api/host/tenants/{tenantId}/invitations` with an idempotency key.
Workspace administrators use `POST /api/invitations`. Both attach the
new membership to the existing sign-in. The viewer must accept the
invitation before a session can be issued. Duplicate sign-ins at the
same address require resolution first.

Use the target workspace’s namespace and local user ID for `UserArn`.
Each product sets its own name, role and access. The frame stays in
that workspace. Only a direct sign-in to OpenSight offers the viewer a
choice of active workspaces. After linking accounts, issue fresh embed
sessions for the retired account’s transferred memberships.

### Issue a registered session

`POST /api/embedding/GenerateEmbedUrlForRegisteredUser` (also
`POST /api/embedding/sessions`) accepts:

```json
{
  "UserArn": "urn:opensight:namespace:user/reader",
  "SessionTags": [{ "Key": "account", "Value": "north" }],
  "SessionLifetimeInMinutes": 600,
  "AllowedDomains": ["https://product.example"],
  "ExperienceConfiguration": {
    "Dashboard": { "InitialDashboardId": "dashboard" }
  }
}
```

`UserArn` defaults to the verified caller. Choose exactly one experience:

| Experience | Configuration | Authority |
| --- | --- | --- |
| Dashboard | `Dashboard: {InitialDashboardId}` | Current viewer and folder/asset grants |
| Visual | `DashboardVisual: {InitialDashboardVisualId: {DashboardId, SheetId, VisualId}}` | Same, restricted to the named sheet/visual |
| Q search | `QSearchBar: {InitialTopicId}` | Topic ID resolves to a tenant dataset with current RLS/CLS |
| Console | `QuickSightConsole: {InitialPath?}` | Administrator/author/author_ai; `/start` or `/start/analyses/{id}` |
| Full app | `FullApp: {InitialPath}` | Registered member's current app capabilities and resource grants; allowed landings below |

Q uses a bounded local grammar: `sum|total|average|avg|min|max|count FIELD [by FIELD]`.
It queries real authorized data and rejects unsupported questions. It does not
call a remote model or promise QuickSight language coverage. The console lists
accessible analyses and datasets, renders supported stored visuals, creates
bar/table/KPI visuals, edits names and saves versioned analysis definitions.
Existing folder and co-owner permissions govern edits. Saving invalidates the
current revision-bound session; the frame confirms the save, clears its content,
and emits `saved`. A fresh backend-authenticated session is needed to continue.
This is an embedded editor, not full QuickSight console parity.

`POST /api/embedding/GenerateEmbedUrlForAnonymousUser` accepts:

```json
{
  "Namespace": "virtual-readers",
  "AuthorizedResourceArns": ["urn:opensight:namespace:dashboard/dashboard"],
  "SessionTags": [{ "Key": "region", "Value": "east" }],
  "SessionLifetimeInMinutes": 600,
  "ExperienceConfiguration": {
    "Dashboard": { "InitialDashboardId": "dashboard" }
  }
}
```

The virtual namespace is a session label, never a tenant switch or durable user.
Anonymous dashboard/visual scope must be in `AuthorizedResourceArns` (1–25).
Anonymous authoring is rejected. Registered authoring is supported.

Both contracts issue a **five-minute, single-use bootstrap** and a session lasting
**15–600 whole minutes**, default 600, subject to H5/operator ceilings. Session time
starts on redemption. An explicit runtime `AllowedDomains` list contains 1–3
unique exact origins and replaces the static list for this grant, within the
operator's tenant allowlist. Omitting it uses the static list. Wildcards,
normalization tricks and same-origin parent/embed deployments are refused. A
separate iframe origin is required to preserve the credential boundary.

The response includes `sessionId`, `EmbedUrl`, `bootstrapExpiresAt`,
`SessionLifetimeInMinutes`, `configRevision` and `ShellVersion`. It echoes the accepted
`Surface` and `AppearancePreset` when supplied. `EmbedUrl` is
`https://embed.example/embed/sessions/{id}#bootstrap=...`; the fragment never enters
the HTTP URL or Referer. Unknown fields and unresolved subjects fail closed.

`DELETE /api/embedding/sessions/{id}` revokes the grant for its issuer or a current
administrator in the same tenant. `POST /api/embedding/sessions/{id}/renew` requires
fresh authentication of the original issuer and reauthorizes the current subject,
config and asset. It returns a new bootstrap and revokes the old session. Expired
sessions with a signed verifier may be renewed this way. Explicit revocation
blocks renewal. Only one concurrent renewal can succeed. The old session and
its replacement change together in a single transaction. A frame credential
can perform neither operation and cannot authenticate the general API.

### Workspace action history

Your workspace’s action history shows when someone creates, renews or
revokes an embedded session. Each entry identifies the session and the
dashboard, visual, dataset or analysis it opens, if any. A renewal links
the original session to its replacement.

OpenSight records an expired session the first time it checks that session
after the time limit. Repeated attempts produce only one entry. If the link
expires before the session starts, there’s no expiry entry.
The history never includes embed links, session credentials or private
session tags.

<!-- repo-only -->

The durable audit log exposes `embed.session.issued`, `embed.session.renewed`,
`embed.session.revoked` and `embed.session.expired` through
`GET /api/v1/workspace/action-history`. The subject is the session ID.
Renewal records the old ID with `replacementSessionId` and a separate
issuance for the new ID. Each mutation commits with its audit entries.
Expiry is observed only after redemption. If the separate audit write fails,
the session stays expired and a later check can retry the write.
Entries exclude bootstrap tokens, credentials, their hashes, key fingerprints,
secrets, session tags and request bodies.

<!-- /repo-only -->

## Shell version pinning and change policy

To pin the UI that loads in the frame, include `"ShellVersion": "1"` when
issuing a registered or anonymous session. Version `"1"` is the current shell.
The issuance response always reports the resolved `ShellVersion`. The shell
payload reports the version served as `shellVersion`. A malformed or unknown
pin returns HTTP 422 `EMBED_SHELL_VERSION_UNSUPPORTED`.

Omit `ShellVersion` to always load the current shell, even if it changes
between issuance and loading the frame. A pinned session loads the requested
version for as long as it remains supported. Renewal keeps the original pin
or leaves the session unpinned.

Bug fixes and accessibility fixes can ship within a version if they preserve
the frame's DOM contract, event names and payloads, and appearance tokens.
Changing any of these requires a new shell version. We announce changes in
the CHANGELOG and in this document before the new version becomes current.

We continue serving a version to pinned sessions for at least **180 days**
after it stops being current. We announce retirement at least **90 days**
before it takes effect. Once a version retires, session checks for that pin
fail with HTTP 401 `EMBED_SHELL_VERSION_UNSUPPORTED`. Issue a new session
without a pin or pin it to a supported version.

## Data and authoring authorization

In a fixed dashboard, visual or console experience, a dashboard or analysis
binds one supported dataset through its durable `datasets` reference. That dataset's `sources` reference explicitly identifies one H3 source
and its owner: `{kind: "source", id, ownerId}`. This relationship is validated by
H1 tenant-scoped foreign keys. The embed-only source adapter follows that link to
encrypted source storage **after** asset authorization and applies the viewer's
security. General H3 source routes stay owner-only. The adapter cannot traverse
prepared datasets or multi-source pipelines.

Registered reads intersect source and dataset RLS, and union their CLS denials.
Protected imported dataset metadata without a corresponding policy fails closed.
Every visual is planned with security before source I/O or aggregation. Queries
use the existing H4 budgets and contained workers; refresh retains fail-closed
semantics. Requests recheck current revisions and session authority before
publication. Inaccessible analysis names are omitted from the console list.

Anonymous reads use the dataset's enabled
`RowLevelPermissionTagConfiguration` (`TagRules`, optional
`TagRuleConfigurations`, `TagMultiValueDelimiter`, `MatchAllValue`). A group of tag
rules is ANDed; configured groups are ORed. Missing required tags, unknown tags,
invalid rules and protected sources without usable tag rules deny access.
Anonymous users inherit neither the issuer's row rules nor column grants; all
protected columns are denied. Virtual namespace values never select assets.

Author saves validate source access and every visual before committing. Version
and revision checks are atomic; clients cannot change grants or folder placement
through a save. Existing assets need co-owner access where grants are explicit.

### Session attribute claims (#338)

The authenticated product backend can include `SessionTags` on self-issued
registered, delegated and anonymous sessions. Derive the values from the
backend's authenticated account or entitlement records. Each request accepts up
to 50 unique keys. Keys and values must be nonempty strings of at most 128 and
256 UTF-16 code units respectively. Both reject control characters U+0000–U+001F.
Omitting the array or sending `[]` issues a registered session with the viewer's
ordinary membership permissions.

For the registered example above, configure a dataset tag rule such as
`{"TagKey":"account","ColumnName":"account_id"}`. A viewer who can read the
north and south accounts through membership can now read only north. A viewer
whose membership permits only south receives no rows. Column grants and
denials still apply to the viewer. Each dataset must have enabled tag rules for
the supplied keys. An unknown or unusable key returns
`EMBED_TAG_CONFIGURATION_REQUIRED`. If no complete rule group matches, access
fails with `ROW_ACCESS_DENIED`.

The server stores a signed verifier for every new grant, including untagged
grants. It authenticates the stored request and claims on use and renewal.
Renewal carries the original tags forward. To change accounts, the backend
issues a new session. Frame redemption, reader controls and SDK mount options
cannot override the claims.

Renewal rejects every legacy bare-digest verifier with `INVALID_EMBED_TOKEN`
(401). The digest cannot authenticate whether the original request carried
claims, even if the stored grant has no tags. The backend must issue a fresh
session using the viewer's current entitlements.

Pending untagged and anonymous claimed legacy grants can still redeem with
their original bootstrap. Successful redemption upgrades the verifier in the
same transaction, so subsequent use and renewal check the signed grant.
Already-redeemed untagged legacy sessions can still be used until expiry,
subject to normal authorization and revocation checks. Registered claimed
legacy grants and already-redeemed anonymous claimed legacy grants require
fresh issuance.

Full-app dashboard and AI Assistant queries use the same dataset tag rules.
Cached query and AI retries are scoped to the claimed session.

### Prepared datasets in full-app sessions (#502)

A hosted author can include `RowLevelPermissionTagConfiguration` alongside
`name`, `pipeline` and `expectedVersion` in `PUT /api/datasets/{id}/prep`.
Use the column names **after** preparation. For example, if the pipeline
renames `region` to `area`, use this configuration.

```json
{
  "RowLevelPermissionTagConfiguration": {
    "Status": "ENABLED",
    "TagRules": [{ "TagKey": "region", "ColumnName": "area" }]
  }
}
```

Saving a pipeline without the field preserves its existing rules.
`POST /api/prep-datasets/import` also accepts the configuration on the
dataset resource, including the camelCase bundle spelling
`rowLevelPermissionTagConfiguration`. Save and import validate the rules
against the output schema. Imported row permission datasets and column
permission rules still fail with `PREP_SECURITY_REJECTED`.

For registered full-app sessions with claims, OpenSight checks the binding
during catalog and schema reads. It filters the prepared output on each
request before counting, limiting or aggregating rows for queries and
dashboard visuals. Direct queries, shared BLAZE snapshots and STORED
generations use the same filter. Catalog responses omit unfiltered STORED
samples and counts. Pinned dashboards use the publisher's current rules
with the pinned pipeline. Reader grants and source security still apply
before preparation.

Missing, disabled or invalid rules, an uncovered session key or a missing
output column return HTTP 403 `EMBED_TAG_CONFIGURATION_REQUIRED`. If the
session supplies no complete rule group, the response is HTTP 403
`ROW_ACCESS_DENIED`. The catalog lists denied datasets as unavailable
with the corresponding code.

A nested dataset with its own tag rules is supported only through unchanged
pass-through pipelines with identical outer rules. Other such reads fail
with `EMBED_TAG_CONFIGURATION_REQUIRED` because an outer filter cannot
enforce the nested rules across transformations. Claimed sessions still
cannot read sources directly, save or preview pipelines, refresh shared
data or download stored tables. Untagged sessions retain their existing
access. Anonymous sessions continue to use the separate tag path above.

## Filtering and parameter controls (#335)

D-102 Q3 enables frame-local reader state for dashboard and visual sessions,
including authorized anonymous sessions. The tenant must independently enable
`features.filtering` and/or `features.parameterControls`; both default to false.
Q and console experiences do not accept this reader-state contract.

`GET /api/embed/sessions/{id}/content` loads the asset's saved defaults.
`POST` to the same endpoint refreshes the same content with state:

```json
{
  "filters": { "region-filter": ["east"] },
  "parameters": { "Minimum": [25] }
}
```

Both methods require the existing `Authorization: Embed ...` credential and
return `no-store` content. The response includes `controls: {filters, parameters}`
with each editable binding's `id`, `name`, plain-text `label`, `type`, `multiple`,
optional `integer`, and current `values`. Disabled features return empty control
arrays. Controls derive only from filters and calculations reached by the
authorized visuals; disabled filters, filters outside a visual-only session's
scope and unused parameters are not editable. Stored control titles supply labels
where available; otherwise the column or parameter name is used.

The frame renders an input for each selected value, with Add/Remove, Apply and
Reset all. Apply sends the complete current selection and hides old results while
the server re-plans. Reset all submits `{}` to restore saved defaults. The frame
keeps state in memory and resubmits it after an on-demand reconnect. A changed,
applied filter selection produces a v2 `filterState` event. Terminal session
failure clears reader state.

`filters` maps existing static `CategoryFilter` IDs to string arrays. The stored
filter must use `FilterListConfiguration`, `EQUALS` and `NON_NULLS_ONLY`, as required
by the existing planner. Parameter-bound category, numeric equality, numeric range
and time range filters are controlled through their declared parameters, under
the separate `parameterControls` flag. Parameters also bind to reachable calculated
fields. This does not add unsupported filter operators or a source-value discovery
query. Values need not be among the saved defaults; defaults are not access grants.

Every supplied key must resolve to an editable binding in the asset's own
definition. Unknown fields, IDs, unused parameters, wrong scalar types,
multiplicity violations, duplicate values, invalid UTC dates or out-of-range
integers return 422 `EMBED_STATE_INVALID`. Arrays contain at most 1,000 values;
single-value parameters contain at most one. Strings are at most 10,000 characters
and cannot contain NUL. Numbers must be finite; integer parameters require safe
integers. Empty filter/parameter selections match no rows; scalar calculations
that require a value instead reject an empty parameter through the planner.
An aggregate over no matching rows retains normal query semantics (for example,
a KPI sum returns `null`). Omitted keys use saved defaults, never prior requests.

Submitting a `filters` or `parameters` map while its flag is off returns 403
`EMBED_FEATURE_DISABLED`, even for `{}` or malformed map values. A config change
revokes old sessions before accepting more queries. No request can supply columns,
operators, scopes, dataset IDs, security policy or anonymous tags. The server
validates the saved definition, applies values to a request-local copy, and plans
again with the same viewer security before source I/O. Both source and dataset RLS
still intersect; CLS denials include calculated-field dependencies. Denied columns
retain the planner's concealed `UNRESOLVED_BINDING` diagnostic. A selection for an
RLS-denied region yields no authorized matching rows and cannot widen access.
H4 budgets, contained workers, and revision checks before publication still apply.

## Durable reader bookmarks (#505)

In a hosted dashboard or single visual, apply the filters and parameters you
want, open **Bookmarks**, enter a name and choose **Save current view**.
The frame saves the selections used by the displayed view. Edits still waiting
for **Apply** stay in the form. Choose a saved name and **Apply bookmark** to
refresh the view, or choose **Delete** and **Confirm delete** to remove it.
A new session starts at the asset defaults until you apply a bookmark.

Bookmarks use the existing `filtering` and `parameterControls` flags independently.
The frame shows Bookmarks when at least one control is editable. With both
features off, save and apply are unavailable. A bookmark containing a disabled
or hidden control group cannot be partly applied. Q, console, FullApp, v1
snapshots and the static demo do not provide these controls.

### Storage and identity

Run the normal metadata migration on upgrade. The operator-owned
`h6_reader_bookmarks` table holds an opaque ID, name, state JSON, creation
and update timestamps, tenant, namespace and scoped subject and asset keys.
It participates in backup, restore and tenant erasure. Ending or revoking
a session leaves its bookmarks available to an authorized future session.

The server derives both keys from the verified grant. A registered bookmark
belongs to the viewer's user ID, including when an administrator issued the
session for that viewer. An anonymous subject combines the virtual namespace
and the entire session tag map, sorted by key. Reordering tags preserves access.
Identical virtual namespaces and tags, including empty tag maps, identify the
same anonymous reader within a tenant and namespace. Use distinct grant
identities for readers who must keep separate selections. A dashboard key uses
the dashboard ID. A visual key also includes the sheet and visual IDs, so a
dashboard and its individual visuals have separate lists.

Each reader can keep **25 bookmarks per asset**. Names are 1–40 Unicode code
points of plain text. Blank names, markup delimiters, control characters and
line breaks are invalid. Names are trimmed and compared case-sensitively.
The compact UTF-8 JSON encoding of `state` can occupy **64 KiB** (65,536 bytes).
Only selections are stored. Rows, credentials and permission grants are excluded.

### Session API

Use the redeemed frame's `Authorization: Embed …` credential. All paths below
are relative to `/api/embed/sessions/{sessionId}`. Responses use `no-store`.
Metadata consists of `id`, `name`, `createdAt` and `updatedAt` (UTC timestamps).

| Method and path | Result |
| --- | --- |
| `POST /bookmarks` | Send `{"name":"East","state":{"filters":{"region-filter":["east"]},"parameters":{"Minimum":[25]}}}` to create a bookmark and receive its metadata. |
| `GET /bookmarks` | Returns `{"bookmarks":[…]}` with metadata only for this reader and asset. |
| `GET /bookmarks/{id}` | Returns metadata and the revalidated `state`. The frame applies it by posting that state to `/content`. |
| `DELETE /bookmarks/{id}` | Deletes one owned bookmark and returns `{"deleted":true}`. |

Every operation checks session expiry, revocation, configuration, membership
and asset access. The server accepts no caller-supplied subject or asset in the
save body. Missing IDs and IDs belonging to another reader, tenant, namespace,
dashboard or visual return the same 404 `RESOURCE_NOT_FOUND` for lookup and
deletion. List and delete remain available when a saved selection can no
longer be applied.

Save and apply both validate the [reader state](#filtering-and-parameter-controls-335)
against the current features, issued surface and authorized visual plans.
A disabled group returns 403 `EMBED_FEATURE_DISABLED`. An obsolete binding or
invalid value returns 422 `EMBED_STATE_INVALID`. The frame never restores
cached query results. Applying runs the usual content request with current
row and column security. Invalid names return 422 `EMBED_BOOKMARK_NAME_INVALID`,
duplicate names 409 `EMBED_BOOKMARK_NAME_CONFLICT`, a full list 422
`EMBED_BOOKMARK_LIMIT_EXCEEDED` and oversized state 413
`EMBED_BOOKMARK_STATE_TOO_LARGE`.

### Mounted SDK

After `onReady`, use the handle returned by `createSessionEmbeddingClient`'s
`mount`. The SDK exports the `EmbedBookmark` metadata type.

```ts
const saved = await handle.saveBookmark('East');
const bookmarks = await handle.listBookmarks();
await handle.applyBookmark(saved.id);
await handle.deleteBookmark(saved.id);
```

Save resolves to one metadata record and list resolves to an array. Apply and
delete resolve to `void`. Await one request before starting the next. The v2
channel checks the sending window, origin, session, channel and request ID.
Bookmark replies carry metadata or a result code. The credential and saved
parameter values stay inside the frame. Normal `filterState` events still fire
when applied filters change. A refresh, disconnect, expiry, revocation or
destroy rejects pending requests. A timeout after 30 seconds rejects the
request without retrying a write. List again to check whether a save succeeded.

## Per-embed surface control (#337)

Both issuance endpoints accept an optional `Surface` object. A v2 SDK client
can mount multiple frames for the same tenant and principal with different
settings. Pass the declaration through the host's authenticated backend to the
issuance endpoint, alongside the backend-selected subject and experience.

```ts
const client = createSessionEmbeddingClient({
  allowedEmbedOrigins: ['https://embed.example'],
  async getEmbedUrl(signal, surface, appearancePreset) {
    const response = await fetch('/product/embed-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ surface, appearancePreset }),
      signal,
    });
    if (!response.ok) throw new Error('Session issuance failed');
    return response.json();
  },
});
await client.mount(portal, { appearancePreset: 'Partner', surface: { actions: { authoring: 'hidden' } } });
await client.mount(internalTool, { surface: { actions: { authoring: 'visible' } } });
```

Save the `Partner` preset above for the portal. The internal tool uses the
base appearance. For these two mounts, use the same registered author and enable both
`features.registeredDashboards` and `features.authoring`. The tenant ceiling
must allow `full-app` and the `authoring` action. The product backend sends each
mount's `surface` as `Surface` and its optional `appearancePreset` as
`AppearancePreset` with its own H2 credential and returns the issuance response
to the SDK. This example requests 15 minutes and also sets the account menu and
header states. It requires `maxSessionSeconds` of at least 900 and a ceiling
that includes `menus.account` and `chrome.header`.

```json
{
  "ExperienceConfiguration": { "FullApp": { "InitialPath": "/dashboards" } },
  "SessionLifetimeInMinutes": 15,
  "AppearancePreset": "Partner",
  "Surface": {
    "actions": { "authoring": "hidden" },
    "menus": { "account": "disabled" },
    "chrome": { "header": "visible" }
  }
}
```

| Member | Presentation |
| --- | --- |
| `menus.navigation` | Full-app product navigation, section navigation, and navigation search/shortcuts. |
| `menus.account` | Account disclosure in the full-app header. |
| `actions.authoring` | Full-app analysis editing, preparation and creation entry points, or the fixed console's author controls. Requires the tenant authoring flag and a registered builder. |
| `actions.filtering` | Category filter controls on fixed dashboard and visual sessions with filtering enabled. |
| `actions.parameterControls` | Parameter controls on fixed dashboard and visual sessions and published dashboards in full-app sessions. Requires the parameter-controls flag. |
| `actions.question` | Fixed Q search, or the full-app AI Assistant and its Q panel for AI-capable members. Explicitly showing or disabling full-app questions also requires a configured provider. |
| `chrome.header` | The product header or the fixed frame's brand band. Required notices, revocation and expiry feedback stay available. |

Each member accepts `visible`, `disabled` or `hidden`. Omitted members inherit
the intersection of the experience, tenant ceiling, feature flags and subject
capabilities. A disabled control can appear but cannot be used. A hidden
container also hides its children. Unknown groups, names and states return
422 `EMBED_SURFACE_INVALID`. Both visible and disabled requests outside the
intersection return 403 `EMBED_SURFACE_DENIED`. An explicit hidden state is
valid even when the principal lacks the underlying permission.

The server binds the request and resolved settings to the session before issuing
the bootstrap. It rechecks them on shell load, redemption, status, operations
and protected writes. Renewal reissues the original declaration against current
authority. Pre-337 grants acquire the applicable defaults on their next check.
The SDK snapshots each mount's declaration for refresh and rejects an
unacknowledged declaration with `EMBED_SURFACE_MISMATCH`. The frame reads its
profile from the API-served shell and checks host actions against it.

Hiding authoring leaves a direct analysis write available to an authorized
author. A reader making the same call receives `EMBED_AUTHOR_REQUIRED`.
Asset grants, row policies, denied columns and revision checks apply through
the existing hosted handlers for every presentation.

## Browser and SDK transport

`createSessionEmbeddingClient({allowedEmbedOrigins, getEmbedUrl, title?})` is the
v2 SDK entry point. The trusted application supplies exact embed origins and a
callback to its own authenticated backend; the SDK does not receive the backend's
API credential. `mount(container, options)` accepts lifecycle callbacks,
`onHeight`, `autoResize`, `onDataEvent`, `surface`, `appearancePreset` and `customActions`. It returns
`iframe`, `refresh`, `sendAction`, `destroy` and the
[bookmark methods](#mounted-sdk).

The v1 `createEmbeddingClient` keeps its signed URL format and 60–900 second
TTL. Each URL loads one snapshot. Reusing it returns the same
`401 INVALID_EMBED_TOKEN` as an expired URL. Call `refresh()` for a fresh URL
or request one from the issuer for each manual iframe load (#492).

The SDK passes the mount's `appearancePreset` as the third argument to
`getEmbedUrl(signal, surface, appearancePreset)` on initial load and refresh.
An empty or blank name, a non-string value or a name longer than 40 characters
raises `EMBED_APPEARANCE_PRESET_INVALID` before issuance. If the returned
`AppearancePreset` is missing or differs from the requested name, the SDK raises
`EMBED_APPEARANCE_PRESET_MISMATCH` before assigning the iframe URL.

The iframe removes its fragment immediately, accepts one versioned initialization
message from its actual parent at an allowed origin, and redeems through
`POST /api/embed/sessions/{id}/redeem`. Redemption atomically consumes a durable
record and returns a random embed-only credential. Only its hash is stored in SQL.
The credential stays in a private closure, never DOM, parent messages, browser
storage or cookies. Subsequent frame requests use `Authorization: Embed ...` and
`credentials: omit`. All responses are `no-store`; shell CSP restricts ancestors,
connections, scripts and images, and uses a nonce and `no-referrer`.

Lifecycle messages have version 2, type `opensight:session`, session ID, per-mount random
channel ID, and one of `ready`, `connectionRequired`, `sessionExpired`,
`authorizationRevoked`, `error` or `saved`. Both sides check the source window,
exact origin, version, session, channel and schema. SDK renewal rotates the
channel. Credentials stay inside the frame on every message type.

Status checks run every 20 seconds with an eight-second request timeout and a
45-second authorization deadline. Revocation, suspension, membership/policy/config
changes, key retirement, expiry or status failure clear protected content and
credentials. Backgrounding hides content; visibility restoration rechecks status.
Server authorization is read on every operation. A browser that has already
received data cannot have a saved screenshot recalled.

Shells issued with `idleReconnect` (the serverless runtime) use the on-demand
transport instead, for every surface including the full application: there is
no status polling. A successful authority check grants a local display lease
of at most 45 seconds, renewed only by completed authorized requests; when it
lapses the frame hides protected content, makes zero further requests, and
shows Connect. Connect runs the bounded startup flow and rechecks status
before anything is redisplayed, and never replays the single-use bootstrap.
The full application stays mounted while hidden, so unsaved drafts survive an
idle period and a reconnect; terminal states (expiry, revocation, error,
saved) still clear it. Full-app requests share the same lease: no lease, no
network.

Application code does not log bodies, Authorization headers or credentials. Any
operator-installed proxy/telemetry must also exclude them; do not enable request
body capture on redemption. V1 still uses its existing bearer query URL and needs
its documented proxy query redaction.

## Responsive iframe height (#489)

For a dashboard or full-app session, set `autoResize: true` to let the host
page scroll through the entire embed. The SDK sets the iframe height in CSS
pixels as the content grows or shrinks. The width stays at `100%`.

```ts
const view = await client.mount(container, {
  autoResize: true,
  onHeight(height) {
    console.log('Embed height in CSS pixels', height);
  },
});
```

Both options are independent. With `autoResize` omitted or false, the iframe
keeps its default `height: 100%`. Use `onHeight(height: number)` alone to
manage the layout yourself. A ready frame reports its initial height and
then only changes caused by rendering or resizing. Reporting pauses while
a session is idle and stops when it ends.

The v2 message is `{ version: 2, type: 'opensight:height', sessionId, channelId, payload: { height } }`.
The SDK checks the sending iframe, its exact origin and the current session
and channel before applying the height or calling `onHeight`. Height is a
finite, non-negative number. The payload contains no credentials or content
data. Only `onHeight` receives the number. The SDK keeps these layout
updates separate from `onDataEvent`.

For signed v1 dashboards and visuals, pass the same options as the third
argument to `embedDashboard(container, request, options)` or
`embedVisual(container, request, options)`. These frames send
`{ version: 1, type: 'opensight:height', dashboardId, visualId, height }`.
The SDK verifies the iframe, API origin and resource IDs. For a dashboard,
`visualId` is `undefined`.

## Host actions and data events (#340)

A host can subscribe at mount and register plain-text entries for visual menus.
For example, a dashboard with a category filter named `regions` can open the
account selected in a visual.

```ts
const view = await client.mount(container, {
  surface: { actions: { filtering: 'visible' } },
  customActions: [{ id: 'open-account', label: 'Open account', columns: ['account'] }],
  onDataEvent(event) {
    if (event.type === 'customAction' && event.actionId === 'open-account') {
      const account = event.values.account;
      if (typeof account === 'string') openAccount(account);
    }
  },
});

// After onReady, update the currently displayed reader.
view.sendAction({ type: 'setFilter', filterId: 'regions', values: ['east'] });
view.sendAction({ type: 'refresh' });
```

| Data event | Payload fields | When it is sent |
| --- | --- | --- |
| `selection` | `visualId`, `values` | Selection of a single query result in a dashboard, visual or fixed console card. Values are the available physical grouping columns. A measure-only row has an empty grouping object. |
| `filterState` | `filters` | A successful fixed-reader update changes the applied category filters. Keys are filter IDs and values are arrays. |
| `navigation` | `path` | The full app commits an authorized internal route. |
| `save` | `analysisId`, `version` | The server confirms an analysis save. The fixed console subsequently sends its terminal `saved` lifecycle event. Full-app editing can continue. |
| `customAction` | `actionId`, `visualId`, `values` | The user invokes a registered menu item with a selected row. Values have exactly the registered column names. |

`sendAction({ type: 'setFilter', filterId, values })` requires visible filtering
and a control on the current fixed dashboard or visual. The frame validates
values against the control and submits the change through the authenticated
content endpoint. `refresh` reloads the current fixed reader or full-app
published dashboard. The fixed reader retains applied controls. Wait for a
reader update to finish before submitting another change. Calling
`view.refresh()` obtains a fresh session URL.

`sendAction({ type: 'navigate', path: '/dashboards/sales' })` requires a full-app
session with visible navigation. Authoring, preparation and AI Assistant destinations
also require their corresponding visible action. The server authorizes the
route and resource before the frame changes location. Unsupported surfaces,
disabled controls and unknown filter IDs cause no state change.

Register up to 32 actions with distinct IDs. Each label is plain text. Each
action names 1–64 distinct physical column names. The SDK snapshots the list
for the mount and its renewals. The server supplies the mapping from permitted
columns to result aliases with each authorized visual query. A measure supplies
its displayed aggregate. An absent, denied or ambiguously bound column
suppresses the entire action. Selecting a total or a synthetic chart point
cannot supply row context. The visual's **View data** table supports selection
for charts whose marks do not identify a single row.

On the wire, `opensight:initialize` optionally carries `customActions`.
`opensight:data` and `opensight:action` carry `version: 2`, the session ID,
channel ID and a strictly validated `payload` with a `type` discriminator.
The SDK checks a custom event's ID and exact column set against its own mount
snapshot. The frame accepts commands only from the bound parent while the
session has a valid display lease. Host actions cannot wake an idle embed.

## Branding removal (#341, D-102 Q7)

A session whose selected appearance supplies its own product name and logo renders
its frames with no OpenSight name, logo or notice strings: the frame footer is
omitted and a default iframe title falls back to the tenant's product name.
Tenants with partial or no branding of their own keep the notices exactly as
before. This is presentation only — session issuance, authorization and the data
path are unchanged. See [branding removal](embedding-config.md#branding-removal-341-d-102-q7)
for the configuration-side rule and the HQ-5 amendment.

## Verification

Tests are included in root `npm test`: session replay/races/restart, renewal,
expiry, revisions, suspension, key rotation, viewer RLS/CLS, anonymous tag rules,
author permissions, HTTP credential separation and SDK/iframe forgery attempts.
Issue #335 extends the embed suites with typed state, independent feature flags,
filter scope, reset/default isolation, frame refresh behavior, RLS intersection,
anonymous-tag bypass attempts and direct/calculated CLS-denied bindings rejected
before source I/O. The browser harness also changes live dashboard/visual controls,
checks resulting totals and flags-off behavior, and captures narrow-screen layouts.
Issue #505 tests cover reopening bookmarks in new sessions, reader and asset
isolation, changed permissions and control bindings, concurrent saves, count
and size limits, and the mounted SDK's request and response checks.
The live Postgres test uses independent pools to prove atomic consumption and
revocation across service instances.

The separate real-browser harness uses only local HTTPS servers, synthetic data,
the real hosted API and live Postgres, and an existing Chromium/Playwright install:

```sh
TZ=UTC DATABASE_URL=postgresql://postgres@localhost:5433/opensight \
OPENSIGHT_SCREENSHOT_TOOLS="$HOME/workspace/tools/screenshots" \
node packages/api/scripts/verify-embed-browser.mjs
```

It proves blocked third-party cookies using a cookie-write/read probe, checks
rendering and author saves, races/replays bootstraps, sends forged messages, and
checks revocation/expiry/suspension. Screenshots and non-secret evidence go to
`/tmp/h6-embed-browser` (override `OPENSIGHT_SCREENSHOT_OUTPUT`). A temporary test
certificate, browser profile and isolated Postgres schema are removed on exit.
No new runtime dependency, browser download, AWS call or deployment is involved.
See [verification and visual review](issue-26-gap-notes.md) for measured results.
## Full-app experience (#336, D-102 Q1)

Registered issuance accepts `ExperienceConfiguration: { "FullApp": { "InitialPath": "/data" } }`.
`InitialPath` is required and is exactly one of `/dashboards`, `/dashboards/<id>`,
`/data`, `/analyses/author`, `/analyses/author/<id>`, `/data/preparation`, or `/ask-o`.
IDs use letters, digits, underscores and hyphens (1–512 characters). URLs, query
strings, fragments, escaped paths and unknown routes fail issuance. Anonymous
full-app requests fail with `EMBED_FEATURE_UNSUPPORTED`. Editor and prep landings
require `build` (`EMBED_AUTHOR_REQUIRED`) and `features.authoring`; dashboard
landings require `features.registeredDashboards`. The landing route is part of
the grant and is revalidated on every operation. The AI Assistant requires the `ai`
capability and a configured provider (`SECURITY_AI_REQUIRED` or
`AI_NOT_CONFIGURED` otherwise). AI readers ask against permitted published
dashboards; authors can also select their prepared datasets.

For example, the product backend issues:

```json
{
  "SessionLifetimeInMinutes": 60,
  "AllowedDomains": ["https://product.example"],
  "ExperienceConfiguration": {
    "FullApp": { "InitialPath": "/analyses/author/quarterly" }
  }
}
```

The frame mounts the real web `App`, analysis editor and data-preparation UI.
The initial route selects the starting page; it does not give access to its
resources or restrict the session to that single asset. In-frame navigation can
visit the supported dashboard, catalog, analysis, preparation and AI Assistant routes,
including their detail and draft pages, under the same registered user and
namespace. Each destination is authorized before mounting. Unsupported paths
fail with `EMBED_SCOPE_DENIED`; inaccessible assets retain `RESOURCE_NOT_FOUND`.
Authoring destinations and operations always recheck `features.authoring` and
the current `build` capability. Dashboard destinations and operations recheck
`features.registeredDashboards`. No new full-app feature flag is introduced.

An embed-only bridge at `/api/embed/sessions/{id}/app/...` accepts the redeemed
credential and a closed list of app operations. It calls the existing hosted
data, AI and v1 handlers for permitted reads, queries, prep and analysis writes.
It does not accept hosted bearer tokens, change the hosted authentication path,
or expose account, billing, user administration or sharing endpoints. A fixed
experience credential cannot enter this bridge. Owner/resource checks, source
and dataset RLS intersection, CLS, query admission and result-publication checks
remain in the existing handlers and planners. Runtime result chunks use the
same embed-session credential and revocation checks.

Full-app saves use the standalone analysis create/update path with versioned
`If-Match` concurrency. That path changes analysis content without changing the
authorization revision, so two saves and subsequent navigation work under one
redeem. A stale save returns `METADATA_CONFLICT` and leaves the editor open.
There is no global relaxation of session validation or rebinding to a new
authorization revision. The bridge additionally checks session validity inside
metadata write transactions. Revocation, tenant suspension, config replacement,
policy changes and authorization changes by other actors still deny writes,
including a revocation between initial admission and commit.

The full-app frame keeps drafts and hosted analysis links in frame-local memory;
it does not write them or its credential to browser storage. Visibility/status
checks preserve the mounted editor when authority remains valid. Terminal expiry
or revocation clears its drafts and protected content. A reload requires a new
single-use bootstrap. Fixed dashboard, visual, Q search and console experiences
retain their existing renderer, scope and save/renewal behavior. In particular,
the fixed console still requires renewal after saving.

The v2 SDK accepts typed landing paths for registered full-app sessions and a
per-mount surface declaration. Anonymous sessions support dashboard and visual
experiences. The fixed console emits its terminal `saved` event. Full-app saves
keep the editor open in the same session.

The full-app shell loads its stylesheet and JavaScript modules from the same
origin under `/embed/sessions/{id}/assets/`. Only the inline session data
script receives a CSP nonce. The API serves each build asset while the
bootstrap or redeemed session is live, with `Cache-Control: no-store`.
Each response fits the gateway envelope with identity encoding. Clients that
accept gzip receive compressed responses. Package `opensight-embed-app.html`
and the complete `embed-app-assets/` directory from the web build together.
A missing build file returns `EMBED_RENDERER_NOT_BUILT` (503).

Root tests cover issuance/landing validation, single-redeem transport, real App
editing and repeated saves, reader access to the AI Assistant, stale writes, transaction-time
revocation, tenant/config/policy changes, route and asset bypasses, forged or
foreign credentials, RLS/CLS and both identity and gzip runtime delivery.
See [issue #336 verification and visual review](issue-336-gap-notes.md) for the
local browser harness, implementation choices and screenshot comparison.
