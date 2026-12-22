# Web explorer and Builder v0

Phase 2a adds [live parameters and controls](../../docs/parameters-controls.md).
That document supersedes the historical parameter/filter and offline Author
limitations below; the explorer and remote dataset boundaries are unchanged.

React 19 / ECharts 6 / Vite 8 provide fixture and API definition exploration,
plus the Phase 1b **Author** mode with Phase 1c live queries. D2, D4, §3.2 and Phases 1b/1c of
`SOLUTION_DESIGN.md` guide these slices; that spec is unchanged. This is a local
definition explorer and authoring preview, not a general QuickSight runtime or
a fidelity claim.

## Run

From the repository root (Node 24+):

```sh
npm install
npm run dev --workspace @opensight/web
npm test
npm run build
npm run preview --workspace @opensight/web
```

Vite serves on loopback. `dev`, `build`, and `test` first build the existing
bundle parser and regenerate `src/fixtures.generated.json`. The generated file
and build outputs are ignored; a fresh checkout needs no manually extracted ZIP
or copied public assets. Root `npm test` already runs every workspace, so its
existing script automatically includes this package. No browser is required.

### Local API workflow

Use two terminals from the repository root after `npm install`:

```sh
# Terminal 1: default fixture root, http://127.0.0.1:3000
npm run build --workspace=@opensight/api
PORT=3000 npm start --workspace=@opensight/api

# Terminal 2: Vite (normally http://127.0.0.1:5173)
VITE_OPENSIGHT_API_URL=/api npm run dev --workspace=@opensight/web
```

`VITE_OPENSIGHT_API_URL` is the API route prefix; `/api` is also the default when
unset or blank. Vite proxies `/api/*` to `http://127.0.0.1:3000/*`, removing the
prefix. This keeps browser requests on the web origin because the local API does
not provide CORS headers. The value can instead be a same-origin path or an
absolute URL (including an existing path prefix); a cross-origin server must
provide CORS itself. Setting it directly to `http://127.0.0.1:3000` with the
current API bypasses the proxy and will be blocked by browser CORS. Vite env
values are public, read at dev startup/build time; restart/rebuild to change them.
Production API mode needs an equivalent reverse proxy or a CORS-enabled server;
the dev proxy is not bundled into the static build or Vite preview.

Both definition and query requests use that same server mount. The query route
itself is `/api/datasets/sales/query`, so the default browser URL is
`/api/api/datasets/sales/query`; Vite removes the first `/api` and forwards the
remaining path unchanged. With base `http://127.0.0.1:3000`, the query URL is
`http://127.0.0.1:3000/api/datasets/sales/query`. Custom reverse proxies must
preserve this distinction between their mount prefix and the server's routes.

The app opens **Home**, the pinned sample dashboard. Developer previews live
under **Admin → Developer tools**; fixture preview uses only generated assets
and makes no definition requests, keeping the static demo usable offline.
Choose **API definition preview** to load the selected example live, or enter an
analysis/dashboard resource ID and choose **Load definition**. The bundled
examples target `analyses/renderable-sales/definition` and
`dashboards/e0772d4e-bd69-444e-a421-cb3f165dbad8/definition`. The real analysis is
also available as `2f99f271-1f84-4a57-9843-31646734d5c9` (select Analysis).
There is no list API; the example picker is local, not resource discovery.

Loading and failures are shown explicitly. Use Load definition to retry; errors
never switch to fixture definitions. Switching screen/example or issuing another
request aborts the previous fetch and ignores any late completion. The client
checks HTTP errors, JSON/envelope validity, matching resource ID and nonempty
definition `Errors`. It reads the full `Definition` actions, never metadata
actions or a synthetic `ResourceType` wrapper.

### API definitions versus chart data

**The `api` explorer mode still loads only definitions.** API mode
does not fetch data, execute SQL, aggregate CSV, evaluate filters/calculations,
connect to sources, or establish source permissions. All visible numbers still
come from the pinned, precomputed fixture results. Author mode uses the live
query endpoint described below.

Rows and aliases are reused only when resource kind + ID and the **entire
converted definition** match the reviewed fixture definition (JSON object key
order ignored; array order and absent fields retained). Matching just a visual
ID would attach stale totals after a filter or calculation change. Any definition
difference, including a presentation-only edit, conservatively makes every
chart's data unavailable. Unknown resources also preview definitions with no
rows. The real archive has no rows in either mode. Response names/request IDs do
not affect this match; definition defaults/options and opaque extensions do.
The comparison authorizes displaying local fixture oracles only; it says nothing
about current remote dataset/source security or whether live queries are safe.

### API-to-bundle conversion

