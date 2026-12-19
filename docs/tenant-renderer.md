# Tenant chart renderer

Governing decision: [IDD D-104 — bring-your-own renderer](idd/D-104-byo-renderer.md)
(decided 2026-12-03, Q1–Q8 all option (a)).

In a self-hosted workspace, open **Admin → AI provider settings → Chart renderer**.
Choose **ECharts (built in)**, the default, or **Native SVG (built in)** (#493)
and select **Save renderer**. Reload the workspace to pick up the preference.
It also applies to signed dashboard and single-visual embeds on their next load.
Neither built-in renderer needs a license acknowledgement.

![Chart renderer settings with Native SVG selected](images/renderer-settings.png)

The form shows **External renderer** only if the workspace already has that
preference saved. The form cannot yet specify a renderer source (#467).
An administrator can review the saved attestation and switch to either
built-in renderer.

Saving an external preference through the API requires the license
acknowledgement. The notice explains that the vendor may require an OEM license
for hosted or customer-facing use. The record shows the administrator’s member
ID and the UTC time of acknowledgement. Switching to either built-in clears the live
attestation. The tenant’s action history retains the original notice, actor,
time and revision.

## HTTP contract

The authenticated self-hosted API serves `GET` and `PUT /api/renderer/config`.
Both require the tenant admin capability and return `{ config, revision }` with
a quoted numeric ETag. A new workspace starts at revision 0 with
`{"renderer":"echarts","attestation":null}`.

PUT replaces the preference and requires the current ETag in `If-Match`.
For ECharts, send `{"renderer":"echarts"}`. For Native SVG, send
`{"renderer":"native"}`. Both return `attestation: null` in the config and
reject an `acknowledgedNotice` field. For external rendering, send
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
Before saving Native SVG on an older installation, update both SQLite
`CHECK` constraints on `renderer_config` to allow `native` as a renderer
and require null attestation fields for it. Startup creates new tables
but leaves existing constraints in place.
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

## Native SVG (#493, #494, #495, #496, #497, #498, #499)

Native SVG draws 18 chart kinds using the shared compiler’s results and
the visual’s theme. It needs no external scripts.

- Bar, 100% stacked bar, line, area, combo and waterfall charts
- Pie (including donut), funnel and gauge charts
- Scatter plots, histograms and box plots
- Heatmaps, treemaps, radar charts and Sankey diagrams
- Filled maps and point maps using the bundled world overview

Histogram bins and box plot summaries describe the supplied query results.
Radar axes scale independently and missing values leave gaps. Filled maps
match country names in the overview. Point maps use latitude and longitude
in degrees and size the marks by measure. Both maps work offline.

Bar, 100% stacked bar, line, area, combo and pie charts support **Small
multiples**. The panels share a legend and follow the compiler’s sort,
limits and grid settings. Each cartesian panel has its own value scale.
Check its tick labels before comparing heights across panels. A 100% stacked
bar keeps the 0–100% range, and each pie calculates its own slice shares.
Hover over a mark or use the arrow keys to inspect values across panels.

Panel titles support size, weight, italics and alignment. As in ECharts,
title underlining is omitted and dashed or dotted borders appear solid.
Small panels hide labels when space runs out.

Line and area charts with a date dimension support [statistical forecasts](forecasting.md),
including small multiples. Native SVG reads the fitted values, future periods
and prediction intervals from the shared compiler. A dashed line shows the
forecast and a shaded band shows the interval. With basic tooltips, hover
over a future period or use the arrow keys to read both bounds. Detailed
tooltips describe actual rows only. Measures with too little history show
only actuals.

Bar, 100% stacked bar, line, area, combo and scatter charts support labeled
reference lines. They appear in every panel of a small multiple. The value
axis expands to include the lines, except on 100% stacked bars, which hide
lines outside 0–100%. Horizontal bars use the x-axis for values.

**Conditional colors** apply to bars, 100% stacked bars, line and area
markers, combos, scatter points, pie and donut slices, and funnel stages.
Each panel uses the colors assigned by the compiler. A rule on a 100%
stacked bar tests the original amount before normalization. Charts use
the rule’s foreground color. Table cells can also use its background.

**Detailed tooltips** work on all 18 native chart kinds. They respect
the title setting, hidden fields, aggregation labels and governed formats.
Extra measures use the query’s aggregation at the visual’s grain. A missing
result column produces a warning. Box plots, histograms, radar polygons
and Sankey links summarize multiple rows and warn when extra fields
cannot be shown. Treemap leaves and waterfall deltas use their source
rows. Waterfall totals, subtotals and grouped Other bars keep their
single-line labels, as do Sankey nodes.

**Governed value axes** use the compiler’s formatter for each axis and
panel, including the x-axis on horizontal bars. Scatter plots can use
independent x and y formatters. Native SVG keeps its own tick positions
and fits long labels to the available space. The 100% scale keeps its
percentage labels. See the [side-by-side comparison](issue-497-gap-notes.md).

### Interactions (#498)

Click a legend entry or focus it and press Enter or Space to hide or
restore a series. A dimmed entry is hidden in every panel. Value axes
rescale to the visible series. A pie legend toggles categories and each
pie recalculates its total and shares. On compact charts, use the legend
arrows to reach additional entries. These changes last only in the current
view. Heatmap and map color scales are read-only.

Click a point or category to run the configured drill, filter, navigation
or URL action. When range selection is enabled, drag across category
centers in either direction. The shaded area shows the range. An empty
drag or Escape during a drag clears it. A click without a drag still
selects one point. Brushing requires an ordered category axis with a
direct row mapping, so it skips distributions and waterfall breakdowns.

Small multiples use the clicked panel’s rows. Embeds send a selection
only when the compiler can resolve the mark and series to one original
result row. Synthetic Other buckets and future forecasts have no such
row. Histograms, box plots, treemaps, filled maps, Sankey diagrams and
word clouds do not trigger chart click actions. Waterfall totals and
radar polygon interiors also have no single row to select. See the
[interaction comparison](issue-498-gap-notes.md).

### Accessibility (#499)

Each chart has a screen reader summary with its title, chart type, point
count and series names. Individual marks have accessible names with
formatted values. Pie and funnel descriptions include the share of the
total. Line and area charts pair stroke patterns with marker shapes and
show the same combinations in the legend. Hiding a series preserves the
patterns and shapes of the remaining series.

With tooltips enabled, press **Tab** to focus the chart and see the
keyboard instructions. Screen readers announce the inspected point,
including its panel name in small multiples.

- **Left Arrow** and **Right Arrow** move between points and across panels.
- **Home** and **End** jump to the first and last available points.
  Navigation skips hidden pie slices.
- **Enter** or **Space** selects the inspected point when the chart
  supports selection and the point identifies a result. On a legend
  button, those keys toggle the entry.
- **Escape** clears the highlight. Leaving the chart also clears it.

### Fallbacks

A rule on a kind without compiled conditional colors delegates to ECharts.
Invalid axis formatters, malformed color data and inconsistent forecast
series send the entire visual to ECharts, including all its panels. The
renderer choice does not change how tables, pivots, KPIs, insights or word
clouds are displayed.

Authors see `Renderer: Native`, `Renderer: ECharts` or `Renderer: External`
on each visual card. Viewers see no renderer notices. Exports, snapshots
and scheduled deliveries continue to use ECharts (D-104 Q7(a)).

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
while covered visuals on the same dashboard use the external renderer.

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
