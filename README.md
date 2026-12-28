<h1 align="center"><img src="docs/images/brand/opensight-icon.svg" alt="" width="40" height="40" align="absmiddle"> opensight</h1>

<p align="center"><strong>Open data. Clearer insights. Greater impact.</strong></p>

**OpenSight** is an open-source business intelligence platform for teams that
want to run their own BI and keep their dashboards in QuickSight format.
It's free to self-host under [Apache-2.0](LICENSE), with no AWS account required.

**From question to dashboard.** Ask the AI Assistant a question in plain English
and check the numbers behind the answer. With AI enabled in a hosted workspace,
it can draft a dashboard for you to edit.

[Try the demo](https://getopensight.org/demo/) · [Self-host](#self-host) ·
[Hosted workspace](#hosted-workspace) · [Embedding and MCP](#embedding-and-mcp) ·
[Documentation](#documentation) · [getopensight.org](https://getopensight.org)

![OpenSight tour of the sales dashboard, the AI Assistant, data preparation and the data source picker](docs/images/opensight-tour.gif)

*The offline demo uses synthetic sales data.
[Try “revenue by region”](https://getopensight.org/demo/#/sample/tour-orders)
on the Orders sample and press **Ask**. The query runs in your browser without AI.*

## Feature highlights

<table>
<tr>
<td width="62%">

### AI Assistant

Which region led in revenue? The AI Assistant shows the chart, [the fields it used](docs/grounded-ask-o.md)
and how confident it is. Open **View data** to check the totals. In the
sample orders, East leads with $44,000.

</td>
<td align="center">
<img src="docs/images/tour-orders.png" width="240" alt="AI Assistant chart and totals for four regions, with East ahead of West">
</td>
</tr>
<tr>
<td>

### Governed metrics

[Define revenue once](docs/governed-metrics.md) for the analyses, dashboards
and AI Assistant answers that use that metric. If a join could double-count a
measure, OpenSight stops with a named error.

</td>
<td align="center">
<img src="docs/images/governed-metric-form.png" width="300" alt="Promoting a calculation to a metric with a formula, aggregation and number format">
</td>
</tr>
<tr>
<td>

### Visual data prep

Select fields, add calculations and join sources on a [visual canvas](docs/data-prep.md).
Branch the pipeline, pivot or aggregate the rows, then save it and build
charts from the result.

</td>
<td align="center">
<img src="docs/images/data-prep.png" width="160" alt="A pipeline joining a calendar to regional sales dates, with the join settings open">
</td>
</tr>
<tr>
<td>

### Embedding SDK

Put a dashboard, a single visual, the AI Assistant or the authoring console inside your
app. Use signed URLs and choose which domains can host
[embedded sessions](docs/embed-sessions.md).

</td>
<td align="center">
<img src="docs/images/embed-preview.png" width="300" alt="Branded embed preview showing loading, empty, permission error and expiry states">
</td>
</tr>
<tr>
<td>

### Blaze in-memory engine

Save a data prep pipeline and [refresh Blaze](docs/blaze.md). Queries can
then read the prepared data from memory without a separate cache server
or cloud account.

</td>
<td align="center">
<img src="docs/images/blaze.png" width="300" alt="Blaze refresh settings and three cached rows from the regional orders dataset">
</td>
</tr>
<tr>
<td>

### Speaks QuickSight

OpenSight reads and writes [QuickSight analysis and dashboard definitions](docs/migrating-from-quicksight.md).
Unedited bundles keep their structure. Edited bundles include the original
resource in `opensightRoundTrip`. Re-importing edited bundles into AWS
QuickSight is untested.

</td>
<td align="center">
<img src="docs/images/imported-pie.png" width="240" alt="Analysis editor with a QuickSight bundle imported and a pie chart using sample sales data">
</td>
</tr>
<tr>
<td>

### Built for agents, too

Connect your AI to the [MCP server](docs/connectable-mcp.md) with 60 tools,
or use the API, SDK or CLI. Agents can build dashboards, run analyses and
check numbers under the same permissions as the app. OpenSight records
their actions.

</td>
<td align="center">
<img src="docs/images/mcp-connections.png" width="300" alt="MCP connections showing an agent’s read and query access and the option to revoke it">
</td>
</tr>
</table>

## Get started

### Self-host

With Node 24+ and npm installed, clone the repository.

```bash
git clone https://github.com/tomesposito/opensight.git
cd opensight
```

Follow [Run it](#run-it) to start the API and web app in two terminals.
[Upload a CSV](docs/local-data.md) or choose **Try sample data** to explore
the synthetic sales dataset.

### Hosted workspace

[Sign in at app.getopensight.org](https://app.getopensight.org) if you already
have a workspace. Otherwise, [request hosted access](https://getopensight.org/#request-access).
Workspaces open in small batches. When yours is ready, use the link in your
[invitation email](docs/issue-152-browser-enrollment.md) to finish setup.

### Embedding and MCP

- **Embed a dashboard** using the [local sandbox](docs/embedding-config.md#interactive-embed-sandbox-491)
  with a hosted-mode API. For your own app, allow its origin, issue a signed
  URL from your backend and [mount the dashboard with the SDK](docs/embed-sessions.md#browser-and-sdk-transport).
- **Connect an agent** by adding `https://app.getopensight.org/api/mcp` to
  your MCP client. Sign in, choose a workspace and [approve the permissions](docs/connectable-mcp.md#connect)
  you want the agent to use.

## Run it

Use **[Node 24+](package.json) and npm** with ports **3000** (API) and
**5173** (web) free. Open two terminals at the repository root. The default
local configuration needs no hosted settings or external database.

**Terminal 1 — Install, build and start the local API**

```bash
npm ci
npm run build --workspace @opensight/api
npm start --workspace @opensight/api
```

Wait for `OpenSight API listening on http://127.0.0.1:3000` and leave it running.
Build the API on a fresh checkout. The start command skips the build.

**Terminal 2 — Start the web app**

```bash
npm run dev --workspace @opensight/web
```

Open **[http://127.0.0.1:5173](http://127.0.0.1:5173)**. Leave both terminals
running. Stop each with Ctrl+C when finished.

### Local workflow

On first load, the app checks the API and opens **Local workspace** without
sign-in. **Home**, **Author**, **Analyses** and **Dashboards** start empty.
Choose **Try sample data** for the labeled synthetic sales dataset.
**Remove sample data** returns to the empty state. To build a chart from
your own CSV, choose **Upload or connect data**.

1. Open **Data → Data sources → Upload a file**, choose your CSV (and delimiter
   if needed), then select **Upload to staging**.
2. Select **Prepare this upload** to open **Data preparation**. Review the
   columns and preview rows, make any transformations, then **Save pipeline**.
3. Select **Build a chart**, or open **Analyses → New analysis**, choose your
   prepared dataset, and press **Select**. Choose a Data field in Author to
   create a bar visual. Use **Add visual** to choose another type first.
4. Edits **auto-save after 2 seconds**. Wait for **Saved · HH:MM**, or select
   **Save draft** for an explicit checkpoint. Reopen through **Analyses → My
   analyses** in the same browser and origin. Drafts stay on this device
   without syncing or publishing. They exclude uploaded rows.

Uploads stay in a local DuckDB file, are limited to **8 MiB**, survive API
restarts, and expire after **24 hours**. See [local data](docs/local-data.md) for the
workflow and limits, and [local drafts](docs/local-drafts.md) for source recovery.
See [auto-save drafts](docs/auto-save-drafts.md) for save indicators, storage
failure guidance and the recovery notice for work that was never manually saved.

The [dataset picker](docs/issue-59-dataset-picker.md) searches prepared datasets
by name. **Topics** requires a hosted API with topic support. The static demo
offers its labeled synthetic sample. After choosing a dataset,
[Explore fields](docs/familiar-surface.md) accepts
`[revenue] by [region]` to create a bar chart, or `[revenue]` for a KPI.
Field suggestions are deterministic. Unknown or ambiguous names block creation.

![Create Analysis dataset picker in the local static demo](docs/images/create-analysis.png)

<details>
<summary><strong>First-run troubleshooting, static demo and local sign-in testing</strong></summary>

If the API is unavailable, the first-run screen offers recovery guidance.
An API with neither local data nor authentication offers setup and
**Explore sample data**. See the [first-run guide](docs/first-run.md).

![OpenSight first run with authentication setup and a public sample demo](docs/images/first-run.png)

The **static demo** runs in your browser on public samples. It has no backend
for uploads or live queries. The [demo instructions](docs/first-run.md#local-demo-and-development-sign-in)
explain how to build and open it.

To test **hosted sign-in locally** with email, password and TOTP, run
`npm run dev:hosted` from the repository root in place of the two terminals
above. It generates development credentials in a gitignored `.env` file,
provisions a local tenant and admin, and serves the app and API on one port.
See [local hosted-mode development](docs/dev-hosted.md) for the URL and TOTP setup.

</details>

## Features in detail

Expand a topic for instructions, screenshots and limits.

### Analysis and dashboards

<details>
<summary><strong>AI Assistant questions, follow-ups and dashboard drafts</strong></summary>

A shared right-side panel opens from **Ask a question** in Home and Author.
The panel names the defined fields, matched metadata synonyms and any unmatched
question terms. Editable aggregation, grouping, filter, Top N, date granularity
and visual steps rerun the ordinary preview before adding a visual. See
[AI Assistant grounding](docs/grounded-ask-o.md) for the bounded grammar and constraints.
Review the interpreted question, chart preview and alternatives in the panel.
In Author, choose **ADD TO ANALYSIS** to keep the chart. Escape or Close
returns focus to the trigger.

A deterministic interpreter queries the active dataset in the local workspace,
including prepared CSV uploads. The static demo answers using synthetic rows. Hosted workspaces
support deployment-managed Bedrock with monthly credits, or an administrator's
own OpenAI, Anthropic or allowlisted compatible provider. Generative answers are
gated by role and grounded in the caller's authorized dataset. When credits run
out, the standard interpreter remains available. See
[hosted AI Assistant configuration](docs/issue-190-hosted-generative.md).

![AI Assistant in Author with field grounding, editable steps and a synthetic sales preview](docs/images/q-side-panel.png)

![AI Assistant querying a locally uploaded CSV with totals of 6 for North and 3 for South](docs/images/o-answer.png)

For a grouped sum such as “sum revenue by region”, choose two members and select
**How far ahead?** to subtract the second total from the first. **View rows**
shows the values behind the answer. If a date field is available,
**Show the gap by month** checks the monthly sums against both totals and the
overall difference. [See how follow-ups work](docs/issue-484-gap-notes.md).

![The AI Assistant compares East and West on a local test dashboard. The monthly differences total 10,330 and nine of ten test credits remain.](docs/images/ask-o-managed.png)

Authors with Generative mode enabled can **Build a dashboard** of up to eight
tiles, review them on a proposed sheet, and commit them in one undoable edit.
Select a stamped AI Assistant tile to propose a conversational revision, then replace it
while keeping its formatting and custom title. Managed credits charge when
tiles or revision proposals are delivered, including proposals later discarded.
Hand-built and older unstamped tiles use the normal editors.

![Proposed AI Assistant sheet with four rendered tiles and six credits remaining, using local hosted synthetic data and the test-only provider](docs/images/ask-o-dashboard-plan.png)

![Conversational tile revision with a live proposal, Was/Now reading, and highlighted target, using the same local hosted fixture](docs/images/ask-o-tile-revision.png)

The AI Assistant also guides QuickSight migrations with customer-run extractor commands and
an import checklist grouped by construct kind. Each fix requires review and
confirmation in the normal editor. See the [migration guide](docs/migration-extractor.md).

![Deterministic QuickSight migration guidance in the local static demo](docs/images/migration-guide.png)

</details>

<details>
<summary><strong>Dashboards, KPIs and sample data</strong></summary>

The QuickSight-style canvas supports 23 visual types, including bar, line,
pie/donut, KPI, table, pivot, radar, Sankey, waterfall, insight, scatter,
combo and maps. Add parameters and controls, filter actions, drill-downs
and themes, or import and export `.qs` bundles.

KPIs support an optional [Trend group and Trend sort](docs/parity-kpi-trend-group-sort.md),
with grouped SUM totals, line/area sparklines and last-group comparisons.
An optional [Target value](docs/parity-kpi-targets.md) adds target text, accessible
progress bars and signed comparison arrows when the imported options request them.

![KPI target, progress bar and trend comparison in the analysis editor](docs/images/kpi-targets.png)

The static demo and local **Try sample data** show a sales dashboard with
fixed synthetic results for the East region. Opening it runs no live query.
Choose **Author** to build an analysis or **Developer fixture preview** to
inspect exported definitions. Your role determines which modes you can use. See
[sample dashboard and preview semantics](docs/issue-28-gap-notes.md).

![Opt-in sales dashboard rendered from pinned sample results](docs/images/sample-dashboard.png)

Long dashboards and the connector gallery show a keyboard-accessible
[Back to top button](docs/back-to-top.md) after 600px of page scrolling, with
an instant jump when reduced motion is preferred.

</details>

<details>
<summary><strong>Editor menus, shortcuts and sheet objects</strong></summary>

Press **Cmd/Ctrl+K** to open the [command palette](docs/command-palette.md).
Search navigation and available actions, save the current draft, switch NEW LOOK,
jump between analysis sheets or open the AI Assistant. Use the arrow keys, Enter and Esc.

![Command palette with navigation and current analysis actions](docs/images/command-palette.png)

The Author menus expose File, Edit, Data, Insert, Sheets and Objects actions.
**Search** and **Cmd/Ctrl+F** open the same command palette. Unavailable menu
actions explain their limits on focus or hover. [Publish](docs/issue-151-editor-publish.md)
requires a hosted workspace. File also supports device-local **Favorites**, **Save as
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
in place with font size, bold, italic, underline, color and alignment. Images
are embedded from this device (up to 4 MiB per image, no upload or hosted
service) with a description, opacity and aspect-ratio options. Both move,
resize, undo and round-trip in definition exports. Text hyperlinks,
parameters-in-text and remote image URLs stay unavailable with explanations.
See [text and image objects](docs/issue-67-gap-notes.md).

![Text box and embedded image on the authoring canvas](docs/images/text-image-objects.png)

![Authoring canvas with assigned fields and the Ask a question trigger in the toolbar](docs/images/author.png)

</details>

<details>
<summary><strong>Draft recovery, field wells and visual properties</strong></summary>

Author quietly auto-saves local edits and restores them on reload. The recovery
notice offers **Save draft** to checkpoint restored work or **Dismiss** to keep
the content and clear the notice.

![Auto-saved work restored with a saved indicator and recovery notice](docs/images/auto-save.png)

Field wells stay visible before a visual is selected. Fresh bar and pie visuals
show **GROUP/COLOR**, **VALUE**, and **SMALL MULTIPLES**. Drag fields, use the
pickers, or select a well and click a Data field. Empty VALUE wells show
“Add a measure” and assigned pills show their field types. Small multiples render
on bar, percentage bar, line, area, combo and pie visuals. Multiples Options can
sort panels by the facet field, limit displayed panels and group remaining facets
as Other. Editable exports preserve the sort, limit and field. See [field wells](docs/field-wells.md).

![Empty Author visual with GROUP/COLOR, VALUE and SMALL MULTIPLES field wells](docs/images/author-empty.png)

Removing the dataset in **Data → Manage data** keeps the analysis definition
and shows empty Data/Visuals panels until data is chosen again. Removal saves
with the draft and supports Undo/Redo. Available sample data stays unselected.

![Author after dataset removal, with empty panels and an Add data affordance](docs/images/author-no-dataset.png)

The Properties dock groups card title/style/layout, Multiples Options,
Group/Color, Legend and Data labels. Existing title, display-name, legend and
label settings work. Disabled controls explain which options are unavailable.
Bar, percentage bar, line, area and combo charts also expose a category count
and optional Other bucket. Pie charts have slice-limit controls.
See [properties controls and limits](docs/properties-panels.md).

![Group/Color properties with a category limit and optional Other bucket](docs/images/properties-panels.png)

</details>

<details>
<summary><strong>Radar, Sankey, Waterfall, Insight and pivot tables</strong></summary>

Radar uses Category axes, an optional Color split, and one or more Values
measures. Nulls remain gaps. Unsupported native options appear in the import
report. See [radar semantics and limits](docs/radar-chart.md).

![Radar preview with revenue by month and region](docs/images/radar.png)

Sankey connects Source and Destination dimensions using one Weight measure.
Equal values share nodes and duplicate links are summed. Unsupported graph
shapes and native options fail closed. See [Sankey semantics and limits](docs/sankey-diagram.md).

![Sankey preview with revenue flowing from region to category](docs/images/sankey.png)

Waterfall accumulates signed Values from zero in category order, with green
increases, red decreases and a blue final Total. Categories and Values each
accept one field. Breakdowns and unsupported native options fail closed.
See [Waterfall semantics and limits](docs/waterfall-chart.md).

![Waterfall preview with synthetic positive and negative revenue adjustments](docs/images/waterfall.png)

Insight writes rule-based narratives from aggregated data, covering totals,
contributor shares, ranked categories, changes over time, statistical forecasts
and optional measure comparisons. Forecasts require a date dimension and report
a projected value with a prediction interval. Short histories show an unavailable message.
Statistical anomalies use median/MAD detection. [Custom narrative templates](docs/insight-custom-narratives.md)
can insert computation results and bound measure totals with number/date formats.
Unsupported expressions and unresolved references fail with named errors.
See [Insight semantics and limits](docs/insight-visual.md).

![Insight narrative showing revenue totals and category contributors](docs/images/insight.png)

![Custom Insight narrative with formatted revenue placeholders](docs/images/insight-custom-narrative.png)

Pivot row groups expand and collapse with +/−, Enter or Space. Enabled subtotals
stay visible, and group state survives draft saves and bundle round trips.
Works in the offline demo. See [pivot row groups](docs/pivot-row-groups.md).
Tables and pivots keep the header row and first label column visible while
scrolling in dashboard and Author previews, including the offline demo.

![Pivot with the East row group collapsed and its subtotal visible](docs/images/pivot.png)

</details>

### Data and metrics

<details>
<summary><strong>Data source connectors and file uploads</strong></summary>

Start with CSV/TSV/JSON/Excel file uploads into DuckDB staging, then prepare
your data and build a chart. The **Create data source** dialog lists only
connectors OpenSight can actually use. Search for RDS or Aurora to find the
matching PostgreSQL, MySQL or MariaDB driver. Redshift provisioned and
Serverless use the manual Redshift connection. In a hosted workspace,
[connect your own table or view](docs/personal-connections.md) in all six
engines, including Snowflake and Athena. Choose **Next**, then **New connection**
if you see saved sources. Review costs before **Test connection**.
Browse the catalog, save the source and preview up to ten rows before
creating a dataset. **Manage** lets you replace expired credentials.
[Operator-approved sources](docs/cloud-sources.md) remain available.
The static demo shows the choices without accepting credentials.

![Create data source dialog with the connector tile grid](docs/images/data-sources.png)

![Hosted Snowflake connection form with example placeholders](docs/images/snowflake-source-setup.png)

![Choosing a database, schema and table](docs/images/database-catalog.png)

![Reviewing a sample before creating a dataset](docs/images/database-preview.png)

The local stack accepts files without hosted authentication. Upload a CSV,
prepare its columns, save the pipeline and select **Build a chart**. See
[local data](docs/local-data.md) for size limits and expiry.

![Live chart from a locally uploaded and prepared CSV](docs/images/local-data.png)

The serverless adapter supports **8 MiB direct file uploads** with an explicit
expiry and durable ingestion status. Status checks stop on hidden pages and after
a bounded wait. Accepted ingestion continues if you close the page. This requires
the configured hosted runtime and is unavailable in the static demo.

![Synthetic hosted upload showing its explicit expiry and queued ingestion](docs/images/durable-upload.png)

</details>

<details>
<summary><strong>Visual data preparation and shared recipes</strong></summary>

The **Data** page lists your datasets and data sources. Create or edit a
dataset to open the preparation canvas. Select fields, add calculated columns,
change types, rename, filter and combine sources with join or append steps. Branch
from an earlier step, choose the output, and preview each path against a local or
hosted API.

The Preview grid includes row numbers and typed headers. Add a formula column,
filter a column, or rename it through the existing validated prep steps.
Formula columns use the calculated-field language. Cell values are read-only.

![Data landing page with datasets, topics, data sources, and metrics tabs](docs/images/data-landing.png)

Prep **Window** steps add ranks, running/moving calculations, lag/lead and
buckets through structured controls or a bounded advanced expression. A
**Keep first/latest row per group** recipe adds row numbering and its filter.
Append can optionally remove full-row duplicates. See the
[configuration and ordering rules](docs/data-prep.md#window-configuration-278).

Prep joins suggest matching column names and types for explicit confirmation.
The four join types use a labeled Venn picker, and each step exposes read-only
compiler SQL or its named error. See [join suggestions and step SQL](docs/data-prep.md#join-suggestions-and-step-sql-279).

![Join configuration and per-step SQL on the data preparation canvas](docs/images/data-prep.png)

Saved prep recipes can be proposed as **shared templates**. Owners/admins review
and publish them. Editors start new datasets by binding their own inputs. The
steps are copied and stay independently editable. See [recipe templates](docs/data-prep.md#shared-recipe-templates-160).

![Recipe template awaiting owner approval, captured with a local API and synthetic data](docs/images/recipe-template-review.png)

</details>

<details>
<summary><strong>Blaze cached datasets</strong></summary>

Cache prepared datasets in the self-hosted API with manual or scheduled refresh,
bounded memory, visible refresh times and explicit failures. Cross-source joins,
pivot, unpivot, append and aggregate on the output path require Blaze. Simple
single-source pipelines can use direct query. The static demo disables refresh.
See [Blaze configuration and limits](docs/blaze.md).

![Blaze refresh controls and cached output from a local API using synthetic data](docs/images/blaze.png)

</details>

<details>
<summary><strong>Governed metrics, approval and email digests</strong></summary>

Governed metrics are shared, versioned definitions on one dataset. Editors can
save drafts. Dataset owners and administrators publish them. Open a dataset's
**Metrics** tab to define a metric or inspect its history. See
[governed metrics](docs/governed-metrics.md) for permissions and join safety.

Analyses follow the latest published expression, aggregation and format by
default. [Published dashboards](docs/headless-v1-dashboards.md#recipe-and-metric-revisions-460)
pin the reviewed version by default and can opt into later updates. The AI Assistant
uses the dashboard's version when answering questions about that metric.

Saved dataset calculations can be **promoted** into that same draft form. The
original calculation remains unchanged, and provenance records its source.

![Calculation promotion into the governed metric form using a real local API and synthetic team sales](docs/images/governed-metric-form.png)

Published metrics offer **Subscribe** for a weekly or daily email digest in a
hosted workspace. Digests compare completed periods, show the largest dimension
changes, and link back to a fresh preview with unsubscribe controls. Personal
digests use the subscriber's current data permissions. [Shared digests](docs/metric-digests.md)
only show data visible to the subscription owner and all recipients.

![Metric digest preview from a real local hosted API using synthetic regional sales](docs/images/metric-digest-preview.png)

</details>

<details>
<summary><strong>Notebooks and published apps</strong></summary>

Local/organization **Notebooks** combine SQL, markdown and visuals, then publish
as parameterized apps that run under each viewer's permissions. Saved results
are private dataset snapshots with visible as-of times. Hosted notebooks,
scheduled refresh and dashboard consumption of snapshots remain follow-ons.
See [notebook semantics and API](docs/notebooks.md).

![Notebook run view using the real local API and synthetic sales](docs/images/notebooks.png)

</details>

### Workspaces and integrations

<details>
<summary><strong>Roles, invitations, usage tracking and sign-in</strong></summary>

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
forwards allowlisted events to PostHog. Self-hosted installs default to off.
Administrators can disable collection in AI provider settings. Events contain
no customer content or person identifiers.

![Administrator usage tracking off switch, captured against a local synthetic API](docs/images/analytics-settings.png)

Hosted app reloads silently restore a valid sign-in from an HttpOnly refresh
cookie. In the serverless profile, new visitors see the sign-in form and the
workspace wakes when they submit it. Returning visitors with a session hint
see the loading shell while the workspace wakes and restores their session.
[Session restore details](docs/issue-282-session-restore.md)

![Hosted workspace loading its session after sign-in](docs/images/workspace-connect.png)

</details>

<details>
<summary><strong>Ideas with human review</strong></summary>

Hosted members can privately suggest improvements from **Ideas** in the navigation
or the Data empty states, then follow Received, Under review, Accepted, Declined
(with a reason), and Shipped (with a reference) statuses. Operators review the
queue. Nothing is built automatically. Local and self-hosted installations use
GitHub issues. See [Ideas](docs/ideas.md) for the privacy model and operator flow.

![Private Ideas form and status list, captured against a local hosted API with synthetic suggestions](docs/images/ideas.png)

</details>

<details>
<summary><strong>Tenant schedules and delivery</strong></summary>

Hosted refresh, report and alert jobs have durable occurrence and delivery
histories. Reports render with each recipient's current data permissions.
Removing an owner requires the operator to transfer or stop their schedules.
Unfinished work is cancelled. One scheduler runs initially, with at-least-once
delivery and dedupe keys. See [tenant automation](docs/tenant-automation.md).

![Hosted jobs UI with synthetic documentation data](docs/images/tenant-jobs.png)

![Operator transfer-or-stop choice using synthetic users](docs/images/job-owner-removal.png)

</details>

<details>
<summary><strong>Embedded sessions, controls and appearance</strong></summary>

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
catalog, editor, preparation or configured AI Assistant route. Navigation stays in the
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

In the serverless runtime, idle embedded views hide their data after 45 seconds
and offer **Connect** to check access and reload.

![Synthetic embedded view with data hidden until reconnect](docs/images/embed-idle.png)

</details>

<details>
<summary><strong>Headless v1 API, SDKs, MCP and CLI</strong></summary>

The headless REST API has TypeScript and Python SDKs, an `opensight` CLI,
and an MCP server with 60 generated tools. The CLI uses resource commands
such as `opensight dataset list` and defaults to JSON output.

Hosted MCP connects at `/api/mcp` using dynamic public-client OAuth, PKCE
and in-app consent. Members choose read/write scopes and act with their own
workspace permissions. Revoke access immediately in **Account → MCP connections**.
Stdio and CLI retain their operator-configured refresh exchange. See the
[hosted connection and deployment guide](docs/connectable-mcp.md),
[SDK contracts](docs/headless-v1-sdk.md), [stdio MCP setup](docs/headless-v1-mcp.md)
and [CLI command and output contracts](docs/headless-v1-cli.md).

![Hosted MCP consent using a synthetic member and workspace](docs/images/mcp-consent.png)

</details>

## Documentation

Use **Account → Help Center** in the standalone app to find an illustrated
guide without leaving your draft. In the sample dashboard, choose
**Check sample sales** to ask about revenue by region and verify the totals.

<details>
<summary>Preview the Help Center</summary>

![Help Center with task search, a sample exercise and guides grouped by topic](docs/images/help-center.png)

See [how guides and release notes are maintained](docs/help-center.md).

</details>

Start with the [first-run guide](docs/first-run.md) or browse
[all guides](https://github.com/tomesposito/opensight/tree/master/docs).

- **Connect and prepare data** · [Connector gallery](docs/connector-gallery.md) ·
  [Data preparation](docs/data-prep.md) · [Governed metrics](docs/governed-metrics.md)
- **Build dashboards** · [Bundle round trips](docs/bundle-roundtrip.md) ·
  [Interactive controls](docs/parameters-controls.md) ·
  [Visuals and themes](docs/phase2d-visuals-themes.md)
- **Manage access** · [Security and namespaces](docs/security-namespaces.md) ·
  [Folders, sharing and embedding](docs/folders-sharing-embedding.md)
- **Integrate OpenSight** · [Embed configuration and appearance](docs/embedding-config.md) ·
  [Hosted embed sessions](docs/embed-sessions.md) · [MCP connections](docs/connectable-mcp.md) ·
  [SDKs](docs/headless-v1-sdk.md) · [CLI](docs/headless-v1-cli.md)
- **Schedule work** · [Scheduled refresh, reports and alerts](docs/scheduled-refresh-reports-alerts.md) ·
  [Tenant job ownership and delivery](docs/tenant-automation.md)
- **Run a hosted workspace** · [Tenant metadata and offline migration (H1)](docs/h1-tenant-metadata.md) ·
  [HTTP and tenant sessions (H2)](docs/h2-tenant-sessions.md)

[SOLUTION_DESIGN.md](SOLUTION_DESIGN.md) records the vision, architecture,
decisions and phased plan.

## Contributor quickstart

Use Node 24+ and npm to build and test from the repository root.

```bash
npm ci
npm run build
npm test
```

To use the app, follow [Run it](#run-it) above.

### Inspect a QuickSight bundle

Parse a sanitized QuickSight export with the command below. npm runs the script
inside `packages/bundle-parser`, so the input path is relative to that workspace.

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

After building, workspace consumers can import the public API.

```ts
import { loadQsBundle, summarizeQsBundle } from '@opensight/bundle-parser';
const inventory = summarizeQsBundle(await loadQsBundle('fixtures/real-bundle-sample/TotalDeathByCountry.sanitized.qs'));
```

`loadBundle` remains a historical alias for `loadSyntheticAnalysis`. Validation
errors include JSON paths and, for archive members, their ZIP path. Unknown
properties are retained. Inventory success does not imply full schema validity
or execution support. Synthetic summary titles retain their `plain`/`rich`
format. Treat rich markup as raw text and never insert it directly into HTML.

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
conformance             Controls-to-query integration (source fidelity planned)
```

## Contributing

Propose the change against `SOLUTION_DESIGN.md` first. Build it on a branch
with checkpoint commits and verify the full suite with `npm test`. For UI
changes, refresh the tour GIF and affected screenshots as described in
[AGENTS.md](AGENTS.md) §4.

## License

[Apache 2.0](LICENSE). Bundled dependencies must use MIT or Apache-2.0,
with [one approved exception for `tslib` 2.8.1](docs/itd/D-27-serverless-build-tooling.md).