`src/definition-converter.ts` explicitly maps known PascalCase members into
`BundleDefinition`, `BundleSheet`, `BundleVisual` and the parser's existing
generic `BundleVisualBody` extension properties. It introduces no new canonical
archive types. Bar/KPI/line/table projections are provisional renderer adapters,
not evidence of those shapes in a real `.qs` export. The converter checks the
definition/dataset/sheet/visual envelopes; the compiler validates rendered wells,
fields and configuration. This is not a complete QuickSight schema validator.

| Context | Converted members |
| --- | --- |
| Definition | Dataset declarations (`Identifier`, `DataSetArn`), sheets and the known context containers below |
| Sheets/layout | Sheet ID/name/content type, visuals, layouts/configuration/grid, element ID/type and row/column indices/spans; screen canvas resize/viewport options |
| Visuals | `PieChartVisual`, `BarChartVisual`, `KPIVisual` → `kpiVisual`, `LineChartVisual`, `TableVisual`; IDs, title/subtitle visibility, plain/rich format text and chart configuration |
| Field wells | Pie/bar/line/table aggregated wrappers; category, group-by, values; colors/small multiples/target values/trend groups retained for compiler rejection when nonempty; KPI wells remain directly under `fieldWells` |
| Fields | Categorical/date/numerical dimension fields, numerical measures; field IDs, dataset/column references, date granularity and simple numerical aggregation enum (renderer still requires `SUM`) |
| Appearance/sort | Bar orientation/arrangement; donut arc thickness; data-label visibility/overlap; legend visibility; tooltip visibility/type/field-based options/field items; category field sort ID/direction and `OtherCategories` limit options |
| Definition context | Analysis defaults/new-sheet layout/content type, week start/excluded dataset ARNs, `QBusinessInsightsStatus` → `qbusinessInsightsStatus`, custom-action defaults with the API's lowercase `highlightOperation` and `Trigger`, query execution mode |
| Opaque containers | Calculated fields, parameter declarations, filter groups, actions and column hierarchies get camelCase container names; their items remain unchanged |

Mappings preserve values, order, optional absence and unknown properties. Unknown
subtrees/dictionary keys are never recursively recased, and source/destination
key collisions throw a located error. Unknown visual variants retain their key
and body and expose `visualId` for card identity; the compiler shows an unsupported
visual diagnostic. Unknown visual configuration/field features are retained so
compiler rejection cannot be bypassed by dropping them. Unsupported root/sheet
context is preserved without execution; a differing definition cannot reuse rows.

Rendering fallbacks remain explicit: rich titles use plain text or a generated
field title, subtitles are omitted with a note,
donut radii are approximate and non-limiting `OtherCategories: INCLUDE` shows all
supplied rows. Top-N, other aggregations, calculations inside wells, nonempty
actions/drill hierarchies and unsupported wells still fail. No API feature is
executed just because it converts. Missing/unsupported/invalid layouts use
full-width cards in definition order with a notice; valid grids use the existing
36-column renderer. Duplicate sheet/visual IDs reject the preview.

## Author mode (Phase 1b — Builder v0)

Choose **Analyses → Author**, or reopen a draft from **My analyses**. Choose a visual type and **Add visual**;
the new card starts with revenue and a suitable dimension so it previews
immediately. **Configure** selects a card and exposes its title, chart type and
field wells. The Fields panel separates the four dimensions (`order_id`,
`order_date`, `region`, `category`) from the two measures (`revenue`, `profit`)
and shows the dataset's INTEGER / DATETIME / STRING / DECIMAL type badges.

Click a field in the panel or use a well's picker to assign it to the selected
card. Dimensions replace the existing dimension; bar, line and table accept both
measures in assignment order. Pie and KPI keep one measure, replacing the prior
one. Click an assigned field's × to remove it. All values use explicit SUM;
dates use MONTH granularity. Pie has a Donut checkbox.

| Visual | Wells |
| --- | --- |
| Bar | Category + Values |
| Line | X-axis + Values |
| Pie / donut | Category + Values |
| KPI | Values |
| Table | Group-by + Values |

Changing type keeps compatible assignments, reduces pie/KPI to the first
measure, and removes the dimension for KPI. Switching from KPI to a grouped
visual requires assigning a dimension again. **Remove** deletes a card; the
up/down buttons change canvas and export order. Cards stack on all screen
sizes, with the Fields panel above the canvas on mobile and beside it on larger
screens. Local well pickers avoid scrolling back to the panel on mobile. All
controls work with clicks or a keyboard; no drag-and-drop is required.

