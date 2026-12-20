<h1><img src="docs/images/brand/opensight-icon.svg" alt="opensight logo" width="36" height="36" align="absmiddle"> opensight</h1>

[![License](https://img.shields.io/badge/License-Apache_2.0-teal.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D24-4d7c0f.svg)](package.json)

**Website: [getopensight.org](https://getopensight.org)**

An open-source BI platform aiming for full QuickSight capability parity and
bidirectional asset compatibility — connect data, prepare datasets, build
analyses and dashboards, and ask questions in natural language. Self-hosted;
no AWS required.

![OpenSight tour: dashboard, Ask O, data preparation, and data sources](docs/images/opensight-tour.gif)

*The offline demo shows a dashboard, Ask O comparing regional sales by month,
the analysis editor, data preparation and data sources.*

## Run it

Requires **Node 24+ and npm**, a local checkout, and free ports **3000** (API)
and **5173** (web). Run both terminals from the repository root, using the default
local configuration (no hosted environment settings or external database needed).

**Terminal 1 — install, build, and start the local API:**

```bash
npm ci
npm run build --workspace @opensight/api
npm start --workspace @opensight/api
```

Wait for `OpenSight API listening on http://127.0.0.1:3000` and leave it running.
The build is required on a fresh checkout; `npm start` does not build the API.

**Terminal 2 — start the web app:**

```bash
npm run dev --workspace @opensight/web
```

Open **[http://127.0.0.1:5173](http://127.0.0.1:5173)**. Leave both terminals
running; stop each with Ctrl+C when finished.

**To test the hosted sign-in screen locally** (email/password + TOTP, real auth
flow, no hosted deployment): run `npm run dev:hosted` from the repository root
instead of the two terminals above. It generates gitignored `.env` dev
credentials, provisions a local dev tenant and admin, and serves the app and API
on one port. See `docs/dev-hosted.md` for the URL and TOTP setup.

On first load, the app checks the API and opens **Local workspace** without
sign-in. **Home**, **Author**, **Analyses** and **Dashboards** start empty.
Choose **Upload or connect data** to begin, or explicitly **Try sample data**
for the labeled synthetic sales dataset. **Remove sample data** returns to the
empty state. To build with your own CSV:

1. Open **Data → Data sources → Upload a file**, choose your CSV (and delimiter
   if needed), then select **Upload to staging**.
2. Select **Prepare this upload** to open **Data preparation**. Review the
   columns and preview rows, make any transformations, then **Save pipeline**.
3. Select **Build a chart**, or open **Analyses → New analysis**, choose your
   prepared dataset, and press **Select**. Choose a Data field in Author to
   create a bar visual. Use **Add visual** to choose another type first.
4. Edits **auto-save after 2 seconds**; wait for **Saved · HH:MM**, or select
   **Save draft** for an explicit checkpoint. Reopen through **Analyses → My
   analyses** in the same browser and origin. Draft definitions stay on this
   device; they are not synced or published and do not preserve uploaded rows.

Uploads stay in a local DuckDB file, are limited to **8 MiB**, survive API
restarts, and expire after **24 hours**. See [local data](docs/local-data.md) for the
workflow and limits, and [local drafts](docs/local-drafts.md) for source recovery.
See [auto-save drafts](docs/auto-save-drafts.md) for save indicators, storage
failure guidance and the recovery notice for work that was never manually saved.

![Create Analysis dataset picker in the local static demo](docs/images/create-analysis.png)

The [dataset picker](docs/issue-59-dataset-picker.md) searches prepared datasets
by name. Topics needs a hosted API with topic support; the static demo offers
its labeled synthetic sample.
After choosing a dataset, [Explore fields](docs/familiar-surface.md) accepts
`[revenue] by [region]` to create a bar chart, or `[revenue]` for a KPI.
Field suggestions are deterministic; unknown or ambiguous names block creation.

If the API is unavailable, the first-run screen offers recovery guidance; an API
without local-data support or authentication instead offers setup and explicit
**Explore sample data**. See the [first-run guide](docs/first-run.md).

The **static demo** is a separate, no-backend preview with public samples:
it cannot upload files or run live queries and is not a deployed server. The
[first-run guide](docs/first-run.md#local-demo-and-development-sign-in) explains
how to build and open it.

## Features

### 📊 Dashboards and analyses

Author on a QuickSight-style canvas: 23 visual types (bar, line, pie/donut,
KPI, table, pivot, radar, sankey, waterfall, insight, scatter, combo, maps and more), parameters and controls,
filter actions, drill-down, themes, and `.qs` bundle import/export round trips.
KPIs support an optional [Trend group and Trend sort](docs/parity-kpi-trend-group-sort.md),
with grouped SUM totals, line/area sparklines and last-group comparisons.
An optional [Target value](docs/parity-kpi-targets.md) adds target text, accessible
progress bars and signed comparison arrows when the imported options request them.

![KPI target, progress bar and trend comparison in the analysis editor](docs/images/kpi-targets.png)

The static demo, and local **Try sample data**, show a sales dashboard using pinned synthetic sample results
(fixed East-region filter; no live query). Choose **Author** to build an analysis,
or **Developer fixture preview** to inspect exported definitions. All existing
modes remain available under their role permissions. See
[sample dashboard and preview semantics](docs/issue-28-gap-notes.md).

![Opt-in sales dashboard rendered from pinned sample results](docs/images/sample-dashboard.png)

Long dashboards and the connector gallery show a keyboard-accessible
[Back to top button](docs/back-to-top.md) after 600px of page scrolling, with
an instant jump when reduced motion is preferred.

Press **Cmd/Ctrl+K** for the [command palette](docs/command-palette.md): search
navigation and available actions, save the current draft, switch NEW LOOK, jump
between analysis sheets, or open Q&A. Use arrows, Enter, and Esc from the keyboard.

![Command palette with navigation and current analysis actions](docs/images/command-palette.png)

The Author menus expose File, Edit, Data, Insert, Sheets and Objects actions.
**Search** and **Cmd/Ctrl+F** open the same command palette; unavailable menu
actions explain their limits on focus or hover. Publish remains an honest
hosted-service notice. File also supports device-local **Favorites**, **Save as
Analysis** to open an independent copy, **Print**, and **Export to PDF** through
the browser’s Save as PDF destination. Print/PDF capture the current sheet and
visible table rows. Share explains why it needs a saved hosted analysis and
sharing integration. See [File menu semantics](docs/issue-65-file-menu.md) and
[other menu behavior and limitations](docs/issue-60-menu-bar-parity.md).

![File menu in the local static demo](docs/images/file-menu.png)

Edit supports **Undo/Redo** for field assignments, visual add/remove, properties
and other authoring changes, with 50 commands per editor session. Use
**Cmd/Ctrl+Z**, **Cmd/Ctrl+Shift+Z**, or **Ctrl+Y**. **Analysis Settings** edits the
name, description and analysis theme as one undoable change. Settings persist
on this device and round-trip in definition exports. Locale/date defaults and
hosted sharing remain individually unavailable with explanations. See
[Edit menu semantics](docs/issue-66-edit-menu.md).

![Edit menu with working Undo and Analysis Settings](docs/images/edit-menu.png)

![Analysis Settings in the local static demo](docs/images/analysis-settings.png)

Insert adds **text boxes** and **images** to the sheet canvas. Text boxes edit
in place with font size, bold, italic, underline, color and alignment; images
are embedded from this device (up to 4 MiB per image, no upload or hosted
service) with a description, opacity and aspect-ratio options. Both move,
resize, undo and round-trip in definition exports. Text hyperlinks,
parameters-in-text and remote image URLs stay unavailable with explanations.
See [text and image objects](docs/issue-67-gap-notes.md).

![Text box and embedded image on the authoring canvas](docs/images/text-image-objects.png)

![Authoring canvas with assigned fields and the Ask a question trigger in the toolbar](docs/images/author.png)

Author quietly auto-saves local edits and restores them on reload. The recovery
notice offers **Save draft** to checkpoint restored work or **Dismiss** to keep
the content and clear the notice.

![Auto-saved work restored with a saved indicator and recovery notice](docs/images/auto-save.png)

Field wells stay visible before a visual is selected. Fresh bar and pie visuals
show **GROUP/COLOR**, **VALUE**, and **SMALL MULTIPLES**. Drag fields, use the
pickers, or select a well and click a Data field. Empty VALUE wells show
“Add a measure”; assigned pills show their field types. Small multiples render
on bar, percentage bar, line, area, combo and pie visuals. Multiples Options can
sort panels by the facet field, limit displayed panels and group remaining facets
as Other; the sort, limit and field round-trip through editable exports. See [field wells](docs/field-wells.md).

![Empty Author visual with GROUP/COLOR, VALUE and SMALL MULTIPLES field wells](docs/images/author-empty.png)

Removing the dataset in **Data → Manage data** keeps the analysis definition
and shows empty Data/Visuals panels until data is chosen again. Removal saves
with the draft and supports Undo/Redo; available sample data stays unselected.

![Author after dataset removal, with empty panels and an Add data affordance](docs/images/author-no-dataset.png)

The Properties dock groups card title/style/layout, Multiples Options,
Group/Color, Legend and Data labels. Existing title, display-name, legend and
label settings work; unsupported controls are disabled with visible reasons.
Bar, percentage bar, line, area and combo charts also expose a category count
and optional Other bucket; pie retains its slice-limit controls.
See [properties controls and limits](docs/properties-panels.md).

![Group/Color properties with a category limit and optional Other bucket](docs/images/properties-panels.png)

Radar uses Category axes, an optional Color split, and one or more Values
measures. Nulls remain gaps; unsupported native options appear in the import
report. See [radar semantics and limits](docs/radar-chart.md).

![Radar preview with revenue by month and region](docs/images/radar.png)

Sankey connects Source and Destination dimensions using one Weight measure.
Equal values share nodes and duplicate links are summed; unsupported graph
shapes and native options fail closed. See [Sankey semantics and limits](docs/sankey-diagram.md).

![Sankey preview with revenue flowing from region to category](docs/images/sankey.png)

Waterfall accumulates signed Values from zero in category order, with green
increases, red decreases and a blue final Total. Categories and Values each
accept one field; breakdowns and unsupported native options fail closed.
See [Waterfall semantics and limits](docs/waterfall-chart.md).

![Waterfall preview with synthetic positive and negative revenue adjustments](docs/images/waterfall.png)

Insight writes rule-based narratives from your aggregated data: totals, contributor
shares, ranked categories, date-period changes, statistical forecasts and optional
measure comparisons. Forecasts require a date dimension and report a projected
value with a prediction interval; short histories show an unavailable message.
Statistical anomalies use median/MAD detection. [Custom narrative templates](docs/insight-custom-narratives.md)
can insert computation results and bound measure totals with number/date formats;
unsupported expressions and unresolved references fail with named errors.
See [Insight semantics and limits](docs/insight-visual.md).

![Insight narrative showing revenue totals and category contributors](docs/images/insight.png)

![Custom Insight narrative with formatted revenue placeholders](docs/images/insight-custom-narrative.png)

Pivot row groups expand and collapse with +/−, Enter or Space. Enabled subtotals
stay visible, and group state survives draft saves and bundle round trips.
Works in the offline demo. See [pivot row groups](docs/pivot-row-groups.md).
Tables and pivots keep the header row and first label column visible while
scrolling in dashboard and Author previews, including the offline demo.

![Pivot with the East row group collapsed and its subtotal visible](docs/images/pivot.png)

### 🛠️ Visual data preparation

The **Data** page lists your datasets and data sources — creating a dataset or
editing one opens the preparation canvas: select fields, add calculated columns,
change types, rename, filter — and combine sources with join/append steps. Branch
from an earlier step, choose the output, and preview each path against a local or
hosted API.

The Preview grid includes row numbers and typed headers. Add a formula column,
filter a column, or rename it through the existing validated prep steps.
Formula columns use the calculated-field language; cell values are read-only.

![Data landing page with datasets, topics, data sources, and metrics tabs](docs/images/data-landing.png)

Governed metrics are shared, versioned definitions on one dataset. Editors can
save drafts; dataset owners and administrators publish them. Analyses, dashboards
and Ask O use the latest published expression, aggregation and format. Open a
dataset's **Metrics** tab to define a metric or inspect its history. See
[governed metrics](docs/governed-metrics.md) for permissions and join safety.

Published metrics offer **Subscribe** for a weekly or daily email digest in a
hosted workspace. Digests compare completed periods, show the largest dimension
changes, and link back to a fresh preview with unsubscribe controls. Each send
uses the subscriber's current data permissions. Shared email lists await a
recipient-resolution decision; see [metric digests](docs/metric-digests.md).

![Metric digest preview from a real local hosted API using synthetic regional sales](docs/images/metric-digest-preview.png)

Local/organization **Notebooks** combine SQL, markdown and visuals, then publish
as parameterized apps that run under each viewer's permissions. Saved results
are private dataset snapshots with visible as-of times. Hosted notebooks,
scheduled refresh and dashboard consumption of snapshots remain follow-ons.
See [notebook semantics and API](docs/notebooks.md).

![Notebook run view using the real local API and synthetic sales](docs/images/notebooks.png)

Saved dataset calculations can be **promoted** into that same draft form. The
original calculation remains unchanged, and provenance records its source.

![Calculation promotion into the governed metric form using a real local API and synthetic team sales](docs/images/governed-metric-form.png)

Prep **Window** steps add ranks, running/moving calculations, lag/lead and
buckets through structured controls or a bounded advanced expression. A
**Keep first/latest row per group** recipe adds row numbering and its filter;
Append can optionally remove full-row duplicates. See the
[configuration and ordering rules](docs/data-prep.md#window-configuration-278).

Prep joins suggest matching column names and types for explicit confirmation.
The four join types use a labeled Venn picker, and each step exposes read-only
compiler SQL or its named error. See [join suggestions and step SQL](docs/data-prep.md#join-suggestions-and-step-sql-279).

![Join configuration and per-step SQL on the data preparation canvas](docs/images/data-prep.png)

Saved prep recipes can be proposed as **shared templates**. Owners/admins review
and publish them; editors start new datasets by binding their own inputs. The
steps are copied and stay independently editable. See [recipe templates](docs/data-prep.md#shared-recipe-templates-160).

![Recipe template awaiting owner approval, captured with a local API and synthetic data](docs/images/recipe-template-review.png)

The serverless adapter supports **8 MiB direct file uploads** with an explicit
expiry and durable ingestion status. Status checks stop on hidden pages and after
a bounded wait; accepted ingestion continues if you close the page. This requires
the configured hosted runtime and is unavailable in the static demo.

![Synthetic hosted upload showing its explicit expiry and queued ingestion](docs/images/durable-upload.png)

Hosted app reloads silently restore a valid sign-in from an HttpOnly refresh
cookie. In the serverless profile, new visitors see the sign-in form and the
workspace wakes when they submit it. Returning visitors with a session hint
see the loading shell while the workspace wakes and restores their session.
[Session restore details](docs/issue-282-session-restore.md)
Idle embedded views hide their data after 45 seconds and offer **Connect** to
check access and reload.

![Hosted workspace loading its session after sign-in](docs/images/workspace-connect.png)

![Synthetic embedded view with data hidden until reconnect](docs/images/embed-idle.png)

### ⚡ Blaze cached datasets

Cache prepared datasets in the self-hosted API with manual or scheduled refresh,
bounded memory, visible refresh times and explicit failures. Cross-source joins,
pivot, unpivot, append and aggregate on the output path require Blaze; simple
single-source pipelines can use direct query. The static demo keeps these hosted controls disabled.
See [Blaze configuration and limits](docs/blaze.md).

![Blaze refresh controls and cached output from a local API using synthetic data](docs/images/blaze.png)

### 🔌 Data source connectors

Start with CSV/TSV/JSON/Excel file uploads into DuckDB staging, then prepare
your data and build a chart. The **Create data source** dialog lists only
connectors OpenSight can actually use. PostgreSQL, MySQL, MariaDB and manual
Redshift use operator-provisioned hosted sources. Database selection requires
an available source of the matching connector. See the
[MySQL and MariaDB configuration and verification limits](docs/connector-mysql.md)
and [manual Redshift configuration and verification limits](docs/connector-redshift.md).
The static demo shows the connector tiles with uploads disabled.

![Create data source dialog with the connector tile grid](docs/images/data-sources.png)

The local stack accepts files without hosted authentication. Upload a CSV,
prepare its columns, save the pipeline and select **Build a chart**. See
[local data](docs/local-data.md) for size limits and expiry.

![Live chart from a locally uploaded and prepared CSV](docs/images/local-data.png)

### 💬 Ask O

A shared right-side panel opens from **Ask a question** in Home and Author.
The panel names the defined fields, matched metadata synonyms and any unmatched
question terms. Editable aggregation, grouping, filter, Top N, date granularity
and visual steps rerun the ordinary preview before adding a visual. See
[grounded Ask O](docs/grounded-ask-o.md) for the bounded grammar and constraints.
The panel contains the interpreted question, chart preview and alternatives;
Author also offers **ADD TO ANALYSIS**. Escape or Close returns focus to the
trigger. A local deterministic
interpreter queries the active dataset in the local workspace, including prepared
CSV uploads. The static demo answers using synthetic rows. Hosted workspaces
support deployment-managed Bedrock with monthly credits, or an administrator's
own OpenAI, Anthropic or allowlisted compatible provider. Generative answers are
gated by role and grounded in the caller's authorized dataset. When credits run
out, the standard interpreter remains available. See
[hosted Ask O configuration](docs/issue-190-hosted-generative.md).

For a grouped sum such as “sum revenue by region”, choose two members and select
**How far ahead?** to subtract the second total from the first. **View rows**
shows the values behind the answer. If a date field is available,
**Show the gap by month** checks the monthly sums against both totals and the
overall difference. [See how follow-ups work](docs/issue-484-gap-notes.md).

Authors with Generative mode enabled can **Build a dashboard** of up to eight
tiles, review them on a proposed sheet, and commit them in one undoable edit.
Select a stamped O tile to propose a conversational revision, then replace it
while keeping its formatting and custom title. Managed credits charge when
tiles or revision proposals are delivered, including proposals later discarded.
Hand-built and older unstamped tiles use the normal editors.

![Proposed Ask O sheet with four rendered tiles and six credits remaining, using local hosted synthetic data and the test-only provider](docs/images/ask-o-dashboard-plan.png)

![Conversational tile revision with a live proposal, Was/Now reading, and highlighted target, using the same local hosted fixture](docs/images/ask-o-tile-revision.png)

![Ask O in Author with field grounding, editable steps and a synthetic sales preview](docs/images/q-side-panel.png)

Ask O also guides QuickSight migrations with customer-run extractor commands and
an import checklist grouped by construct kind. Each fix requires review and
confirmation in the normal editor. See the [migration guide](docs/migration-extractor.md).

![Deterministic QuickSight migration guidance in the local static demo](docs/images/migration-guide.png)

![O answer querying a locally uploaded CSV: North 6 and South 3](docs/images/o-answer.png)

![Ask O compares East and West on a local test dashboard. The monthly differences total 10,330 and nine of ten test credits remain.](docs/images/ask-o-managed.png)

### 👥 Built for teams

Five roles (administrator, author, author_ai, reader, reader_ai), single-use
invitations, row/column security with namespaces, folders, asset sharing, an
embedding SDK with signed URLs, scheduled refreshes, and dashboard reports.

Hosted workspace administrators invite teammates by email, share single-use
invitations, and revoke pending invitations. They can also check each member’s
[last activity](docs/h2-tenant-sessions.md#member-activity-503) before reclaiming
seats. Operators handle removal because schedules must be transferred or stopped. See
[tenant invitations](docs/issue-150-tenant-invitations.md).

![Users and invitations showing last activity for two synthetic members on a local hosted API](docs/images/users-invitations.png)

Optional [usage tracking](docs/usage-tracking.md) keeps a tenant event log and
forwards allowlisted events to PostHog. Self-hosted installs default to off;
administrators can disable collection in AI provider settings. Events contain
no customer content or person identifiers.

![Administrator usage tracking off switch, captured against a local synthetic API](docs/images/analytics-settings.png)

### Ideas with human review

Hosted members can privately suggest improvements from **Ideas** in the navigation
or the Data empty states, then follow Received, Under review, Accepted, Declined
(with a reason), and Shipped (with a reference) statuses. Operators review the
queue; nothing is built automatically. Local and self-hosted installations use
GitHub issues. See [Ideas](docs/ideas.md) for the privacy model and operator flow.

![Private Ideas form and status list, captured against a local hosted API with synthetic suggestions](docs/images/ideas.png)

### 🖼️ Embed appearance preview

Tenant administrators can configure exact parent origins, bounded lifetimes and
safe appearance tokens within operator policy. An offline preview covers loading,
empty, permission-error and expiry states with sample branding. Hosted sessions
now support registered dashboard/visual/Q/authoring experiences and anonymous
tag-scoped embeds, with single-use bootstrap URLs and a cookie-free SDK. Custom
domains remain separate, and the signed-URL SDK keeps its v1 behavior. See
[embedding configuration](docs/embedding-config.md) and
[session contracts and limits](docs/embed-sessions.md).

Live dashboard and visual embeds offer filters and typed parameter controls when
enabled by the tenant. Apply re-plans with the viewer's RLS/CLS. Reset all restores
saved defaults. Readers can [bookmark applied selections](docs/embed-sessions.md#durable-reader-bookmarks-505)
and reopen them in later sessions for the same dashboard or visual. Both control
types remain disabled by default.

![Registered hosted embed using synthetic viewer-filtered data](docs/images/embed-session.png)

Registered full-app embeds load the real application at a permitted dashboard,
catalog, editor, preparation or configured Ask O route. Navigation stays in the
frame, and authors can save repeatedly without restarting the session. The four
fixed experiences remain available. A tenant can set a ceiling for its embeds,
then a host can hide authoring in its customer portal and show it in an internal
tool for the same authorized member. See the [surface declaration and SDK example](docs/embed-sessions.md#per-embed-surface-control-337).

![Full-app embedded editor after two saves, using synthetic live data](docs/images/embed-full-app.png)

The separate [offline appearance preview](docs/images/embed-preview.png) shows
loading, empty, permission-error and expiry states. Tenant design tokens can
set colors, a chart palette seed, typography, corner radius and density.
See the Cedar preview in [light](docs/images/embed-tokens-light.png) and
[dark](docs/images/embed-tokens-dark.png) host contexts.

### Tenant schedules and delivery

Hosted refresh, report and alert jobs have durable occurrence and delivery
histories. Reports render with each recipient's current data permissions.
Removing an owner requires the operator to transfer or stop their schedules;
unfinished work is cancelled. One scheduler runs initially, with at-least-once
delivery and dedupe keys. See [tenant automation](docs/tenant-automation.md).

![Hosted jobs UI with synthetic documentation data](docs/images/tenant-jobs.png)

![Operator transfer-or-stop choice using synthetic users](docs/images/job-owner-removal.png)

### Headless v1, SDKs, MCP and CLI

The headless REST API has TypeScript and Python SDKs, an `opensight` CLI,
and an MCP server with 60 generated tools. The CLI uses resource commands
such as `opensight dataset list` and defaults to JSON output.

Hosted MCP connects at `/api/mcp` using dynamic public-client OAuth, PKCE
and in-app consent. Members choose read/write scopes and act with their own
workspace permissions; Account → MCP connections provides immediate revoke.
Stdio and CLI retain their operator-configured refresh exchange. See the
[hosted connection and deployment guide](docs/connectable-mcp.md),
[SDK contracts](docs/headless-v1-sdk.md), [stdio MCP setup](docs/headless-v1-mcp.md)
and [CLI command and output contracts](docs/headless-v1-cli.md).

![Hosted MCP consent using a synthetic member and workspace](docs/images/mcp-consent.png)

## Contributor quickstart

For development and verification, use Node 24+ and npm. From the repository root:

```bash
npm ci
npm run build
npm test
```

To use the app, follow [Run it](#run-it) above. An API without local-data support
or authentication shows this first-run setup screen; it is not the default local
workspace:

![OpenSight first run with authentication setup and a public sample demo](docs/images/first-run.png)

Parse a real QuickSight export. npm runs this script inside
`packages/bundle-parser`, so the input path is relative to that workspace:

```bash
npm run summarize --workspace @opensight/bundle-parser -- ../../fixtures/real-bundle-sample/TotalDeathByCountry.sanitized.qs
```

The expected [archive summary](fixtures/real-bundle-sample/summary.json) is checked
by tests, alongside the synthetic sample's
[CLI output](fixtures/sample-sales-analysis.summary.txt) and
[JSON summary](fixtures/sample-sales-analysis.summary.json).
The suite includes malformed-input regressions, public-entry
typechecking, local SQL data-oracle checks, generated DuckDB query/result
comparisons, and fail-closed execution checks for unsupported features and
protected/unresolved datasets.

After building, workspace consumers can import the public API:

```ts
import { loadQsBundle, summarizeQsBundle } from '@opensight/bundle-parser';
const inventory = summarizeQsBundle(await loadQsBundle('fixtures/real-bundle-sample/TotalDeathByCountry.sanitized.qs'));
```

`loadBundle` remains a historical alias for `loadSyntheticAnalysis`. Validation
errors include JSON paths and, for archive members, their ZIP path. Unknown
properties are retained; inventory success does not imply full schema validity
or execution support. Synthetic summary titles retain their `plain`/`rich`
format; rich markup is raw text and must not be inserted directly into HTML.

## Layout

```
packages/bundle-parser  Observed .qs archive import + synthetic JSON inventory
packages/api            Local definition and dataset-query API
packages/web            React renderer + authoring and bundle round trips
packages/query-engine   Typed synthetic planner + local DuckDB CSV executor
packages/mcp-server     Shared MCP tools for stdio and hosted Streamable HTTP
packages/headless-sdk   TypeScript client for the headless v1 API
packages/headless-sdk-python Python client for the headless v1 API
packages/cli            Generated resource commands over the TypeScript SDK
docs/research           Observed format and API contract research
fixtures                Sanitized real export + synthetic regression specifications
conformance             Controls-to-query integration; source fidelity planned
```

## Documentation

**Start here:** [SOLUTION_DESIGN.md](SOLUTION_DESIGN.md) records the vision,
architecture, decisions and phased plan. Feature guides live in
[docs/](docs/): [bundle round trips](docs/bundle-roundtrip.md),
[interactive controls](docs/parameters-controls.md),
[visuals and themes](docs/phase2d-visuals-themes.md),
[scheduled refresh, reports and alerts](docs/scheduled-refresh-reports-alerts.md),
[tenant job ownership and delivery](docs/tenant-automation.md),
[security and namespaces](docs/security-namespaces.md),
[folders, sharing and embedding](docs/folders-sharing-embedding.md),
[tenant embed configuration and appearance](docs/embedding-config.md),
[hosted embed sessions](docs/embed-sessions.md),
[data preparation](docs/data-prep.md), and the
[connector gallery](docs/connector-gallery.md). The hosted metadata foundation and
offline migration runbook are in [H1 tenant metadata](docs/h1-tenant-metadata.md);
hosted HTTP/session composition follows in H2.

## Contributing

Spec-first: propose the change against `SOLUTION_DESIGN.md`, build it on a
branch with checkpoint commits, verify the full suite (`npm test`), and keep
the README visuals fresh — every user-facing change refreshes the tour GIF
and screenshots above (see `AGENTS.md` §4).

## License

[Apache 2.0](LICENSE). Dependencies are MIT/Apache-2.0 only.
