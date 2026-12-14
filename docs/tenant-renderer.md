# Tenant chart renderer

Governing decision: [IDD D-104 — bring-your-own renderer](idd/D-104-byo-renderer.md)
(decided 2026-12-03, Q1–Q8 all option (a)).

In a self-hosted workspace, open **Admin → AI provider settings → Chart renderer**.
The preference applies to the workspace and its dashboard and single-visual
embeds. ECharts is the default and the only bundled renderer, and it is the
only renderer the settings form offers: an external preference cannot take
effect until a renderer source can be named in the settings surface, so the
form does not present that choice (#467). The HTTP contract below still
records an external preference with its license attestation, and a workspace
that already has one saved sees it in the form as its current value, with the
attestation shown, so an administrator can switch it back to ECharts. Charts
render with ECharts until a loaded external adapter is available.

Saving an external preference through the API requires the license
acknowledgement. The notice explains that the vendor may require an OEM license
for hosted or customer-facing use. The record shows the administrator’s member
ID and the UTC time of acknowledgement. Switching to ECharts clears the live
attestation. The tenant’s action history retains the original notice, actor,
time and revision.

## HTTP contract

The authenticated self-hosted API serves `GET` and `PUT /api/renderer/config`.
Both require the tenant admin capability and return `{ config, revision }` with
a quoted numeric ETag. A new workspace starts at revision 0 with
`{"renderer":"echarts","attestation":null}`.

PUT replaces the preference and requires the current ETag in `If-Match`.
For ECharts, send `{"renderer":"echarts"}`. For external rendering, send
`renderer` set to `external` and `acknowledgedNotice` set to the exact
`RENDERER_LICENSE_NOTICE` string exported by
`@opensight/embedding-sdk/renderer`. The API records the verified actor and
server time. Extra fields are rejected.

| Condition | HTTP response |
| --- | --- |
| Missing or incorrect acknowledgement for an external renderer | 422 `RENDERER_ATTESTATION_REQUIRED` |
| Missing revision | 428 `RENDERER_REVISION_REQUIRED` |
| Malformed ETag | 400 `RENDERER_CONFIG_INVALID` |
| Stale revision | 412 `RENDERER_CONFIG_REVISION_CONFLICT` |
| Authenticated member without admin capability | 403 `SECURITY_ADMIN_REQUIRED` |
| Hosted tenant requesting the setting | 409 `RENDERER_SELF_HOSTED_ONLY` |

Self-hosted installations persist the security registry with
`security.storePath`. Back it up together with its sibling
`<storePath>.renderer.sqlite` database using a consistent offline copy.
Library instances using an in-memory registry also keep renderer state in memory.
Each namespace that saves a preference gets its own tenant key. Recreating a
namespace starts a new history. Each successful update commits the setting and
audit entry together. Members can read entries through
`GET /api/v1/workspace/action-history`.

## Rendering

The app session and signed embed snapshot carry only the tenant’s renderer
choice. Both pass it to the same visual card resolver, which pairs a compiler
with its chart component. An absent or invalid preference, or an external
preference without an available adapter, uses the built-in ECharts compiler
and chart component. Existing embeds pick up the current preference on their
next load. The viewer choice is derived with the same attestation validation
as the admin read: an external choice whose stored notice no longer matches
the current license notice, or whose attribution is missing, falls back to
ECharts until an administrator re-attests it (#439).

## External renderer loading (#414)

`packages/web/src/external-renderer.ts` loads a configured external renderer
from exactly two kinds of source:

- **Deployment file** — a relative `.js` path inside the customer's own
  deployment. Schemes, hosts, absolute paths and `..` traversal (including
  percent-encoded dot segments) are refused. At load time the path is
  resolved against an explicit deployment base (the page's own URL by
  default, or a caller-supplied `deploymentBase`): the resolved URL must
  stay on the base's origin and under its path, and the fetch refuses
  redirects, so an accepted local file can never resolve outside the
  deployment (#428).
- **Vendor CDN** — `https://code.highcharts.com` only, at a pinned `x.y.z`
  version named in the URL path, with a `sha256`/`sha384`/`sha512` integrity
  hash. The fetched bytes are verified against the hash **before** any
  execution; a tampered or unpinned script is refused and never runs.

Any refusal, fetch failure, execution failure, or a script that does not
provide its chart library falls back to ECharts — loading never throws into
the render path. An external preference with no loaded adapter also renders
with ECharts.

Fallback is per visual: a visual whose kind the external target does not
cover (see the #413 coverage list), and faceted visuals, render with ECharts
while covered visuals on the same dashboard use the external renderer. The
authoring surface shows a `Renderer: External` / `Renderer: ECharts`
indicator on each visual card; viewers are shown no renderer notices.

Exports, snapshots and scheduled deliveries keep rendering with ECharts
(D-104 Q7(a)) — a recorded, known difference from the interactive surface.

## Highcharts compile target (#413)

`packages/web/src/highcharts.ts` compiles the same visual definition the
ECharts target consumes to a plain Highcharts options object — there is no
second grammar. The target runs the shared compiler (validation, sorting,
category limits and aggregation are identical) and translates the compiled
result, so a definition that compiles for ECharts compiles here with the
same data. No Highcharts code or asset is bundled; the target produces
option objects only, and conformance is tested on the options produced,
never on the vendor's rendering of them.

Coverage is the D-104 core set: bar (column, or bar when horizontal;
stacked bars use normal stacking), line, area, pie/donut (the donut arc
becomes `innerSize`), scatter, and combo (first measure as columns, the
rest as lines). `highchartsCovers(kind)` reports coverage; any other kind —
and faceted (small-multiples) core visuals, whose multi-panel layout has no
single-chart analogue in this slice — is refused as not covered so the
render path can fall back to ECharts per visual (#414).

![Saved external renderer preference with the recorded license acknowledgement](images/renderer-settings.png)