`src/authoring.ts` holds the pure immutable reducer and serialization;
`src/author-preview.ts` builds visual definitions and attaches offline results
from `src/fixture-query.ts`. Both live and offline previews build requests
with `src/author-query.ts`. Explorer and
Author share `src/VisualCard.tsx`, including the existing `compileVisual` call,
SVG charts, semantic HTML tables, View data, ready / Data unavailable / No
results / error states. Removing a required field shows the compiler error
until the well is repaired. A valid definition with no matching sample results
shows Data unavailable and can still be exported.

### Author data boundary

In the normal web build, complete wells POST to the local query API using the
same configured base as definition fetches. Requests include assigned dimensions
(dates use MONTH), SUM measures in well order, and an empty filters array. They
query **all regions**, with no hidden East filter. Profit and multiple measures
now compute real results. Numeric `order_id` dimensions remain unsupported by
the engine and honestly show its diagnostic.

The UI shows loading while waiting, renders returned rows on 200, and reuses
**Data unavailable** with the engine message on 422. Network, malformed-response
and other HTTP errors also show unavailable data; they never reuse sample rows.
Empty results show **No results**. Incomplete wells do not query. Changing wells,
removing cards or leaving Author aborts requests; late responses cannot restore
old rows. Title/selection edits do not query again. Result columns and cell types
are validated before rendering; MONTH binds explicitly to `month`.

The **single-file demo** uses `VITE_OPENSIGHT_OFFLINE_DEMO=true`, set by
`build:demo`. Author evaluates the governed query locally over all eight
synthetic sales rows. Basic manual previews support unfiltered revenue by
region, category or date, plus overall revenue. Dates default to UTC months.
Profit-only, order ID and multi-measure selections remain unavailable in
these previews. Extra tooltip measures aggregate within the existing groups
and cannot enable an unavailable preview. The sample dashboard and definition
explorer keep their separate precomputed results.

### Embedded reader bookmarks (#505)

In Chromium against a local HTTPS host and PostgreSQL 16, a new session
started at 40. Applying the saved East and minimum-25 selections brought the
synthetic dashboard KPI back to 30. The visual had its own bookmark list.
The controls below Reset all fit at 1280 and 390 pixels without horizontal
scrolling.

The rebuilt static demo still opens the pinned dashboard at East 500. The
editor keeps the Data, Visuals and sheet order of the QuickSight reference.
The offline notice and dotted canvas remain visible differences. The demo
has no hosted reader sessions. Visual fidelity was not measured.

### Visual query timing and preview check (#504)

The card footer shows `elapsedMs` for the current result and `queueMs` when
the API supplies it. Fixture previews measure local execution only. Loading
a replacement clears the previous timing along with the rows.

In the rebuilt demo, the regional bar retained East 500 and West 400. The
timing line fits above View data in both editor themes at 1440 and 390 pixels.
The empty editor and pinned dashboard matched their pre-change captures.
The QuickSight AutoGraph reference has the same Data, Visuals and sheet
order. The offline notice and dotted canvas remain visible differences.
Visual fidelity was not measured.

### Offline preview check (#463)

In the rebuilt static demo, adding and then removing average profit from the
regional bar tooltip kept East at 500 and West at 400 throughout. Both regions
appeared in the filter editor. The previous plain preview showed only East.
The browser recorded no page errors or HTTP requests. Against the same
reference screenshots at pixel tolerance 16, the classic editor difference
went from 41.22% to 41.16% and the new-look editor from 33.97% to 33.88%.
The Q view stayed at 45.30%. No new layout gap was observed.

### Drafts and Export JSON

Edits, order and selected card automatically persist under localStorage key
`opensight.author.v0`. Re-entering Author or reloading and choosing Author
restores them, including unfinished wells. Draft loading validates the version,
IDs, field roles, cardinalities and selection. Invalid/unknown-version drafts
show a warning and remain untouched until the next edit. Storage access/quota
failures show a warning and leave the current in-memory canvas usable. Drafts
are local to the browser origin/device; they are not a server save or a backup.

**Export JSON** downloads `opensight-visuals.json`, an ordered JSON array of
camelCase `BundleVisual` objects. Each array element is the exact `definition`
input to `compileVisual({ source: 'bundle', definition, rows, bindings, path })`.
Export requires at least one card and complete wells in every card. It does not
require available preview rows. Serializer fields and return values are checked
against `@opensight/bundle-parser` types; the compiler's runtime normalization
validates every exported visual. Tests additionally pass serialized definitions
through the parser in a test analysis envelope. The parser deliberately leaves
unobserved bar/line/KPI/table configuration as opaque extensions, so compiler
checks enforce those provisional renderer projections. No Node parser runtime
is imported into the browser.

The download contains visual definitions only, referencing `sales_data`. It has
no result rows, aliases, draft metadata, dataset declarations, filter context,
sheet wrapper or ZIP archive. Author adds no implicit region filter.
A consumer supplies its own dataset context and
authorized preaggregated results. General bundle import/reimport is not claimed.

Drag-drop, filters, parameters, calculated fields, themes, grid layout,
multi-sheet authoring, undo/redo and server-side saving remain outside v0.

### Single-file demo

```sh
npm run build:demo --workspace @opensight/web
```

This rebuilds fixtures, runs strict TypeScript and emits
`packages/web/dist/opensight-demo.html` with inline JavaScript and CSS. Open it
directly for offline fixtures, local Author previews and JSON downloads.
There are no external asset requests. File-URL localStorage behavior depends on
the browser; use the dev/preview server for a stable origin. API mode still needs
the separately served API and proxy described above. The normal split Vite
build remains available with `npm run build`. Generated demo/build files are
ignored rather than committed.

## Runtime and data boundary

- React owns the dashboard, sheet selection, cards, diagnostic messages, and
  accessible data tables. The pure compiler owns visual normalization and
  ECharts options. Shared `BundleVisual` / `VisualBody` types come from the
  parser via **type-only** imports. Browser code imports no Node parser runtime.
- ECharts uses its modular imports and **SVG renderer**, which suits these small
  fixtures and permits the same registration to run in browser-free SVG smoke
  tests. This selects ECharts for the first slice without editing D4's status.
  React effects dispose charts and disconnect `ResizeObserver` on teardown;
  animation is disabled for deterministic output and reduced motion.
- Vite 8 uses Rolldown. The scaffold's obsolete object-form `manualChunks` is
  replaced with `rolldownOptions.output.codeSplitting` to keep ECharts/zrender
  in a separate vendor chunk; the lockfile records the resolved dependency versions.
- The Node preparation script reads the actual sanitized `.qs` with
  `parseQsBundle`, selects its dashboard member, and preserves the original
  visual definition in generated JSON. The `.qs` itself is not fetched or
  decompressed in the browser. Preparation does not query any source.
- **Fixture views use precomputed results.** Their sales rows come directly from
  `expected-queries.json`; no SQL or DuckDB runs in the browser or preparation
  script. Live Author queries run DuckDB in the API. The existing query-engine suite
  separately checks these oracles. The fixed East filter, UTC month grouping,
  and discounted-revenue calculation are already reflected in those results.
  No filter controls suggest that the user can recompute the fixed results.
- Bindings use a field ID override, otherwise the source column name. The line
  field `order_date` explicitly binds to the oracle's `month` alias. The compiler
  does not infer aliases, aggregate raw rows, evaluate expressions, apply filters,
  or silently turn missing/non-numeric measures into zero.
- **The real export contains definitions, not underlying data.** Its pie is
  compiled with `rows: null`, an empty series, and a visible data-unavailable
  overlay. There are no invented country/death values. Actual data rendering is
  blocked because the Athena source and security policies remain unresolved.
  Unit tests supply clearly test-only rows to exercise its field bindings/sort.
- `scripts/fixture-pins.json` pins the complete real archive plus the sales
  definition, dataset/source responses, local security declaration, CSV and
  expected results. Preparation fails on *any* changed bytes, including new
  filters, parameters, calculations, transforms or security properties. The
  sales mapping also explicitly requires unrestricted dataset/source flags.
  These pins authorize only the reviewed, closed repository fixtures; they are
  not an arbitrary-import security validator. Review dependencies and refresh
  result oracles before deliberately changing pins. Arbitrary upload, source
  connection, query execution and archive export are outside this slice. Author
  exports only the visual definitions described above.

## Compiler scope and choices

`compileVisual` returns a normalized model, ECharts option, ordered table cells,
and `ready` / `empty` / `unavailable` state. It accepts already authorized and
aggregated rows. `CompileError` includes the source member/JSON property path.
Unsupported semantics fail instead of silently dropping a field well or visual.

The two input dialects are selected explicitly. The observed camelCase pie and
the converter's camelCase bar/KPI/line/table projections share the same compiler
checks as the PascalCase fixture inputs. These projections use the documentation
catalog and synthetic fixture and do not expand the parser's observed archive
schema. Parser inventory success grants no execution permission.

| Visual | Implemented subset | Deliberately unsupported |
| --- | --- | --- |
| Pie/donut | One categorical field, one numerical SUM measure; labels, legend and tooltip visibility; one bound field sort; WHOLE/SMALL/MEDIUM/LARGE arc | Negative/null slices, small multiples, top-N/Other aggregation, center labels, custom palette |
| Bar | One category, one or more numerical SUM measures; vertical/horizontal; clustered/stacked; category/value axes | Color grouping, percent stacks, small multiples, reference lines, custom series |
| KPI | One numerical SUM aggregate; centered ECharts `graphic` text | Targets, trends, comparisons, conditional formatting, multiple rows |
| Line | One category/date group and numerical SUM measures; discrete result categories, explicit month alias; null gaps | Continuous date-axis inference, missing-month filling, secondary axes, forecasting |
| Table | One group-by field and numerical SUM measures; native HTML table from validated cells | Pivot, pagination, totals, custom formatting |

- Numerical measures require explicit `SUM` in this slice. It is a binding
  contract for precomputed values, not an instruction to sum them in JavaScript.
  KPI requires at most one aggregate row. Repeated categories fail because they
  indicate unaggregated or ambiguously grouped results. Cross-dataset fields,
  calculations inside field wells, unknown properties, actions, drill hierarchies,
  and nonempty unsupported wells are rejected with located errors.
- Pie outer radius is 70%; WHOLE has 0% inner radius. SMALL/MEDIUM/LARGE arc
  thicknesses use inner radii of 56%/42%/28% respectively. These are explicit
  OpenSight approximations: AWS documents enum choices, not pixel equivalence.
  A missing arc defaults to a whole pie. Zero-total pies do not fabricate equal
  slices. Bar/line null values remain gaps; KPI null is “No value”, distinct from
  0, an empty result set, and unavailable data.
- The real sample's descending measure sort is honored on a copied row array.
  Its no-count `OtherCategories: INCLUDE` options do not invent a limit or an
  Other bucket. Located rendering notes disclose this and subtitle omission.
  Explicit top-N limits are rejected in that original slice.
- Titles are native React headings (respecting hidden visibility), with a
  measure/category fallback when the export provides no text. Rich-title HTML
  is never injected; it produces a warning and plain fallback. Tooltips use
  ECharts rich-text drawing rather than HTML. No external fonts or assets load.
- Layouts use a responsive 36-column CSS grid with observed spans. Missing real
  row/column indices default to zero. Row units are 46px with 10px gaps; fixed
  1600px QuickSight canvas geometry is not reproduced. Below 760px, cards stack
  in definition order. This is functional layout coverage, not screenshot parity.
- The HTML table visual is intentionally outside ECharts; there is no chart
  series that represents a semantic HTML table. Other chart cards expose their
  same validated cells through “View data”. Charts have accessible labels and
  the dashboard and sheet selectors support keyboard use.

## Detailed tooltip coverage

All 16 kinds accepting field-based tooltip configuration render it: bar, line,
pie, combo, area, 100% bar, scatter, funnel, gauge, heatmap, filled map, point
map, treemap, word cloud, box plot and histogram. Titles, visible fields,
aggregation labels and governed metric formats follow the configured settings.
Radar, Sankey, waterfall, insight, KPI, table and pivot retain their existing
configuration gate.

Treemap paths and word weights come from the hovered datum; extra fields use
the exact leaf/word source row. Treemap parents show their aggregate size with
no source-row extras. Box plots show min, Q1, median, Q3 and max of each supplied
group; empty groups omit statistics. Histograms show the compiled bin range
and Frequency. Box/histogram extra fields produce an explicit warning because
there is no single source row. See [tooltip aggregate semantics](../../docs/parity-tooltip-aggregate.md).

## Validation and limitations

`npm test --workspace @opensight/web` runs strict TypeScript checks (including
`noUncheckedIndexedAccess`), compiles the pure renderer for Node, then runs the
Node test runner. Tests cover supported option shapes, real archive field
mapping, all sales result bindings, null/empty/zero behavior, unsupported inputs,
immutable sorting, grid extraction, dependency-pin drift, and ECharts SVG
rendering with the actual modular registrations. Browser checks supplement
these tests; root tests retain the existing parser and DuckDB query regressions.

Original renderer validation on 2026-09-26 with Node 24.20.0 and npm 10.9.4
(before API integration):

- Root `npm test`: **315 passed, 0 failed, 0 skipped** — bundle-parser 134,
  query-engine 131, web 50. After replacing a deprecated ECharts grid option,
  the final `npm test --workspace @opensight/web` again passed all 50 tests,
  including strict application/test compilation and five SVG smoke checks.
- Root `npm run build`: all three workspaces succeeded. Vite reported one
  bundle-size warning: the ECharts vendor chunk is 584.14 kB minified / 199.58 kB
  gzip, above its 500 kB warning threshold. This is recorded, not suppressed.
- A supplemental headless Chromium check exercised the production artifacts:
  real dashboard/unavailable pie; five sales cards/four SVG charts; KPI 500;
  table values East/500/450; pie data Hardware/200 and Software/300; 390px mobile
  stacking/resizing without horizontal overflow; switching back to the real
  fixture. There were zero page/console errors and zero external requests.
  The browser environment blocks local-network URLs, so Playwright routed
  requests to the built files from disk. This was a local smoke check with
  environment-provided browser tooling, not a new project browser dependency.
- `git diff --check` passed; `SOLUTION_DESIGN.md` and source fixtures are unchanged.

No captured QuickSight screenshots, pixel comparisons, browser import of general
bundles, chart interactions, source access, or API conformance are claimed. New
semantic support needs reviewed dependencies and conformance tests before a
broader renderer can safely execute it.

### API integration validation (2026-09-26)

Node 24.20.0 / npm 10.9.4; final root `npm test` exited 0, including strict
application/package builds and public TypeScript consumer checks:

| Workspace | Tests | Passed | Failed | Skipped / cancelled / todo |
| --- | ---: | ---: | ---: | ---: |
| API | 18 | 18 | 0 | 0 / 0 / 0 |
| Bundle parser | 134 | 134 | 0 | 0 / 0 / 0 |
| Query engine | 131 | 131 | 0 | 0 / 0 / 0 |
| Web | 86 | 86 | 0 | 0 / 0 / 0 |
| Total | 369 | 369 | 0 | 0 / 0 / 0 |

The 36 added web tests cover the checked-in PascalCase sales fixture against
`test/fixtures/sales.bundle.json` (a provisional expected projection), the real
API response against its original archive definition, all five converted visual
outputs, casing exceptions, immutable inputs, collisions, unsupported/malformed
shapes, mocked-fetch success/error/abort paths, and fixture-result/layout gates.
Root `npm test` already discovers these through the workspace test script and
`test/*.test.mjs`; no additional root script is needed.

Root `npm run build` passed all four workspaces. A final web rebuild also passed
strict TypeScript after adjusting HTML resource-ID validation. The existing
ECharts size warning remains: 584.14 kB minified / 199.58 kB gzip.

A supplemental Chromium smoke check passed using the final production assets:
default fixtures and fixture switching made no API requests; live sales rendered
five cards/four SVG charts/KPI 500; the live dashboard retained unavailable data;
a 404 cleared old charts; switching back to fixtures recovered; and 390px mobile
API mode had no horizontal overflow. There were zero page exceptions or external
requests. The browser environment blocks direct loopback navigation, so requests
were intercepted: assets came from disk and definition requests were forwarded
through the actual Vite proxy to a temporary local API. Temporary ports avoided
an existing listener on 3000. This is a supplemental smoke check, not a checked-in
browser-test dependency or source-fidelity claim.

The first sandboxed root test run had 355 passes and 14 API failures, all from
`listen EPERM` on loopback; the successful full run above used loopback access.
`git diff --check` passed. No AWS calls were made, and `SOLUTION_DESIGN.md` and
the source fixtures remain unchanged.

### Builder v0 validation (2026-09-26)

Node 24.20.0 / npm 10.9.4. Final root `npm test` exited 0, including strict
TypeScript application/test builds and the existing public consumer checks:

| Workspace | Tests | Passed | Failed | Skipped / cancelled / todo |
| --- | ---: | ---: | ---: | ---: |
| API | 18 | 18 | 0 | 0 / 0 / 0 |
| Bundle parser | 134 | 134 | 0 | 0 / 0 / 0 |
| Query engine | 131 | 131 | 0 | 0 / 0 / 0 |
| Web | 131 | 131 | 0 | 0 / 0 / 0 |
| Total | 414 | 414 | 0 | 0 / 0 / 0 |

The 45 new web tests cover field/type metadata, well assignment/removal,
type transitions, selected-card edits, reordering/removal, exact camelCase
serialization, parser acceptance and compiler/SVG round-trips, reviewed preview
grains, unavailable combinations, storage restore/validation/failures, and React
server-rendered canvas/preview states. Root `npm test` discovers both new test
files through the existing workspace and `test/*.test.mjs` scripts; no root
script change or browser dependency is needed. A standalone web run also passed
all 131 tests. The first sandboxed root run passed 400 and failed 14 API tests
with `listen EPERM`; the successful final run above used loopback access.

Root `npm run build` passed all four workspaces. The existing ECharts chunk
warning remains: 584.14 kB minified / 199.58 kB gzip. `npm run build:demo
--workspace @opensight/web` also passed and produced the 867,086-byte single-file
demo with Author included.

A supplemental Chromium 152.0.7977.82 check opened that demo directly from disk
and exercised all five types, SVG/table previews, field assignment/removal,
unavailable/error states, incomplete-export blocking, titles, reordering, donut,
downloaded JSON content, draft restore after reload, card removal and switching
between Author and fixtures. At 390px, well pickers worked and neither mode had
horizontal overflow. The browser reported zero page/console errors and zero
external requests. This used environment-provided Playwright/Chromium with local
socket access, not a new project dependency. The mobile screenshot was also
reviewed. `git diff --check` passed; no AWS calls were made, and
`SOLUTION_DESIGN.md` and source fixtures remain unchanged.

### Live query validation (Phase 1c, 2026-09-26)

Node 24.20.0 / npm 10.9.4. Final root `npm test` exited 0, including strict
TypeScript and public consumer checks:

| Workspace | Passed | Failed | Skipped / cancelled / todo |
| --- | ---: | ---: | ---: |
| API | 26 | 0 | 0 / 0 / 0 |
| Bundle parser | 134 | 0 | 0 / 0 / 0 |
| Query engine | 131 | 0 | 0 / 0 / 0 |
| Web | 139 | 0 | 0 / 0 / 0 |
| Total | 430 | 0 | 0 / 0 / 0 |

Eight added web tests cover assignment-to-request mapping, POST routing/headers,
returned live cells, month aliases, empty results, the engine's 422 diagnostic,
malformed/network/HTTP failures, cancellation even when fetch ignores abort,
initial loading and the offline boundary. Root tests automatically discover the
new files. The initial sandboxed run passed 408 and failed 22 API tests because
loopback was denied (`listen EPERM`); the final run used local socket access.

`npm run build` and `npm run build:demo --workspace=@opensight/web` exited 0.
The existing ECharts chunk-size warning remains (584.14 kB minified / 199.58 kB
gzip). The rebuilt ignored demo is 870,275 bytes.

A supplemental Chromium 152 check used the production web build, actual Vite
proxy and an ephemeral local API. It verified all-region revenue (East 500,
West 400), profit (65/70), monthly totals, 422 data-unavailable messages,
clearing old rows and ignoring a deliberately delayed stale response, KPI 900,
and 390px layout without overflow. Eight queries returned six 200s and two 422s;
there were zero page exceptions. Browser requests were routed through the local
proxy because the browser environment blocks direct loopback navigation.

The existing offline Chromium check also passed against the rebuilt demo:
all five visuals, field edits, fixture/unavailable states, JSON downloads,
localStorage restore and mobile layout, with zero page/console errors and zero
external requests. These use environment-provided browser tooling, not a new
project dependency. `git diff --check` passed. No AWS calls were made;
`SOLUTION_DESIGN.md` and the source fixtures are unchanged.

## Builder v1 (Phase 1d)

The Author workspace has collapsible Data, Visual build and Properties panels.
Click a well or its picker to choose where a field goes; click a pill's × to
remove it. Tables accept multiple group fields; pivots have independent row and
column wells. The title, legend, labels, bar orientation/stacking, donut and
applicable totals options are controlled in Properties. Category filters use
checkboxes and removable pills. Live and offline filter choices use the same
grouped COUNT query. Only the distinct category values are displayed.

The middle panel contains a 12-column `react-grid-layout` canvas. Drag the handle
or resize a lower corner; the entire resulting sheet layout is persisted,
including gaps and any displaced neighbors. The up/down buttons offer a keyboard
alternative for exchanging card positions. Narrow canvases display stacked cards
without overwriting desktop geometry. Panels collapse on small screens.

Draft version 2 stores the analysis title, calculations and multiple sheets,
each with its own visuals, selected visual and layout. The original
`opensight.author.v0` localStorage key is retained, with validated migration of
legacy version 1 drafts. Unknown or malformed drafts remain untouched until an
edit. JSON export is now a complete camelCase analysis resource: named sheets,
visual definitions, 36-column bundle grid placements, calculated-field
declarations and filters scoped to individual visuals. It contains no query
results or implicit East filter. Definitions satisfy bundle-parser types and are
validated by the compiler before export. Incomplete visuals on any sheet block
export; the draft still saves.

Pivots render as semantic HTML tables, using the same validated result cells as
the accessible data table. This supports readable headings, scrolling and
subtotal styling without turning category values into heatmap coordinates.
The compiler accepts row and column dimensions and explicit SUM measures,
rejects duplicate full dimension tuples, preserves sparse/null cells, and rolls
up parent groups and grand totals on both axes. It only sums already filtered,
aggregated SUM results. A zero is distinct from a null; all-null subtotals stay
null. Totals default off. The documented pivot `totalOptions` structure contains
`rowTotalOptions`, `columnTotalOptions`, `rowSubtotalOptions` and
`columnSubtotalOptions`, each with `totalsVisibility`. These shapes were checked
against the published `@aws-sdk/client-quicksight` 3.1141.0 type declarations in a
temporary npm installation; the SDK is not a project dependency and was never
used to call AWS. Ordinary tables have native `totalOptions` but no subtotal
option, so their subtotal toggle uses the explicit, parser-preserved
`opensightSubtotalOptions` extension. These remain provisional projections,
not claims of measured QuickSight rendering conformance.

Calculated-field expressions are preserved verbatim. The editor validates names,
duplicates, empty expressions and obvious script/statement constructs; it never
evaluates expressions. The live query body adds optional `calculatedFields`
containing names and expressions, which are bound by the existing expression
engine. Its supported arithmetic and reference semantics, cycle/type checks and
422 failures remain authoritative. Calculated dimensions can reference text
fields; calculated measures can use row arithmetic. Unsupported formulas remain
saved and produce Data unavailable in API mode. Null arithmetic is evaluated
before aggregation, as in the existing engine.

The query body also accepts category `values: string[]` while retaining the old
single `value` contract. Values within a filter are ORed using bound SQL IN
parameters; separate filters are ANDed before aggregation. An empty selection
means FALSE. DuckDB and Postgres share this behavior. Neither filters nor
calculations can select data sources or supply SQL. The API still uses the
explicit local sales binding. API failures never fall back to fixture data.
Unsupported manual previews show **Needs data**.

New runtime dependency: `react-grid-layout` 2.2.4, verified MIT before addition.
Its added dependencies (`clsx`, `fast-equals`, `prop-types`, `react-draggable`,
`react-resizable`, `resize-observer-polyfill`, `js-tokens`, `loose-envify`,
`object-assign` and `react-is`) are MIT. The test-only `react-test-renderer`
19.3.0 and its dependencies are also MIT; its upstream deprecation notice is
expected during interaction tests. No commercial charting library was added.

Tests under the existing root `npm test` cover controls and pills, grid drag and
resize callbacks, per-sheet persistence, legacy migration, sheet lifecycle,
calculation create/assign/query payloads and real API execution, filter scope and
multi-value execution, native pivot API conversion, sparse pivot cells and
hierarchical totals. The original v0 assertions remain, adapted to the analysis
export envelope and per-sheet state.

Validation for Builder v1: root `npm test` exited 0 with **534 tests: 533 passed,
0 failed, 1 skipped**. Breakdown: API 29 passed; bundle-parser 183 passed;
query-engine 161 passed and the existing live Postgres test skipped because
`DATABASE_URL` is unset; web 160 passed. `npm run build` exited 0; the existing
ECharts chunk-size warning remains. `npm run build:demo --workspace @opensight/web`
exited 0 and rebuilt `dist/opensight-demo.html` (971,011 bytes, ignored build
artifact). `git diff --check` passed.

An additional check in the installed Chromium used only the local single-file
demo. It exercised actual mouse drag and resize (persisted position changed from
x=0/y=0 to x=2/y=2; height changed from 8 to 11), pills, calculated-field modal,
new/renamed sheets, exact draft restoration after reload, and 390px panel collapse.
The mobile document width was exactly 390px with no horizontal overflow, and
switching viewport sizes preserved desktop geometry. There were zero page
exceptions and zero HTTP(S) requests. No AWS calls were made and
`SOLUTION_DESIGN.md` was not edited.

## Sources

The local [API catalog](../../docs/research/api-surface.md),
[real fixture notes](../../fixtures/real-bundle-sample/README.md), and
[sales fixture notes](../../fixtures/renderable-sales/README.md) are the input
authorities. Presentation details were checked against primary documentation:

- [ECharts modular imports and registration](https://echarts.apache.org/handbook/en/basics/import/)
- [ECharts donut radii](https://echarts.apache.org/handbook/en/how-to/chart-types/pie/doughnut/)
- [AWS DonutOptions](https://docs.aws.amazon.com/quicksight/latest/APIReference/API_DonutOptions.html)
  and [ArcOptions](https://docs.aws.amazon.com/quicksight/latest/APIReference/API_ArcOptions.html)
- [AWS BarChartConfiguration](https://docs.aws.amazon.com/quicksight/latest/APIReference/API_BarChartConfiguration.html)
- [AWS KPIFieldWells](https://docs.aws.amazon.com/quicksight/latest/APIReference/API_KPIFieldWells.html)
- [AWS GridLayoutElement](https://docs.aws.amazon.com/quicksight/latest/APIReference/API_GridLayoutElement.html)
- [Vite 8 migration](https://vite.dev/guide/migration) and
  [Rolldown code splitting](https://rolldown.rs/reference/OutputOptions.codeSplitting)
