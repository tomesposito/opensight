# OpenSight — Solution Design

> **Living document.** This is the project's source of truth for vision, architecture, and
> technical decisions. It changes as we learn. Every significant decision is recorded here
> with its options and reasoning, so nobody has to hold the whole design in memory.
>
> - **Status:** Living contract — Phases 0–4 shipped; Phase 5 (hosted correctness
>   and serverless readiness) in progress. The phase sections below are the
>   historical plan as written; current decisions live in `docs/idd/` and
>   `docs/itd/`, and the hosted contract in `docs/hosted-architecture.md`.
> - **Last updated:** 2026-12-31
> - **Name:** OpenSight *(decided 2026-09-26 — see OQ-1)*

## Changelog

| Date       | Change |
|------------|--------|
| 2026-12-31 | Specify hosted notebook capability checks through both ingress boundaries (#581). |
| 2026-12-28 | Parity priority ruled (December zoom-out): full QuickSight parity is no longer the priority rule. Compatibility work is the measured migration subset (read, preserve, map, export) with a per-feature ledger (read, edit, execute, verified return); AGENTS.md §2 principle 1 amended to match. |
| 2026-12-26 | [IDD D-108](docs/idd/D-108-help-center.md) and [ITD D-109](docs/itd/D-109-help-delivery.md) define task guides, deployment notes and restricted help (#554, #555). |
| 2026-12-26 | Clarify the D-107 redirect target and reserved paths (#574) and the D-20 serverless admin routes and query bounds (#573). |
| 2026-12-22 | [ITD D-107](docs/itd/D-107-marketing-edge.md) specifies the canonical www redirect, branded marketing errors and pageview rollout (#501, #500, #488). |
| 2026-12-15 | [ITD D-105](docs/itd/D-105-release-latency.md) specifies parallel verification, exact-tree reuse, independent marketing releases and automatic follow-through after operator approval. |
| 2026-12-14 | Issue #474: decision-register cleanup — header no longer heads this document "Draft — Phase 0"; ITD D-21 marked decided (approved 2026-12-08, #444); decision IDs are cited scoped by kind (IDD D-95 vs ITD D-95) per `docs/decisions/README.md`. |
| 2026-10-11 | Freeze SR4b1 initial pilot activation: promote protected resources, privately create isolated testers and open initial admission only after schema/receipt checks; actual application acceptance gates DNS. |
| 2026-10-11 | SR4a live edge correction discards nonauthoritative CloudFront viewer-address metadata and uses native UTF-8 byte counting; event viewer IP and private origin authorization remain mandatory. |
| 2026-10-10 | SR4a SMTP validation specifies a tagged sender/recipient-restricted IAM login, private key derivation outside Terraform, SES sandbox identity verification and a twenty-attempt mail cap. Request, migration and probe remain the three isolated functions; no public ingress is added. |
| 2026-10-10 | D-28 confirms 8 MiB direct uploads, asynchronous ingestion status and the 1 MiB control JSON ceiling. Freeze SR2a's SQL admission/fencing foundation as a separate implementation checkpoint; all application storage/dispatch gates remain closed. |
| 2026-10-10 | Clarify SR2a deadline accounting before implementation: deduct admission wait time from platform remaining duration, recheck SQL time before committing admission/publication, and allow cancellation at an exhausted fence without wrapping it. |
| 2026-10-10 | Freeze SR2b's internal bounded Parquet codec and immutable/version-pinned S3 transfer contract. Application manifests, recovery and hosted-cache integration remain gated subsequent work. |
| 2026-10-10 | D-18 confirms Lambda + Aurora Serverless v2 with zero-ACU auto-pause for the first developer/tester deployment. Supersedes the old RDS-free-tier and stateless-API assumptions in D11/D12 and §11; proposes SR0–SR6 readiness/deployment gates, H9/H10 correctness work, and public code/private Terraform and GitHub Actions operations. Design only; no resources or spending authorized. |
| 2026-10-10 | After SR1, proceed with SR2–SR4 preparation and an IPv6-first isolated AWS validation plan. Split minimal image/probe packaging (SR4a) from full release automation (SR4b). Exact resource/cost approval remains pending; this does not approve draft idle-embed UX or bypass durable storage/job gates. |
| 2026-10-10 | IDD D-26 confirms hiding idle embed data after a maximum 45-second authority display lease and requiring explicit Connect for the first test deployment. Preserve HQ-7 revocation and existing session rules; WAF/IP allowlist and AWS spending remain separate decisions. |
| 2026-10-10 | Freeze SR4a's isolated Lambda image/probe/IaC contract for implementation. D-27 selects pinned OpenTofu tooling and ARM64 Node 24; the product owner approves only tslib 2.8.1's 0BSD dependency exception. No application admission or cloud-spending gate is bypassed. |
| 2026-09-26 | Docs-only definition API catalog: 25 visual variants, 41 field-well structures, 8 filter variants, 4 parameter declarations and calculation/context helpers. Additive provisional API types remain separate from validated synthetic inventory and observed bundle types; endpoint contracts remain open. |
| 2026-09-26 | Real bundle grounding: sanitized AWS sample confirms four resource directories, lowercase envelopes and camelCase definitions; separate archive types, ZIP reader, acceptance/preservation tests and format notes. Complex exports and source conformance remain open. |
| 2026-09-26 | Query-engine slice: D10 records the local DuckDB architecture, typed planning stages, explicit synthetic security binding and deferred semantic gates. |
| 2026-09-26 | Review fixes: provisional format boundary, recursive inventory validation, public package entry, regression tests/CI, query/render fixture and explicit Phase 1 compatibility/execution gates. Real-export archive work remains blocked. |
| 2026-09-26 | Initial draft: vision, compatibility contract, architecture, decisions D1–D9, phased plan. Repo scaffold + bundle-parser spike started. |
| 2026-09-26 | bundle-parser spike builds clean (tsc strict) and summarizes the sample fixture; committed locally as `3655cc3`, ready to push once GitHub is connected. |
| 2026-09-30 | D14: hosted multi-tenant direction accepted — the owner's most important long-term vision. Hosted architecture spec merged (`docs/hosted-architecture.md`); HQ-1 (one namespace per tenant), HQ-2 (operator provisioning), HQ-12 (compatibility matching) and HQ-15 (dependency policy scope) decided; rollout slices H0–H12 defined; Phase 5 first trigger met (H1–H8 scheduled, H9–H12 still unscheduled). |
| 2026-09-29 | D13: Blaze horizontal-scaling architecture decided — Parquet artifacts on shared object storage + per-node memory when multi-node matters, Redis (or equivalent) for refresh coordination/invalidation only; `refresh`/`read` seam is the portability boundary. D8 status updated to the shipped in-process implementation (#12/#15). |
| 2026-09-29 | Issue #18: prep divergent paths (branching) specified — steps may name an earlier step as their left input, fan-out capped at 5 consumers per step (QuickSight parity), explicit output selector; linear pipelines unchanged. |
| 2026-09-26 | Published as public repo `tomesposito/opensight`. Added Phase 0 export runbook (capture a real `QUICKSIGHT_JSON` bundle via AWS CLI) and public-repo hygiene rule: placeholders only, redact any real export before keeping it as a fixture. |

---

## 1. Vision & Purpose

Build a **completely open-source business-intelligence platform** that matches Amazon
QuickSight's full capabilities and is **bidirectionally compatible** with it: any asset
that exists in QuickSight (data source, dataset, analysis, dashboard, theme, folder) can
be exported from QuickSight and imported here, and vice versa.

### Why this matters

- Existing open-source BI tools (Superset, Metabase, Lightdash, Grafana) are good products,
  but none of them speak QuickSight's language. Migrating off QuickSight today means
  rebuilding every dashboard by hand.
- If OpenSight natively reads and writes QuickSight's **asset bundle format**, migration
  becomes a one-click import. That compatibility is the project's moat — not a feature,
  the strategy.
- "Full capabilities" is proven, not claimed: a conformance suite round-trips real
  QuickSight bundles and diffs rendered output.

### Design principles

1. **Compatibility first.** The observed QuickSight bundle format will be the canonical
   interchange model. Preserve it across separate API and execution representations.
2. **Vertical slices over horizontal layers.** Every phase delivers something a user can
   see: import a bundle → query data → render a dashboard.
3. **Boring technology where possible.** Postgres for metadata, DuckDB for queries,
   React for UI. Novelty budget is spent on the expression engine and the conformance
   suite, nowhere else.
4. **Spec-driven development.** Significant work starts as a section in this doc
   (or a linked ADR), not as code.

---

## 2. Goals / Non-Goals

### Goals

- Import QuickSight asset bundles (analyses, dashboards, datasets, data sources, themes)
  and render them faithfully.
- Export assets back out in QuickSight's bundle format.
- A query engine fast enough to replace SPICE for typical dashboard workloads.
- QuickSight's calculated-field function surface (aggregations, date math, period-over-period,
  string/conditional functions).
- Filters, parameters, controls, and interactivity (cross-filtering, drill-down).
- Row-level and column-level security.
- Embedding (SDK + iframe), scheduled email reports, threshold alerts.
- A QuickSight-compatible API surface (subset, growing over time) so existing tooling works.

### Non-goals (for now)

- QuickSight Q natural-language querying — revisit after dashboards are solid (Phase 4+).
- Paginated/pixel-perfect reports — Phase 4 candidate, not Phase 1.
- Multi-region operation — not in scope for any planned phase.
- Multi-tenant SaaS hosting as the *default* product — the project still ships
  self-hostable software first. But hosted multi-tenant OpenSight is now the
  accepted long-term vision (owner decision 2026-09-30; see D14): an optional
  hosted offering with white-label embedding, built in rollout slices H0–H12.
  Single-node self-hosting remains the default product and the reference behavior.
- Reaching 100% of QuickSight's API on day one — the API grows behind the conformance suite.

---

## 3. Compatibility Contract

Scope ruled 2026-12-28: this contract covers the measured migration subset
(read, preserve, map, export), tracked in a per-feature ledger (read, edit,
execute, verified return). It is not a commitment to full QuickSight parity.

This is the heart of the project. Three layers, in priority order:

### 3.1 Asset bundle import/export (highest priority)

QuickSight's `StartAssetBundleExportJob` / `StartAssetBundleImportJob` APIs move assets as
bundles of JSON definition files. OpenSight must:

- **Import:** accept a bundle exported from real QuickSight and reconstruct the analysis /
  dashboard / dataset / theme faithfully.
- **Export:** produce bundles in the same format so assets can move back to QuickSight
  (this is also what makes the project *safe* to adopt — no lock-in either direction).

The observed asset-bundle format will be the canonical **interchange** model. A
`QUICKSIGHT_JSON` export is a `.qs` ZIP containing asset definitions; it does not
include underlying data ([AWS export documentation](https://docs.aws.amazon.com/quicksight/latest/developerguide/assetbundle-export.html)).
The sanitized AWS `TotalDeathByCountry.qs` sample now supplies ground truth:
`analysis/{id}.json`, `dashboard/{id}.json`, `dataset/{id}.json` and
`datasource/{id}.json`, with lowercase `resourceType` envelopes and camelCase
properties throughout. There is no manifest in this four-member archive.
See [observed format and API mapping](docs/research/bundle-format.md) and
[fixture provenance/checksum](fixtures/real-bundle-sample/README.md).

`loadQsBundle` / `parseQsBundle` read ZIP members, dispatch those four resource types,
and preserve unknown JSON properties. `BundleDefinition` is a separate camelCase
layer; it is not the PascalCase `AnalysisDefinition` inventory used by the synthetic
loader or a `Describe*Definition` response. ZIP reading is bounded, does not extract
files, and rejects duplicate/unsafe paths, malformed members and path/envelope ID or
type mismatches. Unsupported resource directories fail explicitly; no asset is
silently dropped.

`SyntheticAnalysisDocument` and `fixtures/sample-sales-analysis.json` are explicitly
**provisional, reconstructed-from-docs** inventory aids. Their `ResourceType: Analysis`
envelope is an OpenSight invention, not evidence of an AWS file or response shape.
`loadBundle` is a historical alias for `loadSyntheticAnalysis`: it loads one synthetic
JSON document, not a `.qs` archive. Unknown JSON properties survive loading; the
validator certifies only the modeled inventory subset, not full AWS validity.

> **Phase 1 entry requirement: satisfied for initial archive import.** The sanitized
> AWS sample has dependencies and recorded provenance. Acceptance and structural
> JSON preservation/repacking tests cover all four observed members. Canonical types
> remain an observed subset: one sheet/pie per definition, ATHENA source and SPICE
> dataset. Calculated fields, parameters and filter groups are empty, so their item
> shapes remain opaque. Tom's complex export is still needed, as are export-to-AWS,
> API, semantic and rendering conformance. Test repacking is not an export API.

Keep the reconstructed regression fixtures alongside the sanitized real export.
Structural equality means preserving JSON values, unknown fields and absent optional
properties; it does not require identical ZIP compression, whitespace or key order.

### 3.2 API compatibility (growing subset)

Implement QuickSight API actions with identical request/response shapes, starting with
read paths and growing toward create/update. Keep three contracts separate:

| Contract | Shape and intended use |
|---|---|
| Archive member | Observed camelCase fields with lowercase `resourceType`; separate `BundleResource` / `BundleDefinition` types for import/export adapters |
| Definition API response | `DescribeAnalysisDefinition` / `DescribeDashboardDefinition` return `Definition` plus action-specific IDs, status, errors and other response fields; renderer reads these actions |
| Metadata API response | `DescribeAnalysis` returns `Analysis`; `DescribeDashboard` returns `Dashboard`; neither is a substitute for the full definition action |

References: [DescribeAnalysisDefinition](https://docs.aws.amazon.com/quicksight/latest/APIReference/API_DescribeAnalysisDefinition.html),
[DescribeDashboardDefinition](https://docs.aws.amazon.com/quicksight/latest/APIReference/API_DescribeDashboardDefinition.html),
[DescribeAnalysis](https://docs.aws.amazon.com/quicksight/latest/APIReference/API_DescribeAnalysis.html),
[DescribeDashboard](https://docs.aws.amazon.com/quicksight/latest/APIReference/API_DescribeDashboard.html).
API wire bodies, HTTP status/headers and SDK-decoded objects must also be recorded
separately; SDK metadata is not part of a JSON response body.

**Documentation inventory captured (2026-09-26, provisional):**
[API surface catalog](docs/research/api-surface.md) records both definition response
bodies and 224 related shapes from public AWS documentation, with source links,
direct members, required/optional flags and per-shape bundle evidence. No AWS
service calls or captured responses were used.

| Captured definition surface | Coverage |
|---|---|
| Response roots | `AnalysisDefinition`, `DashboardVersionDefinition`, sheet/tooltip-sheet definitions, dataset/topic declarations, defaults/options, errors and publication options; `Status` is HTTP status, outside the documented JSON body |
| Visuals and fields | All 25 `Visual` variants, their configurations, all 41 named field-well structures, dimension/measure/unaggregated fields, layer-map paths and aggregation helpers |
| Filters | All 8 `Filter` variants, category configurations, nested inner filters, scope and numeric/time/rolling-date bounds |
| Parameters | All 4 declaration variants, typed defaults, dynamic/rolling defaults, unset-value configurations and dataset-parameter mappings; separate control shapes |
| Calculations | Definition `CalculatedField`, visual `CalculatedMeasureField`, dataset `CalculatedColumn`/creation transforms as dependency context, rolling-date expressions and 10 insight computation variants |

The additive, type-only `QuickSightApi` namespace contains docs-derived PascalCase
projections for response bodies, definition context, fields/wells and parameters.
Optional detail fields and new standalone shapes do not change the existing
synthetic inventory or validators. In particular, current docs allow topic binding
and optional dataset identifiers on calculated fields/column references; the
synthetic parser still requires its original dataset bindings. Opaque API properties
remain opaque, and timestamp wire/SDK encoding is not inferred. The camelCase
`BundleDefinition` layer remains grounded only in the sanitized fixture: a pie and
its field wells are observed; calculation/parameter/filter item shapes are unknown.

**Still open:** complex bundle mappings, the remaining presentation/layout/action
graph, conditional requiredness and documentation/model drift, timestamp/long
serialization, calculation/filter/parameter semantics and source conformance. The
catalog is a dated reading of mutable docs, not a pinned service model or endpoint
contract; recognizing a type grants no new query or rendering capability.

**Endpoint implementation gate:** first pin an exact AWS SDK package revision and
service-model revision/checksum in `docs/research/api-contracts.md`, with sanitized
recorded request/response fixtures (success and representative errors) for each action.
The service API date alone is insufficient to pin a changing model. No API endpoints
are implemented today; no SDK/model revision or captured API contract is claimed.
The docs-derived dataset/source response examples in `fixtures/renderable-sales/`
are explicitly reconstructions. Endpoint tests must compare recorded envelopes,
optional fields, error shapes and HTTP behavior; the UI must not depend on synthetic
fixture envelopes. Initial action inventory: the four Describe actions above, followed
by `DescribeDataSet`, `DescribeDataSource`, `ListAnalyses` and `ListDashboards`.

### 3.3 Rendering fidelity

The conformance suite (Section 8) will import real bundles and compare rendered visuals
against QuickSight screenshots / data outputs. Fidelity is measured, not asserted.

### 3.4 Preservation and execution are separate capabilities

Import/preservation may retain features that the runtime cannot execute. Import must
produce a capability report with `assetId`, JSON property path (and observed archive
member path when available), feature, reason and affected visuals/datasets. Inventory
success never grants execution permission. Unknown semantics default to unsupported.

Before every query, export of query results or render, check the complete dependency
graph, including dataset transforms, calculated fields, filter scopes and security.
An unsupported calculation blocks every dependent visual. An unsupported filter or
parameter blocks all visuals in its scope; if scope cannot be resolved, block the
whole asset. Show a located diagnostic and return an execution error; never silently
drop the feature or substitute unfiltered totals. Independent visuals can execute
only when their full dependency closure is supported.

From the **first runnable slice**, enforce dataset RLS/CLS and source restrictions or
explicitly reject execution of protected datasets. Phase 1 rejects them: no query,
preview, cache materialization or data export for an unresolved/protected dataset.
Missing security metadata is not evidence of an unrestricted dataset. Unknown policy
features and unresolved principals also fail closed. Phase 3 expands enforcement;
it does not introduce the first security check.

The initial execution allowlist is deliberately narrow: the five Phase 1 visuals,
explicit field wells, known dataset/source mappings, D9's calculation subset and a
static single-dataset category equality filter with a fully resolved scope and null
policy. General parameters, controls, windows, period functions, RLS and CLS remain
preservable but non-executable until their conformance tests pass. The bundle parser
only inventories JSON and grants no execution capability. The separate query-engine
package implements a synthetic local allowlist with explicit rejection gates (D10),
not QuickSight source-conformance certification.

---

## 4. Architecture

```
                        ┌─────────────────────────────────────────────┐
                        │                  OpenSight                   │
┌──────────┐            │  ┌─────────┐   ┌──────────────────────────┐  │
│  Web UI  │──queries──▶│  │ API     │──▶│ Query planner            │  │
│ (React)  │            │  │ (TS)    │   │ + expression engine      │  │
│ author + │            │  │ QS-compat│   └────────────┬─────────────┘  │
│ render   │            │  │ REST    │                │                │
└──────────┘            │  └────┬────┘   ┌────────────▼─────────────┐  │
                        │       │       │ DuckDB                   │  │
┌──────────┐            │       │       │ (SPICE equivalent:       │  │
│ CLI / SDK│───import──▶│       └──────▶│  cached marts + direct    │  │
│ bundles  │   export   │               │  source scans)            │  │
└──────────┘            │  ┌────────────▼─────────────┐             │  │
                        │  │ Postgres                 │             │  │
                        │  │ (metadata: assets, users,│             │  │
                        │  │  permissions, schedules) │             │  │
                        │  └──────────────────────────┘             │  │
                        │  ┌──────────────────────────┐             │  │
                        │  │ Scheduler                │             │  │
                        │  │ (refresh, email reports, │             │  │
                        │  │  threshold alerts)        │             │  │
                        │  └──────────────────────────┘             │  │
                        └─────────────────────────────────────────────┘
```

**Data flow for a dashboard render:**

1. Web UI requests `DescribeDashboardDefinition` / `DescribeAnalysisDefinition`;
   metadata comes from the separate `DescribeDashboard` / `DescribeAnalysis` actions.
2. API resolves dependencies and checks execution capabilities/security (§3.4).
3. A typed expression and relational planner binds fields and evaluation levels,
   then emits DuckDB SQL only for the supported subset (D9).
4. DuckDB executes over local data/cached marts or live Postgres scans. This is
   engine execution, not a guarantee of remote join/aggregation pushdown (D8).
5. Results return; UI renders visuals with ECharts.

**Components and their homes in the repo:**

| Component | Repo path | Notes |
|---|---|---|
| API server | `packages/api` | QuickSight-compatible REST, auth, scheduling endpoints |
| Web UI | `packages/web` | Dashboard/analysis renderer + authoring (later phases) |
| Bundle parser | `packages/bundle-parser` | Observed .qs ZIP import and synthetic inventory; export adapter still pending |
| Query engine | `packages/query-engine` | Planner + expression compiler on DuckDB |
| CLI | `packages/cli` | `opensight import/export/validate` for bundles |
| Conformance | `conformance/` | Bundle round-trip + rendering fidelity tests |
| Research notes | `docs/research/` | Bundle format findings, API surface notes |
| ADRs | `docs/adr/` | Decision records spun out of this doc when they get big |

---

## 5. Technical Decisions

Format: **Context → Options → Decision → Reasoning → Status.**
Status is one of `decided`, `proposed`, `open`.

### D1 — Analytical query engine

**Context:** Need a SPICE replacement: fast columnar execution for dashboard queries,
embeddable so a single-node deployment has zero operational overhead.

**Options:**
- **DuckDB** — embeddable columnar OLAP, excellent single-node performance, bindings for
  Node/Python, reads Parquet/CSV/S3 natively.
- **Apache DataFusion** — embeddable (Rust), more control over the planner, but younger
  ecosystem and weaker out-of-box SQL function coverage.
- **Trino/Presto** — distributed, proven at scale, but heavyweight: JVM cluster to
  operate, overkill before we have scale problems.
- **ClickHouse** — very fast, but a separate server process; more ops burden than DuckDB.

**Decision:** DuckDB.
**Reasoning:** It is the only option that is both embeddable (zero-ops single binary
path) and best-in-class for single-node analytics. Dashboard workloads are overwhelmingly
single-node-sized; we defer distributed execution until the conformance suite or real
users prove we need it. DataFusion remains the fallback if we ever need deep planner
customization.
**Status:** decided.

### D2 — API server language

**Context:** Must serve the QuickSight-compatible REST API, host the query planner, and
share types with the web UI.

**Options:**
- **TypeScript / Node** — one language across API + web, shared bundle-format types,
  largest contributor pool, DuckDB has official Node bindings.
- **Python / FastAPI** — strongest data-ecosystem libraries, but splits the codebase
  across two languages and duplicates the bundle type definitions.
- **Go** — great single-binary story, weaker BI/visualization-adjacent ecosystem.

**Decision:** TypeScript monorepo (API + web + shared packages).
**Reasoning:** Type-sharing between the bundle parser, API, and UI eliminates a whole
class of drift bugs — and drift from the bundle format is the project's #1 risk.
Contributor accessibility matters for an OSS project; TypeScript wins there.
**Status:** decided for shared packages by the strict TypeScript parser and local
query-engine slices; first API slice (`packages/api`, plain `node:http`, local
definition endpoints) and web slice (`packages/web`, React + ECharts fixture
renderer) implemented 2026-09-26; full API/web remain future work.

### D3 — Metadata store

**Context:** Assets, users, permissions, schedules, and audit log need durable,
relational storage.

**Options:** Postgres / SQLite / MySQL.

**Decision:** Postgres.
**Reasoning:** The asset graph (folders, sharing, RLS rules) is genuinely relational;
Postgres is boring, proven, and every host can run it. SQLite stays as the dev/test
default so contributors need zero setup.
**Status:** decided.

### D4 — Charting library

**Context:** Must reproduce ~15+ QuickSight visual types (bar, line, combo, pie/donut,
KPI, table, pivot, scatter, geospatial, funnel, gauge, …).

**Options:**
- **Apache ECharts** — huge visual catalog, canvas rendering (fast with large data),
  declarative option objects that map well to a compiler target.
- **Vega-Lite** — elegant grammar, but weaker on KPI/pivot/geospatial out of the box.
- **Custom D3** — maximum control, but we'd hand-build every visual type: months of work.

**Decision:** Apache ECharts (proposed).
**Reasoning:** Treat ECharts option objects as a *compile target*: the renderer compiles
a QuickSight visual definition → ECharts option. This keeps visual logic declarative
and testable in the conformance suite.
**Status:** decided — first renderer slice (`packages/web`) compiles bundle visual
definitions to ECharts options for pie/donut, bar and KPI shapes over local
fixtures (2026-09-26); broader visual coverage remains future work.
**Amendment (D-104, decided 2026-12-03):** ECharts stays the default and the
only bundled renderer — D4 is not reopened — but a tenant may configure an
external, customer-supplied renderer (Highcharts first) through the pluggable
renderer seam recorded in [D-104](docs/idd/D-104-byo-renderer.md): self-hosted
only in v1, never bundled, core chart kinds with per-visual ECharts fallback,
exports still rendered with ECharts.

### D5 — Canonical data model = QuickSight bundle format

**Context:** What is the "source of truth" shape for an analysis/dashboard internally?

**Options:**
- Mirror QuickSight's bundle JSON exactly as the internal model.
- Design our own cleaner model with import/export adapters.

**Decision:** Preserve the observed bundle format as the canonical interchange model;
use separate API response types and typed execution plans. The current synthetic
envelope is not canonical. Keep raw properties through import/export, including
features unsupported by the query planner.
**Reasoning:** Structural fidelity requires evidence from real exports and explicit
adapters at API/execution boundaries. Similar definition objects do not establish
identical archive-member and API-response envelopes. Round trips must be tested,
not assumed to follow from a shared TypeScript interface.
**Status:** interchange principle decided; observed archive subset and import dispatch
implemented from the sanitized AWS sample (§3.1). Broader schema and export
conformance await more real samples; the synthetic/API layer remains separate.

### D6 — License

**Options:** Apache 2.0 / MIT / AGPLv3.

**Decision:** Apache 2.0 (proposed).
**Reasoning:** Permissive, enterprise-friendly (matters for QuickSight-competitive
adoption), patent grant included. AGPL would maximize copyleft protection but shrink
the adopter pool; for a compatibility play, adoption *is* the strategy.
**Status:** proposed.

### D7 — Monorepo tooling

**Options:** pnpm workspaces + Turborepo / npm workspaces / Nx.

**Decision:** pnpm workspaces + Turborepo (proposed).
**Reasoning:** Fast, disk-efficient, and Turborepo's task pipeline fits the
build→test→conformance flow. Revisit if contributor friction appears.
**Status:** proposed.

### D8 — SPICE equivalent (data caching/refresh)

**Context:** QuickSight's SPICE is an in-memory engine with scheduled refreshes. We need
the same UX: fast dashboards, scheduled data refresh, without the user running infra.

**Options:**
- Scheduled materialization into DuckDB (Parquet-backed, per dataset).
- Always execute over live source scans (no cache).
- External cache (Redis/Arrow Flight).

**Decision:** Scheduled materialization into DuckDB, with direct-query mode per dataset.
**Reasoning:** Matches SPICE semantics users expect (refresh schedules, "SPICE capacity"
becomes disk). DuckDB reads Parquet natively, so cached datasets are just files —
simple to reason about, back up, and inspect. Direct-query mode covers live-source
needs without a second system.

**Phase 1 direct-query contract:** DuckDB executes over **live Postgres scans**;
source-executed SQL is a separate future optimization. The PostgreSQL extension
provides specific pushdown mechanisms and `postgres_query` for explicit remote SQL,
not arbitrary remote execution of DuckDB plans
([extension documentation](https://duckdb.org/docs/current/core_extensions/postgres/overview)).

Before enabling Postgres, pin the exact Node binding and native DuckDB versions,
Postgres server version, and the `postgres` extension build/platform/checksum in a
committed query-engine lock manifest. Record the actual loaded extension metadata;
a floating `INSTALL postgres` is not a reproducible pin. The local slice now pins
Node API/bindings `1.5.5-r.5` and native DuckDB `v1.5.5` in
`packages/query-engine/duckdb-lock.json`, including observed statically linked
extensions and npm artifact integrity. No Postgres server or extension is enabled
or measured; those artifacts remain required before a remote-source spike.

The spike must inspect a representative query:
`SELECT region, SUM(revenue) FROM sales WHERE region = 'East' GROUP BY region`.
Run it against a seeded Postgres table with both selected and excluded rows and a
larger repeatable dataset. Capture DuckDB EXPLAIN/PROFILE, generated remote SQL
(`pg_debug_show_queries` or server-side logging), source rows/bytes transferred,
local memory and elapsed time. Compare with native Postgres results. Record which
projection, predicate and aggregation actually ran remotely; do not infer pushdown
from the final result or from the SQL dialect. Repeat with filter pushdown disabled
to measure the fallback cost. No remote-query measurement has been performed yet.

Fallback keeps supported semantics in DuckDB over bounded live scans, potentially
transferring all selected columns/rows across the network and repeating that cost
per query. Configure transfer, time and memory budgets and cancel with a diagnostic
when exceeded; never silently truncate results. Cached materialization is an explicit
dataset mode with freshness/cost implications, not an automatic semantic change.
A later Postgres SQL backend/`postgres_query` path needs its own dialect and semantic
conformance; security rejection in §3.4 always takes precedence over any fallback.
**Status:** proposed; version pins and remote-query evidence required before enabling
the Postgres path. Local SQLite fixture oracles do not satisfy this gate.

**Status update (2026-09-29, issues #12/#15):** shipped as an in-process columnar
store (`BlazeTable`, one JS vector per column) in the API server rather than
DuckDB-Parquet files — zero new dependencies, bounded by env-configured memory
caps (`OPENSIGHT_BLAZE_MAX_BYTES` etc.), with the mandatory-materialization rule
for cross-source joins and advanced steps. The DuckDB-Parquet option remains the
conceptual ancestor of the D13 distributed design (Parquet artifacts on shared
object storage).

### D9 — Calculated-field expression engine

**Context:** QuickSight has a large proprietary function surface (aggregations like
`sumOver`, date functions, `periodOverPeriod*`, string/conditional logic). This must be
parsed and executed faithfully.

**Options:**
- Hand-written Pratt parser → compile to DuckDB SQL where possible.
- Embed an existing expression language (e.g., adapt a SQL parser like sqlglot).
- Interpret row-by-row in JS (simple, but slow and hard to push down).

**Decision:** Parser → typed expressions → relational plan → DuckDB SQL.
Parsing/function substitution alone cannot preserve calculation semantics. Follow
QuickSight's [evaluation order](https://docs.aws.amazon.com/quick/latest/userguide/order-of-evaluation-quicksight.html).

Each expression node carries source location, dataset/column binding, scalar type,
nullability, dependencies and evaluation level: row, PRE_FILTER, PRE_AGG, visual
aggregation or POST_AGG_FILTER/table calculation. Resolve calculated-field dependencies
topologically; report missing bindings and cycles at their property paths. The
relational planner owns row filters, grouping keys (visual grain), aggregation,
window partitions/order and post-aggregation filtering. Reject mixed grains or
unsupported evaluation levels rather than independently substituting SQL functions.

**Initial supported subset:** a single dataset; numeric literals and column references;
row arithmetic `+`, `-`, `*` with null propagation; SUM/COUNT/MIN/MAX/AVG at an explicit
visual grain; static category equality filtering before aggregation; and calendar
month grouping in UTC. Only enable each operation for QuickSight-compatible production
execution after captured result comparisons pass. D10 permits the explicitly
provisional synthetic local experiment before those captures. The renderable fixture
binds `{revenue} * 0.9` before SUM; no joins,
parameters, windows, level-aware aggregation, division or period functions are enabled
in the initial slice. Unsupported functions/levels follow §3.4.

Conformance must distinguish row ratios from ratios of aggregates, null operands,
all-null measures, zero denominators, and missing calendar periods. In particular,
[`periodOverPeriodDifference`](https://docs.aws.amazon.com/quick/latest/userguide/periodOverPeriodDifference-function.html)
uses date-based offsets: a missing February cannot make March compare with January
through a row-offset LAG. A later implementation needs calendar-key alignment at the
correct grain. Division/null/zero behavior must be established from captured source
results before enabling it, rather than inherited accidentally from the SQL backend.

`fixtures/renderable-sales/semantic-cases.json` records concrete local regression
oracles for these edge cases, marked provisional/deferred pending QuickSight result
capture. Tests execute their reference SQL separately from planner/result checks. The
local compiler rejects deferred division, aggregate-expression and period cases;
all-null aggregation executes. Neither local suite establishes source conformance.
Compilation keeps computation in DuckDB; remote Postgres execution is governed
separately by D8.
**Status:** typed row-stage architecture decided and implemented for the D10 local
slice; source semantics provisional, broader levels deferred to Phase 2.

---

### D10 — First local query-engine slice

**Context:** Prove definition → SQL → CSV results without AWS, separately from
archive import and source-conformance work. The latter remains an execution gate.

**Options:** Emit SQL directly from field wells / typed staged plan / interpret rows
in JavaScript. Use the legacy `duckdb` package / official Neo Node API and bindings.

**Decision:** `@opensight/query-engine` uses the official Neo Node API (and its native
`@duckdb/node-bindings` dependency), an in-memory DuckDB instance per execution, and
DuckDB SQL. No fallback, network source, extension install or remote pushdown is part
of this slice. Package versions and native engine identity are recorded alongside the
engine; npm's root lockfile pins native artifacts. This does not satisfy D8's Postgres gate.

Planning stages:

1. Validate the synthetic definition, requested visual, dataset/source linkage and
   explicit local CSV binding. Reject protected or unresolved security and unknown
   execution properties before opening data. Missing AWS security properties alone
   are insufficient: a trusted local fixture binding must declare both dataset and
   source unrestricted. This declaration is test configuration, never an AWS policy.
2. Normalize the five fixture visual field-well shapes and resolve column types.
3. Parse row expressions, bind dependencies topologically and annotate source spans,
   dataset bindings, scalar type, nullability and row evaluation level. Compile only
   the dependency closure used by the visual and applicable filters.
4. Project row calculations in dependency-ordered CTEs; apply static category equality
   filters before grouping; aggregate at the explicit dimension grain. Emit quoted
   identifiers, bound filter values, UTC calendar-month grouping and deterministic
   ascending dimension order. Field IDs map to result columns in the plan.
5. Execute generated SQL over the explicitly mapped local CSV with declared types
   and empty-cell nulls, then return JSON-compatible result rows. No raw-SQL execution
   API bypasses planning/security checks.

**Local data/results contract:** INTEGER → BIGINT, DECIMAL → DOUBLE, STRING → VARCHAR;
the initial DATETIME input subset accepts ISO date-only `YYYY-MM-DD` values at UTC
midnight. Other timestamp formats/offsets are rejected. Arithmetic is floating point
and null-propagating, not an exact financial decimal contract. Nonfinite cells/results
are rejected. COUNT counts non-null field values; empty/all-null SUM/AVG/MIN/MAX
return null. Integers outside JavaScript's safe range serialize as decimal strings.
Month output is `YYYY-MM`, with no filled calendar gaps. Result aliases use field IDs
except `month` for the fixture date dimension; duplicate aliases are rejected.

The caller selects a local data root; CSV headers/types and the resolved file boundary
are checked. Each run uses one thread, 256 MiB memory and no disk spill, closes native
resources in `finally`, disables extension autoload/install, and disables external
access after import. No generic query API, caching or preview path bypasses planning.

**Provisional semantics:** This user-requested Phase 0 experiment enables D9's small
subset for synthetic local fixtures only; it does not enable QuickSight-compatible
production execution before captured comparisons. SUM/AVG/COUNT/MIN/MAX, numeric
literals, column references, parentheses and row `+`, `-`, `*` are supported. Division,
aggregate expressions, windows and period functions remain explicit planning errors.
Every `semantic-cases.json` entry gets a planner test: supported all-null aggregation
executes; the three deferred cases prove rejection, with separate reference-oracle
execution documenting their proposed results. SQL-shape comparisons are structural,
since DuckDB date syntax, parameters and CTE staging differ from SQLite fixture SQL.

**Reasoning:** A typed dependency plan preserves row-before-aggregation semantics and
keeps unsupported features from silently changing totals. Local execution makes this
boundary testable without implying archive, API or source compatibility.
**Status:** decided for the synthetic local slice; QuickSight semantics remain provisional.

### D11 — Hosting target

**Decision:** AWS serverless-first. [ITD D-18](docs/itd/D-18-serverless-development-deployment.md)
(2026-10-10) confirms Lambda + API Gateway, S3 + CloudFront, and Aurora Serverless
v2 for the first developer/tester deployment. Skip interim EC2/Fargate hosting.
Low idle cost and automatic wake-up take precedence over minimizing the initial
adaptation work. Free-tier eligibility is not assumed.

**Implementation boundary:** the shipped H8 API is not stateless: it has a
lifetime database lock, timer-driven scheduler, process-local budgets and Blaze.
Lambda requires the lifecycle, durable coordination and artifact work in §11;
a thin HTTP adapter alone is insufficient. DuckDB remains the hosted analytical
executor per HQ-11, packaged and measured on the selected Lambda platform.
H8 remains the local/self-hosted reference. A failed serverless feasibility gate
requires a design decision, not a silent switch to persistent hosting.

**Status:** direction confirmed; detailed readiness specification proposed for
review. No cloud deployment or spending authorized by this design change.

### D12 — Hosted data plane: PostgreSQL metadata and DuckDB analytics

**Current decision (HQ-11, D-18):** PostgreSQL is the hosted metadata plane;
DuckDB is the hosted analytical executor as well as a local dev/test engine.
The historical "local-only" wording does not prohibit DuckDB in Lambda or select
PostgreSQL as a replacement for the shared analytical path. DynamoDB remains
unselected; SQL dialect and shared post-processing semantics still apply.

Use Aurora Serverless v2 PostgreSQL from the first AWS deployment, on a supported
engine version with minimum zero ACUs and automatic pause/resume. The earlier
0.5-ACU-floor and RDS-free-year assumptions are superseded. Storage, I/O, secrets,
maintenance and related services remain chargeable while usage is light.
Prove pause/resume, SQL role safety and transaction/RLS behavior on Aurora before
release. Keep operator and tenant roles separate; do not weaken isolation to
accommodate a different connection transport.

**Status:** direction confirmed 2026-10-10; deployment settings and maximum
capacity require measurement and resource-plan review. See §11 and D-18.

### D13 — Blaze horizontal-scaling architecture

**Context:** Blaze (issues #12, #15) is an in-process columnar snapshot store in the
API server's heap: one JS vector per column, bounded by env-configured memory caps,
a single global refresh lock, no persistence. Correct for single-node self-hosted,
but three hard limits under load balancing: snapshots are not shared across
instances; one refresh at a time per process; a restart wipes the cache.

**Options:**
- **Sticky sessions + per-node Blaze** — simplest, but duplicates refreshes and
  source load across nodes; a band-aid, not an architecture.
- **Redis as the snapshot store** — wrong data model. A key-value store forces
  serialization plus a network hop on every query, giving back much of the
  cache's latency win. Redis (or equivalent) is the right tool for the
  *coordination* layer — distributed refresh locks, invalidation pub/sub — not
  for columnar snapshots.
- **Parquet artifacts on shared object storage + per-node memory** — a refresh
  writes a content-addressed `blaze/{dataset}/{generation}.parquet`; any node
  loads it into local memory (or memory-maps it via DuckDB, already a
  dependency). Scales horizontally with no cache cluster to operate, and queries
  stay in-process fast.

**Decision:** Keep the in-process store for single-node. When multi-node matters,
snapshots move to Parquet artifacts on shared object storage with per-node local
memory; Redis (or equivalent) only for refresh coordination and invalidation.
The `refresh(key, load)` / `read(key)` seam is the portability boundary —
execution modes, refresh lifecycle, named errors, and UI do not change.
**Reasoning:** Do not make poor scaling decisions in the foundation, but do not
pay distributed-systems cost before it is needed. The seam makes the future
backend a swap, not a redesign. Columnar artifacts preserve the layout that
makes Blaze fast; object storage is the cheapest durable shared layer.
**Status:** decided 2026-09-29 (owner direction); single-node implementation
shipped in #12/#15; distributed backend is a future phase with a defined seam.
Trigger: multi-instance deployment.

### D14 — Hosted multi-tenant direction accepted; rollout slices defined

**Historical decision record (2026-09-30):** subsequent HQ decisions are in the
hosted register. D-18, Phase 5 and §11 supersede the deployment sequencing and
old unresolved executor status below; HQ-11 is confirmed, not open.

**Context:** Owner decision 2026-09-30: hosted, horizontally scalable,
embeddable/white-label OpenSight is the project's most important long-term
direction. The hosted architecture spec (`docs/hosted-architecture.md`, merged
2026-09-30) is the proposal record: tenancy model, isolation guarantees,
embedding/white-label API surface, D13-based scaling plan, operations, 17 open
questions (HQ-1–HQ-17), and phased rollout slices H0–H12. This decision
reconciles the old §2 non-goal ("hosted offerings are a deployment concern, not
a product goal") with the new direction.

**Decisions recorded 2026-09-30 (from spec §7):**
- **HQ-1:** one namespace per tenant. Each tenant gets exactly one member
  namespace initially; a separate opaque `tenantId` lifecycle record is kept so
  a future one-to-many relationship needs no schema rework. One external
  identity may hold memberships in several tenants; each session selects and
  verifies exactly one.
- **HQ-2:** the operator/administrator provisions tenants. The operator plane
  (tenant provisioning, suspend/resume/delete) is separate from the tenant plane —
  the analogue of AWS, where the account administrator subscribes and configures
  QuickSight. Self-service signup, if ever wanted, is a product layer whose
  backend calls the operator API.
- **HQ-12:** compatibility matching. Hosted tenancy, identity and embedding APIs
  match QuickSight's shapes and semantics by default — but never by weakening the
  tenant boundary: OpenSight namespaces keep scoping assets and metadata
  (QuickSight's account-scoped assets are weaker isolation and are not adopted),
  the `tenantId` lifecycle record stays, and refresh stays fail-closed.
- **HQ-15:** no D3/D12 change. The MIT/Apache-2.0 rule governs bundled code;
  operator-installed server infrastructure must be open-source and freely
  available (the PostgreSQL License qualifies; SSPL/RSAL/BSL-style terms do not).
  What OpenSight ships is the MIT-licensed `pg` client.

**Still open (sequenced by the rollout, not decided here):** HQ-3 (auth model),
HQ-4 (prepared-dataset sharing), HQ-5 (white-label scope), HQ-6 (anonymous
embeds), HQ-7 (session lifetimes), HQ-8 (workload limits), HQ-9 (custom domains),
HQ-10 (availability/recovery commitments), HQ-11 (D11 serverless vs D12/D13
executor reconciliation), HQ-13 (job ownership), HQ-14 (metering units), HQ-16
(source lifecycle), HQ-17 (asset templates).

**D11 relationship:** D11 (AWS serverless-first) stands as the deployment target.
The spec's Docker Compose reference is a local reference/test harness, not a
reversal of the cloud decision. HQ-11 subsequently confirmed the hosted DuckDB
executor; D-18 selects the first Lambda/Aurora deployment (see §11).

**Pilot scope (first hosted release):** H1 tenant metadata/migration, H2 verified
tenant sessions and provisioning, H3 durable sources and complete data
authorization, H4 tenant budgets and worker containment, H5 embed configuration
and appearance, H6 registered embed sessions and SDK evolution, H7 tenant
automation and durable job ownership, H8 single-node hosted reference and pilot
gate. Explicitly out of the pilot until their HQs are decided: anonymous embeds
(HQ-6), custom embed domains (HQ-9), multi-node operation (H9–H10), HA claims
(H12, pending HQ-10 targets).

**Status:** decided; H0–H12 are the plan. H0–H8 (hosted correctness foundation,
single-node) are buildable now; H9–H12 (shared artifacts, distributed refresh,
replica safety, supporting-service HA) wait on the Phase 5 scale-out triggers.

---

## 6. Phased Delivery Plan

### Phase 0 — Learn the format (current)
- [x] Ground initial archive/member schemas in the sanitized AWS real export; document observed layout in `docs/research/bundle-format.md`.
- [ ] Capture Tom's complex export (runbook below) for nonempty parameters, filters, calculations and more visuals.
- [x] Repo scaffold + provisional `bundle-parser` inventory of reconstructed JSON.
- [x] Recursive inventory validation, strict indexed access, public exports, regression tests and CI.
- [x] Separate query/render specification with five visuals, source/dataset definitions, CSV and SQL data oracles.
- [x] Synthetic local query-engine slice: typed row planning, DuckDB SQL/CSV execution,
  five visual result checks, semantic rejection/oracle tests and execution gates (D10).
- [x] Add the sanitized real export alongside unchanged reconstructions; implement observed resource dispatch and acceptance/preservation tests.
- [x] Confirm D2 (TypeScript) with the local spike; record the initial API action
  inventory in §3.2 (captured API contract and endpoint gates remain open).
- [x] Catalog the public definition API shapes and add separate provisional API
  type projections (§3.2); preserve existing parser/runtime behavior.
- [x] First local definition API slice (`packages/api`): plain `node:http` server
  with `GET /analyses/{id}/definition` and `/dashboards/{id}/definition` reading
  local `.qs` bundles/fixtures; PascalCase responses per the API catalog, unknown
  properties preserved; 18 HTTP-level tests. No auth, no AWS calls (D2).
- [x] First web renderer slice (`packages/web`): React 19 + ECharts 6 + Vite app;
  pure visual compiler (bundle definition → ECharts options) for pie/donut, bar
  and KPI; renders the sanitized real bundle and synthetic fixtures from
  precomputed results (no in-browser DuckDB); 50 compiler/fixture tests (D4).
- [x] Web/API definition integration: `packages/web` fetches live definitions
  from the local API (`VITE_OPENSIGHT_API_URL`, default `/api` proxied to the
  API server in dev); PascalCase → camelCase converter reuses bundle-parser
  types; chart data is pinned only when the live definition deep-equals a
  reviewed fixture (otherwise an honest definition-only notice). Fixtures mode
  stays the offline default. 36 new client/converter/preview tests; full
  HTTP → convert → compile loop verified end to end (369/369 tests green).

#### Runbook — capture a real export (at a PC with AWS CLI v2)

Goal: a complex sanitized real `QUICKSIGHT_JSON` bundle, with all dependencies and
capture provenance, to extend coverage beyond the simple AWS pie-chart sample.
Use `loadQsBundle` to inventory the archive; the synthetic loader remains separate.

Prerequisites: AWS CLI v2 with access to the QuickSight account. Pick the most
complex dashboard available — more visual types means better parser coverage.

1. Find the dashboard ID:

   aws quicksight list-dashboards --aws-account-id YOUR_ACCOUNT_ID --region YOUR_REGION

2. Start the export. `--include-all-dependencies` pulls in datasets, data sources
   and themes so the bundle is self-describing:

   aws quicksight start-asset-bundle-export-job \
     --aws-account-id YOUR_ACCOUNT_ID \
     --asset-bundle-export-job-id opensight-sample-1 \
     --resource-arns '["arn:aws:quicksight:YOUR_REGION:YOUR_ACCOUNT_ID:dashboard/YOUR_DASHBOARD_ID"]' \
     --include-all-dependencies \
     --export-format QUICKSIGHT_JSON \
     --region YOUR_REGION

3. Poll until `JobStatus` is `SUCCESSFUL`, then copy the presigned `DownloadUrl`:

   aws quicksight describe-asset-bundle-export-job \
     --aws-account-id YOUR_ACCOUNT_ID \
     --asset-bundle-export-job-id opensight-sample-1 \
     --region YOUR_REGION

4. Download promptly (the URL expires) into a private location. Sanitize the archive
   before keeping a fixture; retain relationships while replacing identifying values.
   Record capture date, export options, asset kinds, sanitization changes and checksum.

What happens next: compare the archive with the observed schemas in
`docs/research/bundle-format.md`, extend the distinct camelCase bundle types from
new evidence, and add acceptance/preservation tests. Keep API response captures in
separate contract fixtures. Retain existing regression fixtures and add complex
exports separately. Underlying test data must be provided separately; asset exports
do not contain it.

> **Public-repo hygiene.** This repository is public. Never commit real account
> IDs, ARNs, credentials, hostnames, or customer data. The commands above use
> placeholders (`YOUR_ACCOUNT_ID`, …) — keep it that way. Any real export kept
> as a fixture must be redacted first: replace account IDs/ARNs with example
> values and strip connection details.

### Phase 1 — Vertical slice

**Entry gate:** a sanitized real export with dependencies, provenance and observed
archive/member documentation (§3.1). This gate is **satisfied for initial import**
by the sanitized AWS sample. Complex-feature, export, API and source-conformance
gates remain open; synthetic regression tests do not establish those capabilities.

- Archive/resource dispatch and real acceptance/JSON preservation tests are implemented
  for the four observed types. Expand from complex exports and implement a production
  export adapter with AWS import verification before freezing archive types.
- Use `fixtures/renderable-sales/` as a provisional query/render specification for bar,
  line, ordinary table, KPI and pie visuals. Compare against the eventual real source.
- Compile the supported aggregation + static-filter query to DuckDB SQL, with typed
  binding, dependency/grain analysis and the D9 subset; reject unsupported features.
- Execute local CSV first, then Postgres live scans after D8's version-pin and remote
  query inspection gates. Document transfer costs and bounded fallback behavior.
- Apply §3.4 capability checks before the first query. Reject RLS/CLS-protected or
  unresolved datasets until enforcement exists; report located unsupported features.
- Implement separate metadata and definition actions from §3.2 only after pinning the
  SDK/service model and recording contract fixtures. Renderer uses definition actions.

### Phase 2 — Expression & interactivity
- Full calculated-field function library (grown behind conformance tests).
- General filters, parameters, controls, cross-visual filtering, drill-down; until supported, refuse affected execution (§3.4).
- Remaining visual types; theme support.

### Phase 1b — BI builder (authoring canvas) — NEW, pulled forward 2026-09-26

Tom: "This is what QuickSight looks like. We need to get the bi builder."
The definition explorer proved we can read and render definitions; the builder is
the product. The reference UX is the QuickSight analysis editor: fields panel,
visual-type picker, field wells, canvas with live preview.

**Builder v0 scope** (`packages/web`, new "Author" mode alongside fixtures/api):
- Dataset: the synthetic sales dataset (`order_id, order_date, region, category,
  revenue, profit`). Fields panel lists dimensions vs measures with types.
- Visual types: the five the compiler supports — bar, line, pie/donut, KPI, table.
- Field wells per type (click-to-assign, mobile-first; drag-drop later):
  bar → category + values; line → x-axis + values; pie → category + values;
  KPI → values; table → group-by + values. Wells show assigned fields, removable.
- Canvas: stacked visual cards (add / configure / remove / reorder). Each visual
  compiles live through the existing compiler — same preview, empty and error
  states as the explorer.
- Data boundary (same as API mode): precomputed fixture rows only; the query
  engine is not behind HTTP yet, so no live queries in v0.
- Save: authoring state serializes to camelCase bundle-format visual definitions
  (the compiler's input shape), validated against bundle-parser types; export as
  downloadable JSON; draft persists to localStorage.
- Out of scope for v0: drag-drop, filters, parameters, calculated fields, themes,
  grid layout, multi-sheet, undo/redo, server-side save.

**Acceptance:** well-assignment → definition serialization tests, compiler
round-trip on authored definitions, UI state tests; full suite green; single-file
demo rebuilt with the builder included.

### Phase 1c — Live query API — NEW 2026-09-26

Tom approved making builder data real: any field assignment should compute
actual aggregations instead of serving precomputed rows.

**Scope:**
- `packages/api` gains `POST /api/datasets/{datasetId}/query`. The request
  mirrors the query-engine `PlanRequest` (dimensions with optional MONTH
  granularity, measures with SUM/AVG/COUNT/MIN/MAX, static row filters) — an
  OpenSight-local shape, not the QuickSight API; documented as such.
- Dataset allowlist: only datasets with resolved local-CSV bindings (the sales
  dataset). Unknown or unresolved datasets → 404 with an honest message.
- Success → `{ columns, rows }`. Unsupported features → 422 carrying the
  engine's error code and message — an honest "can't compute", never silent
  wrong data. No auth in this slice (local dev); documented.
- `packages/api` depends on `@opensight/query-engine`. DuckDB native module
  runs on this machine; Lambda packaging stays a later D11 concern.
- `packages/web` Author mode: when wells are assigned, POST the query and
  render live rows; on 422 show the honest unsupported state; fixtures mode
  keeps precomputed rows for offline use.
- Static single-file demo keeps fixture rows in Author mode (no engine in a
  static file); the boundary is documented in the demo.

**Out of scope:** Postgres live scans (needs D8 gates), RLS/CLS, a
QuickSight-compatible query API shape, result caching, DuckDB-WASM.

**Acceptance:** API endpoint tests (200 / 404 / 422), web live-data path
tests, full suite green, demo rebuilt.

### Phase 1d — Builder v1 (QuickSight-parity authoring UX) — NEW 2026-09-27

Tom: "This still looks a long way from the quicksight analysis builder ui"
(with a screenshot of the QuickSight analysis editor). The v0 builder proved
the authoring loop; v1 closes the UX gap toward the reference: three-panel
layout, field-well pills, free-position canvas, sheets, pivot tables.

**Scope** (`packages/web` Author mode):
- **Three-panel layout**: left Data panel (dataset selector, field search,
  dimensions/measures with type icons, "+ CALCULATED FIELD" button); middle
  Visual build panel (visual-type gallery with icons, ADD, change-visual-type,
  field wells rendered as removable pills); right Properties panel
  (per-visual display settings; totals/subtotals toggles for pivot/table).
- **Free-position canvas**: drag + resize visual cards on a sheet grid
  (react-grid-layout, MIT). Layout persists per sheet in the authoring state.
- **Sheet tabs**: multiple sheets per analysis (add / rename / delete), each
  with its own visuals and layout.
- **Visual types**: add pivot table (compiler support: row/column
  dimensions, values, subtotals) alongside bar, line, pie/donut, KPI, table.
- **Calculated field editor**: dialog with expression text input; new field
  appears in the Data panel and is usable in wells (expression passthrough,
  same semantics as the bundle parser).
- **Filters (minimal)**: per-visual category multi-select filter pills;
  applied as static row filters through the live query API.
- **Top toolbar**: analysis title (editable), sheet actions, JSON export
  (existing), API/fixtures mode indicator.
- Keep from v0/v1c: live query on well assignment, localStorage drafts,
  downloadable JSON (camelCase bundle-format visual definitions validated
  against bundle-parser types), fixtures mode in the static demo.

**Out of scope for v1:** drag-drop field assignment (click-to-assign stays),
parameters UI + controls, cross-visual filtering, themes, undo/redo,
conditional formatting, server-side save, paginated reports.

**Acceptance:** layout/well/pill interaction tests, pivot compiler tests
(row/column/subtotal), drag-resize layout persistence tests, calculated-field
round-trip tests, filter application tests; full suite green; single-file demo
rebuilt with builder v1.

### Phase 1e — Bundle round-trip (import .qs → edit → export) — NEW 2026-09-27

The parser and the builder are two halves that don't touch. Round-trip makes
them one product: import a QuickSight asset-bundle export, edit it visually,
export it back out.

**Scope:**
- **Import UI** (Author mode): file picker + drag-drop for `.qs` ZIP files
  (also accept single bundle-JSON members). Parsed client-side with the
  existing `parseQsBundle` (`@opensight/bundle-parser` is already a web
  dependency). Zip bomb limits already in the parser apply.
- **Bundle → authoring state**: sheets become sheet tabs; visuals become
  cards with wells populated (dimensions/measures mapped to fields where the
  dataset resolves); parameters, filter groups, and calculated fields
  imported into their respective panels (read-only where v1 has no editor).
- **Import report**: modal listing what imported cleanly and what didn't —
  unsupported visual types or features are named honestly, never silently
  dropped.
- **Dataset binding**: imported visuals reference dataset ARNs/IDs we don't
  have. Unresolved bindings show an honest placeholder state; user can
  **remap a visual to the local sales dataset** (field-name matching where
  possible, manual well assignment otherwise) to get live data.
- **Export**: authoring state serializes to bundle-format JSON
  (camelCase, per-resource members per `STRUCTURAL_NOTES.md` conventions);
  **"Download .qs"** assembles a real ZIP client-side (MIT-licensed zip
  library — jszip or equivalent; verify license). Exported members validate
  against bundle-parser types.
- Static demo: import works fully client-side (no server needed); export
  downloads the file.

**Out of scope for 1e:** cross-account dataset resolution, theme import,
paginated-report visuals, parameter UI editing (display only), server-side
bundle storage.

**Acceptance:** round-trip tests (synthetic fixture `.qs` → import →
export → re-import; structural equality modulo documented extensions),
import-report tests (unsupported visual named, not dropped), ZIP assembly
tests (member paths/IDs consistent), dataset remap tests; full suite green;
demo rebuilt.
- Analysis authoring UI (basic).

### Phase 2a — Parameters & controls (interactive) — NEW 2026-09-27

Phase 1e imports parameters and filters into the builder as display-only.
Phase 2a makes them live: this is the slice of Phase 2 (Expression &
interactivity) that turns the builder from a static layout tool into an
interactive dashboard author.

**Scope:**
- **Control types**: dropdown (single + multi-select), numeric slider,
  date picker, text input — each bound to a declared parameter.
- **Parameter model**: extend the authoring state (string, number,
  datetime; single/multi-value per QuickSight semantics). Parameters
  created in the builder, imported from bundles, or both.
- **Wiring**: parameter values feed (a) visual filters as dynamic values,
  (b) calculated-field expressions referencing parameters, (c) control
  defaults and cascading (one control's selection narrowing another's
  options where the data supports it).
- **Controls UI**: QuickSight-parity controls strip above each sheet;
  add/remove/reorder controls; bind each control to a parameter.
- **Live update**: changing a control re-queries affected visuals through
  the live query API (debounced; parameter bindings validated against
  declared parameter types in the strict request allowlist). Fixtures
  mode recomputes client-side. Show a pending state on visuals while
  re-querying; never show stale data as current.
- **Import/export**: parameters/controls imported by the round-trip
  become live; export serializes them back to bundle format
  (parameters, filter groups referencing parameters, controls).

**Out of scope for 2a:** cross-visual filter actions (2b), drill-down
(2b), full calculated-field function library (2c), remaining visual
types and themes (2d), server-side parameter defaults.

**Acceptance:** control→parameter→filter→requery tests (live API and
fixtures mode), debounce and pending-state tests, parameter type
validation tests (bad bindings rejected), bundle round-trip tests with
parameters/controls, import-report coverage for controls; full suite
green; demo rebuilt.

### Phase 2b — Cross-visual filter actions & drill-down — NEW 2026-09-27

The second slice of Phase 2 (Expression & interactivity): visuals stop
being islands. Interacting with one visual filters the others, and
dimension hierarchies can be drilled.

**Scope:**
- **Filter actions**: click a bar segment / pie slice / table row, or
  brush a time range on a line chart, to filter other visuals on the
  sheet. Per-action configuration: which visuals are affected (all or
  selected), which fields the selection maps to. Clear-action control.
- **Drill-down**: dimension hierarchies (e.g. Year → Quarter → Month,
  Region → Country → City); drill up/down with breadcrumb on supported
  visuals. Hierarchies definable in the builder and imported from
  bundles where present.
- **Modes**: live query mode (actions/drill become query filters via
  the API) and fixtures mode (client-side recompute). Pending states
  while re-querying; never stale-as-current.
- **Honest states**: visuals that can't originate or receive an action
  (e.g. KPI as a target of a category filter it doesn't group by) say
  why, in the action configuration UI.
- **Import/export**: filter actions and drill hierarchies import from
  bundles and serialize back to bundle-format JSON (camelCase, per
  STRUCTURAL_NOTES.md conventions).

**Out of scope for 2b:** full calculated-field function library (2c),
remaining visual types and themes (2d), URL actions / navigation actions.

**Acceptance:** action→filter→requery tests (live + fixtures), drill
up/down/breadcrumb tests, hierarchy definition tests, bundle
round-trip tests with filter actions and drill config, honest-state
tests for non-participating visuals; full suite green; demo rebuilt.

### Phase 2c — Full calculated-field function library — NEW 2026-09-27

The third slice of Phase 2 (Expression & interactivity): calculated
fields grow from the v1 expression subset to the full QuickSight
function library, evaluated identically in every engine.

**Scope:**
- Implement the QuickSight calculated-field function catalog across
  categories: string, numeric, datetime, conditional (ifelse,
  coalesce, nullIf), aggregation (sum, avg, count, distinct_count,
  min, max, median, stdev, var, percentile), table calculations
  (runningSum, periodOverPeriodDifference,
  periodOverPeriodPercentDifference, percentOfTotal, difference,
  percentDifference), level-aware aggregations (sumOver, avgOver,
  countOver, minOver, maxOver with PRE_FILTER / PRE_AGG /
  POST_AGG_FILTER semantics), and type-conversion functions.
- One evaluator shared by the DuckDB path, the Postgres path, and
  the fixtures/client path so all three agree (cross-engine
  differential tests).
- Builder: function reference picker in the calculated-field editor
  with signatures and examples; syntax validation with
  QuickSight-style error messages.
- Bundle import: calculated-field expressions import verbatim;
  unsupported functions are reported honestly in the import report
  (named, per-expression) rather than silently dropped.

**Out of scope for 2c:** remaining visual types and themes (2d);
natural-language expression generation ("Build for me") stays a
Phase 4 investigation item.

**Acceptance:** per-function unit tests against documented QuickSight
semantics, cross-engine differential tests (DuckDB vs Postgres vs
client evaluator agree on the fixture suite), editor validation
tests, import-report coverage for unsupported functions; full suite
green; demo rebuilt.

### Phase 2d — Remaining visual types & themes — NEW 2026-09-27

The final slice of Phase 2 (Expression & interactivity): the visual
gallery grows to QuickSight's catalog and analyses get themes.

**Scope:**
- Renderer: add scatter plot, combo (bar+line), stacked 100% bar,
  area, funnel, gauge, treemap, heatmap, box plot, word cloud, radar chart, sankey diagram, waterfall chart,
  insight (autonarrative) visual, histogram, and geospatial (filled/point map — dependency-free or
  MIT/Apache-2.0 only; no commercial map tiles at runtime).
- Builder: all new types in the visual-type gallery with field-well
  definitions, live preview, and honest per-type capability notes
  (e.g. map needs geo fields).
- Themes: analysis-level theme (colors, fonts, background), the
  QuickSight "NEW LOOK" light/dark treatment, per-visual palette
  overrides; theme import/export in bundle JSON.
- Look-and-feel pass against `lookfeel-references/`: close the
  toolbar gap (File/Edit/Data/Insert/Sheets/Objects/Search menus,
  PUBLISH, FIT TO WIDTH affordances as honest stubs where no backend
  exists yet) and deepen the Properties panel (display settings,
  headers/cells/total/subtotal, row/column/value names, conditional
  formatting).

**Out of scope for 2d:** Q-style natural-language features (Phase 4);
pixel-perfect QuickSight CSS (ongoing).

**Acceptance:** compiler tests for every new visual type (options
shape + pinned-row rendering), builder gallery/well tests, theme
apply/round-trip tests, import-report coverage for unsupported
visuals, screenshot comparison against the 2c baseline and the
QuickSight references; full suite green; demo rebuilt.

### Phase 3 — Enterprise surface

#### Phase 3a — Scheduled refresh, email reports & alerts — NEW 2026-09-27

The first slice of Phase 3: analyses stay fresh and stakeholders get
notified without opening the product.

**Scope:**
- **Scheduled refresh**: per-dataset refresh schedules (interval,
  daily/weekly at a time, timezone-aware) against the DuckDB engine;
  refresh history and status per dataset; honest states when a source
  is unreachable (named error, last-good timestamp, never silently
  stale).
- **Email reports**: dashboard snapshots rendered server-side and
  sent via configured SMTP; per-user subscriptions with schedules;
  SMTP strictly via environment config — never in the repo, never in
  tests (stub transport in tests).
- **Threshold alerts**: alert rules on KPI/visual metrics (crosses
  above/below, percent change); evaluated on refresh; email
  notification first, webhook payload shape defined for later.
- All modeled as API resources (CRUD + run history) with validation;
  static demo shows honest "not configured / needs hosted API" states.

**Out of scope for 3a:** row/column-level security (3b), embedding
SDK, folders, sharing APIs (3c).

**Acceptance:** scheduler tests (fake timers), refresh history/status
tests, email assembly tests with stub transport, alert evaluation
tests, API resource validation tests; full suite green; demo rebuilt.

#### Phase 3b — Row/column security & namespaces — NEW 2026-09-27

The second slice of Phase 3: data governance. Until this ships,
protected datasets stay rejected (§3.4 fail-closed rule).

**Scope:**
- **Row-level security**: dataset rules mapping users/groups to row
  predicates; enforced in the query planner for DuckDB and Postgres
  paths (predicates pushed into SQL, never client-side); rule CRUD
  as API resources with validation.
- **Column-level security**: per-column grants (allow/deny) by
  user/group; denied columns rejected at query plan time with a
  named error, never silently dropped.
- **Namespaces**: multi-tenant namespaces for users, groups, assets;
  namespace-scoped asset listing and isolation tests.
- Enforcement tested against bypass attempts (direct query API with
  forged principals fails closed).

**Out of scope for 3b:** embedding SDK, folders, sharing APIs (3c).

**Acceptance:** RLS predicate tests (both dialects), CLS grant/deny
tests, namespace isolation tests, bypass-attempt tests (fail closed),
API validation tests; full suite green; demo rebuilt.

#### Phase 3c — Folders, sharing, embedding — NEW 2026-09-27

The final slice of Phase 3: asset organization and consumption.

**Scope:**
- **Folders**: folder CRUD as API resources; asset move/copy between
  folders; folder-level permissions inherited from namespace grants.
- **Asset sharing APIs**: share analyses/dashboards with users/groups
  (viewer/co-owner roles); revocation; share-listing endpoints.
- **Embedding SDK**: client-side SDK for embedding dashboards/visuals
  (URL signing, single-sign-on hooks as documented stubs against the
  3b principal model); embed URL generation endpoint.

**Acceptance:** folder CRUD/move tests, share/revoke tests, embed URL
signing tests, API validation tests; full suite green; demo rebuilt.

### Phase 4 — Parity & beyond
- Paginated reports, Q-like natural language (investigate, don't commit).
- Distributed query investigation (only if evidence demands it).
- Hosted reference deployment (Docker Compose / Helm) — superseded by the H0–H12
  rollout (D14); the single-node reference is slice H8.

**Tom's decisions, 2026-09-30:**
- Paginated reports: yes, eventually — future polish item, not a priority. Not queued as
  buildable work (do not file as an issue; the build loop would pick it up).
- Generative natural language: yes. Provider-config UI already ships (OpenAI, Anthropic,
  OpenAI-compatible; Bedrock stubbed pending AWS approval). Remaining work is a live API
  key + Bedrock/AWS decision, not new code.
- Hosted multi-tenant option: yes — the most important item and the long-term vision.
  Embeddable/white-label like QuickSight. Spec the hosted architecture first (tenancy model,
  isolation, embedding API, scaling plan), then slice into buildable issues. This overlaps
  the Phase 5 trigger ("decision to operate OpenSight as a hosted service").

### Phase 5 — Hosted correctness and serverless readiness

**Hosted release integration (frozen 2026-10-29):** Complete the deployment
boundary for the shipped invitation, authoring, publishing, sharing and reader
features (#150, #151, #152, #155), under
[D-86](docs/itd/D-86-serverless-authoring.md). Admit only their literal routes
and methods through the common viewer/gateway grammar and invocation gate.
Preserve trusted ingress, namespace checks, tenant authorization, revision
checks, durable analytical admission and invocation cancellation. The remaining
v1 dataset/source/folder/asset-management endpoints remain closed in Lambda.
**Superseded in part (#462, 2026-12-13):** the v1 folder, source and
asset-catalog endpoints are admitted through the same grammar and gate, so
the hosted MCP surface serves the full generated tool set; their handlers run
on the durable metadata/asset backends, and source retirement checks its
revisions and idempotency receipt inside the retirement transaction.

Invitation creation must prearm the existing durable dispatch recovery before
committing the invitation and an identifier-only `invitation-deliver` event in
one transaction. Only the worker decrypts the existing sealed invitation token
and sends email. Recheck tenant, inviter administrator role, membership and
invitation validity immediately before SMTP DATA. Use the existing execution
lease, bounded retry and ambiguous-send hold; uncertain sends never auto-resend.
Revoked/accepted/expired invitations and stale epochs cannot send. The request
role receives no SMTP credentials or new email permissions.

Use a shared SQL rate window per tenant and bounded ten-minute SQL retry
receipts scoped to deployment, tenant, namespace, user, method, path and key.
Concurrent reservations fail with a retryable named conflict; expired reservation
tokens cannot commit. Receipt completion and metadata mutation commit in the
same tenant transaction, including generated dashboard IDs, grants and deletion.
Replays recheck current authorization and data admission. Capacity includes
pending entries and complete JSON receipt bytes, with global/per-tenant caps;
capacity failures roll back the business write. Shared counters contain no
customer payload. Local server behavior retains its existing memory adapter.

Add owner-migrated receipt, capacity and rate tables plus a schema marker, with
tenant RLS, bounded runtime grants, readiness checks, backup/restore inventory
versioning and tenant-erasure cleanup. No runtime DDL or timers. Verify separate
invocations, concurrent keys, lost responses, transaction rollback, expiry,
revocation, cross-tenant denial and real PostgreSQL RLS. Exercise the real edge
and Lambda request adapter, not only the hosted HTTP server. Rebuild and compare
the demo; run the full root suite. Publish an attested master build, rehearse
the registered backup migration (including monthly usage), deploy through the
existing maintenance protocol, then verify hosted workflows and release state.

**Governed asset release integration (frozen 2026-10-31, #157, #160):** The
frozen owner migration must upgrade existing `h1_resources` kind and owner
constraints to admit `metric` and `prep-template`, using the same upgrade as
single-node metadata initialization. Preserve existing resources, links, RLS
and runtime grants; invalid kinds and nonempty owners for governed assets stay
rejected. Repeated migration is idempotent and a later migration failure rolls
back the constraint change. Verify the existing-database path on PostgreSQL and
SQLite, rehearse the registered backup migration, then deploy the attested
runtime with its matching viewer routes through the existing maintenance
protocol. Runtime requests gain no DDL privileges.

**Governed constraint maintenance (D-87, frozen 2026-10-31):** For this
additive upgrade on the already-current registered table inventory, preserve
the independent and SQL epochs when the only outstanding obligations are
explicitly inventoried, future, unclaimed object-cleanup events. Apply the
narrow exception in [D-87](docs/itd/D-87-preserved-cleanup-maintenance.md):
complete invocation drain, exact operation/plan binding, unchanged cleanup
protocol, registered pinned backup, transactional preservation checks and
watchdog remain mandatory. Preserve every cleanup event, schedule, deadline,
attempt, object reference and authority record. Reject other pending work or
inventory drift; do not shorten retention, force early cleanup, replay mail,
rewrite events or reuse this exception for restore. Rehearse the frozen
same-epoch path and failure/denial cases before promotion.

**Access-request maintenance (D-89, frozen 2026-11-01, #176, #177):** Extend
the fenced same-epoch procedure only for the registered authoring inventory's
additive `h8_access_requests` table, including nullable `notified_at`. Bind the
old and new inventory names and exact release bytes in the owner plan. Require
the deployed governed constraints, unchanged cleanup protocol, and only the
exact future, dispatched, unclaimed cleanup obligations. Before first freeze,
require the old inventory; after registered migration, require the new inventory,
an empty access-request table and operator-only CRUD grants without DDL. The
registered migration must preserve every old table and fail transactionally on
any drift. Keep both epochs and all schedules unchanged; advance the independent
registry revision with all backup history and authority retained. Rehearse the
inventory transition, idempotent receipt, rollback, grant denials and unchanged
cleanup envelope before promotion. Restore remains outside this exception.
After reopening, retain captured submissions; acceptance failure closes admission
for forward reconciliation rather than restoring over new requests. See
[D-89](docs/itd/D-89-access-request-maintenance.md).

**Ideas and analytics maintenance (D-92, frozen 2026-11-06, #178, #175):**
Extend the D-89 owner-only, same-epoch procedure from the exact access-request
inventory to that inventory plus `-ideas-v1`. The only schema additions are an
empty `h8_ideas` table and nullable `analytics_events.delivered_at`; preserve
existing analytics rows with a null delivery marker and all other rows exactly.
Bind both inventories, source releases, schema expectations and the unchanged
object-cleanup protocol in the owner plan. Keep the full drain, pinned registered
backup, exact future unclaimed cleanup/schedule checks, transactional migration,
receipt replay, runtime-grant verification and watchdog requirements. Rehearse
against the deployed schema, including existing access requests and analytics,
with explicit drift/failure cases. No signup/billing rollout or new runtime
configuration is included. After reopening, any failure requires forward
reconciliation so captured ideas, access requests and analytics are retained.
See [D-92](docs/itd/D-92-ideas-analytics-maintenance.md).

**Egress and AI receipt maintenance (D-94, frozen 2026-11-14):** Extend the
fenced D-92 procedure only from the ideas inventory to that inventory plus
`-egress-reservations-v1-ai-receipts-v1`. Add the three empty private tables
`h8_egress_reservations`, `ai_answer_receipts`, and
`ai_answer_receipt_reservations`, and extend the delivery-state constraint with
`dead`. Preserve old rows, metadata, objects and cleanup schedules exactly.
Verify private runtime grants, tenant denial, constraint validity and no runtime
DDL. Bind exact releases, inventories, configuration and independent epoch;
allow only the inventoried future unclaimed cleanup work. Preserve both epochs
and registry history under complete drain, pinned registered backup, transactional
migration, exact receipt replay and watchdog. Rehearse the deployed PostgreSQL
shape and denial/rollback cases before promotion. Keep billing/signup configuration
unchanged and Stripe in sandbox. After reopening, fail closed for forward
reconciliation rather than restoring over new writes. See
[D-94](docs/itd/D-94-egress-receipt-maintenance.md).

**Registered membership activity upgrade (#503, frozen 2026-12-22).**
Verify every source row against the registered snapshot before migration.
For upgraded membership rows and receipt replay, a previously absent
`h2_memberships.last_activity_at` must be SQL NULL. Preserve all existing
timestamps and all other fields exactly. A changed value must fail
transactionally, including on replay. Rehearse the previous hosted inventory
with populated memberships before activating the release.

**Access-request release packaging (frozen 2026-11-01, #176):** Include the
marketing page's existing Apple touch icon in the bounded, attested frontend
inventory. Verify that each local icon referenced by the marketing HTML is
packaged with its exact digest and image content type. Do not change the icon
artwork or expand packaging to arbitrary site files.

**Marketing release completeness (frozen 2026-11-06, #183–#187, #197):**
Include the existing `site/assets/og-image.jpg`, pricing, comparison pages,
committed documentation pages/styles and unlinked signup page/script in the
explicit bounded attested frontend inventory. Never recurse over arbitrary site
files. Package exact source bytes and media types; verify local page, asset,
Open Graph and Twitter image references and sitemap URLs resolve within that
inventory. Route only the named public directory indexes and scripts on the
marketing host, with canonical trailing-slash redirects; retain host isolation,
path rejection and app routes. Keep signup dark and all existing CTAs unchanged.
Verify the actual CloudFront functions and served artifact digests after cutover.

**Viewer rejection budget (frozen 2026-11-06, #199 release acceptance):**
The generated CloudFront viewer must reject unsupported paths before scanning
request headers, while preserving the shared path/header acceptance contract
and uniform 403 denial. This avoids spending the regex instruction budget on
large headers for requests that cannot be routed. Verify malformed paths,
large headers, every supported route family and forbidden provenance in the
actual CloudFront engine before deployment.

**Authenticated viewer budget (frozen 2026-11-27):** Generate route-family
dispatch and constant-time header-policy lookup from the same shared ingress
contract. Preserve exact method/path acceptance, UTF-8 ceilings, duplicate and
forged-principal rejection; do not replace the shared grammar with a second
allowlist. Verify realistic browser headers, bounded authentication values and
late-matching dashboard queries in the actual CloudFront engine with compute
headroom, then repeat live browser acceptance. A local pass alone is not edge
budget evidence.

**SR4c compatible release automation (frozen 2026-10-11):** The operator approved
public isolated CI, immutable release artifacts, private manual deployment via
dedicated OIDC roles, and an independently tested access shutoff. Implement
[SR4c](docs/phase5-sr4c-compatible-releases.md) under
[D-34](docs/itd/D-34-compatible-release-automation.md). This first recurring path
promotes only compatible application bytes, preserves the SQL epoch and durable
work after complete invocation quiescence, and excludes schema/infrastructure
changes. D-25's general migration/restore protocol remains separate. No local
operator credential or permanent AWS access key enters GitHub. A separate one-shot
AWS watchdog is scheduled fifteen minutes after preparation to stop an unfinished
deployment if the twelve-minute CI job disappears; AWS delivery can be delayed.
It never reopens admission. CI access recovery retains an explicit token-issue-time
cutoff so it cannot revive pre-recovery AWS sessions.

**SR4c help and release notes (#554, #555).** Preserve the approved
navy header, search field, sample exercise, topic lists, numbered guides,
enlargeable screenshots and dated release history. Link Help from the
marketing header and footer and from the standalone app without passing
workspace state or losing drafts. Preserve the technical docs URLs.
Publish public guides at `/help/<task>/`, the index at `/help/` and dated
changes at `/help/releases/`. Serve real links without JavaScript. Optional
search runs in memory without transmitting or saving terms. No tracking
on help pages. Escape constrained Markdown and check links, visibility,
article metadata, two or three related tasks and reviewed synthetic images.
Use the shared signed inventory for static routing and verify both hosts,
unknown routes, deployment and rollback boundaries. Use the verified
deployment date for each changed behavior. Keep dates pending when the
matching deployment is unverified. Publish only verified release entries.

Begin with access, first use and checking a sample answer, then cover
connecting data, building, sharing, embedding and asking about a dataset.
Distinguish hosted, self-hosted, sample and device-local behavior. Provide
member guidance on the Users page through authenticated GET
`/api/admin/help`, including namespace scope. Check current admin rights
before returning the guide or its image. Use no-store, omit the guide from
public assets, and exclude embedded surfaces. Test denied access, browser
navigation, keyboard use, phones and actual task outcomes. See
[IDD D-108](docs/idd/D-108-help-center.md) and
[ITD D-109](docs/itd/D-109-help-delivery.md).

**SR4c hosted notebook availability (#581).** The generated viewer and
gateway accept only query-free GETs for the notebook list, datasets,
detail and run history under `/api/notebooks`, including scoped reads.
After normal authentication the hosted API returns the existing JSON
`RESOURCE_NOT_FOUND` (404) notice contract (#285). No notebook operation
is enabled. Reject writes, run requests and unrelated paths at ingress.
During mixed-version rollouts an unreadable 403 on the on-demand list
probe also shows the unavailable notice. Keep authentication failures,
structured denials, item errors, outages and local or organization API
behavior unchanged.

**Notebook cell timing (local verification of #581).** On the local
and organization API, keep wall-clock timestamps for display. Measure
cell durations with a monotonic clock in whole milliseconds. A backward
clock adjustment must preserve successful and denied runs, with no
negative duration and no change to validation or data permissions.

**SR4c serverless admin routes (#573).** Apply the same route grammar at
the viewer and gateway, with or without the authenticated namespace prefix.
Allow GET and PUT on `/api/query-timeout/config` and GET on
`/api/admin/query-watch`. Only the watch GET may carry a query string.
Allow one each of `windowHours` (1–168) and `limit` (1–100) as canonical
positive decimal integers in either order. Reject duplicates, alternate
encodings, unknown fields and inconsistent gateway representations before
database access. Discard validated parameters before dispatch. After normal
authentication and scope checks, hosted requests receive 409 with
`QUERY_TIMEOUT_UNAVAILABLE` or `QUERY_WATCH_UNAVAILABLE`. No serverless
setting or timing history is created. Generate both viewer copies from
shared rules and test the full request path within CloudFront limits.

**SR4c public edge (2026-12-22).** [ITD D-107](docs/itd/D-107-marketing-edge.md)
extends the D-77 host boundary. An explicitly enabled www alias on the
marketing distribution uses a certificate covering all three hosts. Safe
public GET and HEAD paths redirect once to the fixed HTTPS apex. Classify
paths identically on both marketing hosts before redirecting. Use the final
trailing slash for known directory pages and preserve other public paths.
Drop query data. Return empty 404s on both hosts for reserved or unsafe
requests. Keep the application isolated.
Serve the exact packaged, script-free marketing 404 with status 404 for
unknown public pages, suppressing the body on HEAD. Bind that HTML into the
static viewer function at deployment. Require a full signed build for any
change to the error page, routing or file inventory. Deploy the #477
first-party initializer and the two narrowly allowed PostHog hosts together.
Test one eligible pageview with a sink and test the public experience with
analytics unavailable. Keep billing and mail in sandbox.

**SR4c release latency (2026-12-15).** [ITD D-105](docs/itd/D-105-release-latency.md)
amends ITD D-34, ITD D-77 and ITD D-78 for recurring releases. The full
repository test command remains the independent verification baseline.

- For application CI, compile shared outputs once per input set. Fan out the
  complete API file list across four independent Linux ARM64 workers and run
  the other suites alongside them. Fail on missing coverage or a failed group.
  Isolate caches by trust, run builds and tests offline after acquisition,
  and keep the isolated PostgreSQL run, infrastructure checks, audit, runtime
  startup, demo, site, inventory and signed master artifacts.
- A two-parent master push may reuse the successful test verdict of the same
  repository's PR on GitHub's exact merge tree. Verify workflow, triggering
  event, repository, head, base, parents, tree, successful required jobs and
  unchanged verification policy from GitHub metadata. Never consume PR bytes
  in a privileged build. Rebuild on master and attest the exact released
  source. Ambiguous, stale or missing proof, policy changes, direct commits
  and manual full builds require fresh tests.
- A strict diff limited to existing allowlisted marketing content and its
  documentation, checks or offline tour scripts may use a separate signed
  master marketing release. Require a delivered content change. Test the site,
  check source boundaries and verify all packaged paths, hashes and sizes.
  A verified help history update may accompany the existing release notes
  page and its existing guide pages. Require an append-only change to
  `docs/help/releases.json` and check the generated pages against that
  history. Keep other JSON inputs and inventory changes on the full path.
  Changes to routing, asset inventory, workflows, libraries, application,
  demo or infrastructure require the normal build. Keep a manual full build
  available. The convenience artifact has no promotion authority.
- Bind marketing approval to the exact attested manifest, deployed predecessor,
  private configuration and expiry. The pinned private controller takes the
  same exclusive operation lock, preserves the application and demo, verifies
  and backs up old bytes, writes only changed marketing files with HTML last,
  invalidates and verifies HTTPS content and host separation. Commit the
  composite pointer conditionally, retaining the runtime source, image,
  version, compatibility and configuration. Restore and verify prior bytes
  on failure. Keep the lock for uncertain commits or failed recovery. No
  runtime drain, invocation changes, SQL, new permissions or infrastructure.
- After independent operator approval, a single command revalidates the exact
  request, dispatches at most once and follows the correlated private run
  through bounded polling and AWS read-back. Restart from the saved receipt
  without redispatch. Require both expected sources and the current manifest
  before reporting success. No automatic approval, public AWS access or
  relaxation of migration, rollback or maintenance requirements.

**SR4c release requests and status (frozen 2026-10-15):** Implement
[D-78](docs/itd/D-78-release-requests.md). A manual public workflow verifies an
exact master build and records a deployment request, with no AWS identity or
private-repository credential. Requests and public statuses are informational,
never approval authority. The independent operator verifies the exact manifest,
compatibility, current release and private configuration, writes the existing
four-hour AWS approval, and dispatches the existing pinned private controller.
Persist a private single-use dispatch intent before dispatch; an uncertain
response requires reconciliation, never an automatic duplicate dispatch.
Correlate the private run with a unique request token without exposing its URL.
Only report deployed after run success and fresh AWS read-back of current source,
image, alias, configuration, admission and queue mappings with no active lock.
Publish only fixed status text, source/manifest digests and observation timestamps;
preserve separate runtime and marketing sources. Observations are dated control-
plane evidence, not continuous health monitoring. A changed compatibility hash
still requires separately reviewed maintenance; this path adds no migration,
restore, IAM permissions, database polling or new standing resources.

**SR3/SR4 completion (frozen 2026-10-15):** Implement
[D-79](docs/itd/D-79-cloud-delivery-acceptance.md) and
[D-80](docs/itd/D-80-maintenance-execution.md). Separate identifier-only IAM
replay from administration/migration. Report the independently configured worker
mail capability without exposing its secret to request execution. Use a private,
expiring synthetic acceptance plan and isolated SQL/queue/storage resources for
real report/alert rendering, IPv6 SMTP, authorization denial, duplicate/late
events and injected commit/send/ack failures. Never introduce a public bypass,
arbitrary SQL command or production bulk redrive.

Replace the plan/apply/migration/restore placeholder steps with bounded executable
controllers. Exact private configuration, source/tool/provider/state/plan digests
and independent approval bind every apply; acquire the shared operation CAS and
native state lock, refuse drift/staleness and hold uncertain partial changes for
reconciliation. Migration records transactional receipts and preserves existing
objects, references and monotonic authority. Registered encrypted backups bind
exact immutable objects and current key versions. Restore only into an isolated
target: verify independent registry history, advance external epoch/fence high
water marks, keep tenants/memberships/sessions/delivery held and refuse missing
or newer deletion evidence. A restore never opens production or implicitly
restores old state/configuration; cutover requires its own reviewed operation.
Public builds gain no cloud access. Live isolated drills and exact production
promotion evidence, rather than offline boolean fixtures, determine completion.

**Registered audit upgrade (issue #131, frozen 2026-10-18):** The maintenance
executor recognizes exactly two audit inventories: the deployed three-column
`h8_audit` with no marker, and the current seven-column table with the exact
version/checksum marker. All other required tables remain mandatory and owned.
Snapshot the actual recognized inventory, pin retained object versions, and
register its unchanged checksum before migration. A registered legacy snapshot
can migrate only the matching frozen source; only its committed receipt permits
retry against the upgraded schema. Verify unchanged schema markers, retained
rows, object references, audit history and request receipts before and after
DDL; reject foreign ownership, partial/unknown audit shapes, unexpected writes,
stale authority and mismatched receipts. Runtime roles gain no DDL rights.
An isolated held restore accepts only these exact registered inventories. Restore
legacy audit rows through the current column defaults while retaining the target's
verified audit marker; preserve all existing revocation/fence/hold behavior.
The fixed-plan maintenance runner reconciles an identical committed receipt on
retry and rejects conflicting evidence. **Receipt creation (issue #133):** attempt
the encrypted S3 conditional create (`IfNoneMatch: *`) before any receipt read.
After an uncertain or failed write, read the exact receipt once and require an
identical plan/registry/backup/result identity, ignoring only a boolean `replayed`
observation. Unreadable, absent or conflicting evidence fails closed; never
overwrite a receipt, infer absence from AccessDenied, or add bucket-listing
permissions. Test through the invocation adapter's normalized AWS errors.
Never use the empty-pilot bridge or
rewrite the release compatibility baseline to make an upgrade pass. Rehearse
the legacy-to-current path with retained data and objects on PostgreSQL, including
transaction rollback and the previous release's three-value audit INSERT.

**SR4c marketing cutover (frozen 2026-10-15):** Implement
[D-77](docs/itd/D-77-marketing-cutover.md). One existing private S3 origin and
CloudFront Free distribution serve the approved marketing page plus offline demo
on the apex and the hosted product on its app subdomain. Host-validated static
rewrites separate their object/cache paths; dynamic routes accept only the app
host. Preserve the API origin domain/certificate, exact ingress guards, WAF,
private storage, session/authority semantics and database settings. Package the
site and demo inside the attested frontend archive; publish a seven-day
`site-<sha>` convenience artifact with identical marketing bytes.

The initial operator-only cutover retains the currently deployed runtime image
and hosted frontend bytes. It adds only marketing files from a verified master
release. A distinct composite release record binds both sources, the exact
frontend hashes and resulting runtime configuration fingerprints; it does not
change the runtime compatibility fingerprint or claim a schema migration.
Review private saved infrastructure plans before applying them under the existing
CAS operation lock and fail-closed watchdog. Quiesce all four functions and both
queue mappings, allow admitted invocations to expire, change exact public-origin
configuration and artifact CORS, publish a fresh request version, then switch
both aliases and validate HTTPS, host isolation, MFA, uploads and queries before
CAS completion. An interrupted cutover remains held for explicit operator
reconciliation; rollback restores routing, origin configuration, CORS, alias,
smoke configuration and verified frontend bytes together. Ordinary code rollback
must retain a complete marketing bundle after cutover. Infrastructure apply,
restore and compatibility changes never become permissions of the code-only CI
role. Startup smoke may retry only the explicit empty startup request on bounded
503/WORKSPACE_STARTING or exact generic gateway-unavailable (503) and internal
server error (500) responses, as specified in [D-81](docs/itd/D-81-startup-readiness.md).
Six attempts spaced ten seconds apart require an eventual explicit ready response;
persistent gateway errors, authentication, authorization and business failures
remain failures.

The hosted-business trigger was met 2026-09-30 (D14), leading to the H1–H8
foundation and single-node reference. D-18 (2026-10-10) now selects an initial
Lambda/Aurora deployment with automatic idle pause. That activates the artifact
and coordination correctness work required by ephemeral/overlapping invocations,
even though demand-driven horizontal scale and HA have not been requested.

**Triggers and scope:**
- H1–H8 remain the shipped hosted foundation/reference; this design change does
  not alter the local reference runtime.
- H9/H10 become serverless-readiness prerequisites: durable Parquet artifacts,
  manifests, leases/fencing, invalidation, aggregate admission and durable job
  dispatch must work across process replacement and overlapping invocations.
  Do not use low traffic or reserved concurrency of one to claim replica safety.
- DuckDB executes analytics and reads artifacts; PostgreSQL holds authoritative
  metadata, security and coordination. No always-on coordination service is
  selected for the initial profile.
- H11 customer domains and H12 supporting-service HA remain unscheduled. No
  availability or recovery target is created by choosing managed services.

**Sequence:** SR0–SR6 in [AWS serverless readiness](docs/aws-serverless-plan.md)
cover detailed contracts, runtime, H9/H10 safety, background work, packaging/CI,
authorized AWS validation and pilot release. SR0 contracts are drafted and SR1
runtime composition shipped in issue #82; SR4a packaging and selected isolated
AWS evidence are now recorded in issue #83. SR2/SR3/SR4b remain to be built. The operator
approved continued developer preparation alongside an IPv6-first validation
plan. This does not authorize AWS resources or waive the remaining contracts.
Each build requires its complete approved contract first, including exact
transport/admission behavior
and dependency choices. The substantive existing H9/H10 isolation and failure
acceptance gates remain mandatory; this is not a packaging shortcut.

**Current handoff:** [SR2–SR4 developer work](docs/phase5-developer-handoff.md)
defines dependencies and local acceptance. SR4a supplies the minimal image,
isolated probe and IaC needed to review the
[AWS validation experiment](docs/phase5-aws-validation-plan.md); it can progress
alongside SR2 design. The experiment tests transport, SQL and idle/resume only,
with SR1's maintenance/storage guards intact. SR4b supplies full release
automation after the durable application interfaces exist.
[IDD D-26](docs/idd/D-26-idle-embed-reconnect.md) confirms the initial test
deployment's idle embed behavior: hide protected data no later than 45 seconds
after the last successful authority check (or session expiry, if sooner), without
background polling. Require explicit Connect and successful current authorization
before showing it again. Hidden/frozen pages cannot extend that lease. Preserve
HQ-7 and existing session/bootstrap rules. Specify SDK/client details before the
UI build; D-21's other transport/abuse choices remain draft.

**SR4a build contract (frozen 2026-10-10):**
[Lambda validation packaging](docs/phase5-sr4a-packaging.md) specifies exact
entrypoints, secret/configuration boundaries, probe commands, infrastructure,
operator harness and acceptance. Implement that contract on its own build branch;
do not change this specification within the build. Tooling and the explicitly
approved dependency exception are recorded in
[D-27](docs/itd/D-27-serverless-build-tooling.md). SR1's maintenance/storage guards
remain mandatory; this package does not implement SR2/SR3 or a public pilot.

**SR2 product decision and first build checkpoint (frozen 2026-10-10):**
[IDD D-28](docs/idd/D-28-serverless-upload-experience.md) confirms preserving
8 MiB files through direct transfer, asynchronous ingestion status, and an
explicit 1 MiB control JSON ceiling. No separate large-definition transfer path
is included in the initial deployment. The detailed D-22 protocol must retain
the existing parser limits and fail closed on ownership, expiry and integrity.
[SR2a coordination](docs/phase5-sr2a-coordination.md) freezes the first technical
checkpoint: SQL-authoritative admission, aggregate budgets, attempt accounting,
monotonic claims, lease/containment separation and fenced publication callbacks.
Implement it on its own build branch with no new dependencies. It does not wire
tenant compute, uploads or events into Lambda. Freeze subsequent artifact,
transfer and application-integration checkpoints separately before building;
SR1 maintenance/storage/dispatch guards remain until those contracts are complete.

**SR2b artifact transfer checkpoint (frozen 2026-10-10):**
[Bounded artifact transfer](docs/phase5-sr2b-artifact-transfer.md) specifies the
lossless Parquet format, contained native codec, invocation-private file handles
and immutable version/checksum-bound S3 protocol. This internal layer confers no
dataset authority and does not open application routes. Durable SQL manifests,
invalidation, storage/recovery obligations and the asynchronous hosted-cache
adapter are still required before runtime integration.

**SR2c authoritative manifests and hydration (frozen 2026-10-10):**
[Manifest authority and hydration](docs/phase5-sr2c-manifests.md) specifies atomic
refresh admission/invalidation, fenced ready/failure publication, retained object
history, bounded transitive dependency certificates and an asynchronous hosted
cache adapter. [D-29](docs/itd/D-29-manifest-dependency-validation.md) selects
read-time validation of complete dependency certificates instead of a background
descendant walk. Existing H3 security checks and H4 containment remain required.
The adapter requires an explicit storage-obligation callback before object writes;
SR2d/SR3 must implement that callback and upload/event orchestration before runtime
activation. No new dependency or cloud mutation belongs to this build.

**SR2d/SR3a upload and operation integration (frozen 2026-10-10):**
[Durable uploads and operation recovery](docs/phase5-sr2d-operations.md) freezes
the direct-upload protocol, prearmed event dispatch, storage accounting, immutable
file-source binding, operation cancellation/results, and hosted client integration.
It supplies actual runtime composition for supported data routes rather than
opening SR1 guards globally. [D-30](docs/itd/D-30-patched-spreadsheet-parser.md)
selects the maintainer's patched Apache-2.0 SheetJS distribution. The standard
Apache-2.0 S3 presigner uses the existing approved SDK/tslib dependency family.
H7 recurring-job/delivery integration, idle embed UI, public ingress and release
automation remain subsequent deployment work; unsupported routes fail explicitly.


**SR3 queue monitoring (frozen 2026-10-15):**
Issue #85's pilot monitoring uses four standard-resolution CloudWatch alarms:
one visible-message alarm for each work, recovery and Scheduler DLQ, plus one
metric-math alarm for the maximum oldest-message age of the work and recovery
source queues. The backlog threshold is 900 seconds for two of three one-minute
periods; each DLQ alarms above zero in one one-minute period. Missing metrics are
non-breaching because inactive SQS queues may stop publishing. These are service
metrics only: no Lambda, scheduled probe, SQL query, redrive or deletion action.
The four alarms reference five billable metrics (at most $0.50/month at the
published us-east-1 standard alarm rate before any free allowance). Initial alarms
are visible in CloudWatch only; no new email subscription or automatic recovery.
A separate monitoring OpenTofu root uses the existing encrypted, versioned,
locked private state backend, pinned tooling and exact deployment queue names.
Plans must contain exactly these four additive alarms and no other mutations.
Existing DLQ messages remain evidence; an alarm never grants replay authority.

**SR3b on-demand clients (frozen 2026-10-11):**
[On-demand browser and embed connections](docs/phase5-sr3b-idle-clients.md)
implements D-26's accepted hide-and-Connect experience.
[D-31](docs/itd/D-31-on-demand-clients.md) selects explicit finite startup,
serverless-mode session/status behavior, a conservative 45-second embed display
lease and the nonterminal SDK connection-required event. Preserve self-hosted
compatibility and all authentication/single-use boundaries; no automatic business
request replay. Ingress, infrastructure and release automation remain separate.


**SR4a initial public ingress (frozen 2026-10-11):**
[Initial public ingress](docs/phase5-sr4a-public-ingress.md) and
[D-32](docs/itd/D-32-initial-public-ingress.md) select the Free CloudFront profile,
private static origin, HTTP API custom domain and database-free authorizer.
Explicit edge-derived IP provenance and a separately throttled startup route
retain the existing fail-closed ingress checks. Private encrypted state owns
origin-secret configuration. This slice preserves the existing database and
defers public DNS cutover until actual application/tester acceptance.

AWS rejected both the original global/scoped WAF rules and the scoped IP-only
retry. The corrected profile uses one unscoped IP rule at 600 requests/5 minutes
and a stricter global HTTP API startup token bucket at 0.1 requests/second, burst
two. Thus static traffic counts toward the IP ceiling, and concurrent startup
attempts can wait for a token. URI scope-down eligibility remains unconfirmed;
actual ACTIVE/FREE acceptance is required. No paid plan is selected. Only an
owned, empty, rolled-back subscription stack may be removed for retry; all
serving/data resources and the DNS acceptance gate remain protected.

Live edge evidence confirms the managed policy supplies CloudFront viewer-address
metadata before the function runs. The selected viewer-function packaging drops
`CloudFront-Viewer-Address` before shared validation and derives the only trusted
peer from `event.viewer.ip`. A forged value is also discarded and cannot influence
identity; all other existing principal/proxy/private-header checks remain. Use
runtime 2.0 native UTF-8 byte counting to retain the shared 16 KiB limit within
edge compute. D-32 records the correction; origin authorization remains required.

**SR4b1 initial pilot activation (frozen 2026-10-11):**
[Initial activation](docs/phase5-sr4b1-initial-activation.md) and
[D-33](docs/itd/D-33-initial-pilot-activation.md) specify promotion of the existing
protected inventory, two bounded work/recovery consumers and private initial
owner/tester provisioning. Preserve the database, VPC and state; actual pilot tags
block legacy destructive cleanup. IAM-only administration plus current operator
authorization installs all schema checkpoints, atomically bootstraps two isolated
workspaces and performs a one-time, receipt-bound epoch-one admission transition.
Pilot HTTP authorizer/request reserved concurrency is four each, after live
throttling at the validation caps; workers remain two each and no provisioned
concurrency is added. Initial private migration validates schema ownership,
ensures only its private owner can inspect all tenants under FORCE RLS, proves
an empty epoch-one deployment, and sets the two existing runtime role connection
caps to eight without changing their authority. Preparation is transactional and
unavailable after bootstrap. Existing password/TOTP login remains mandatory. No onboarding mail or public setup
endpoint is introduced. Complete real HTTPS startup/authentication/upload/
ingestion/query/isolation checks and observe return to zero ACU before apex DNS.
The greater-than-24-hour pause/resume measurement is follow-up work, not a launch
gate; preserve the measured shorter pause and wake evidence without claiming
that the longer experiment is complete. This initial transition does not implement D-25's recurring release/rollback
or CI protocol.

**SR4b2 runtime row-lock correction (frozen 2026-10-11):**
[Row-lock privileges](docs/phase5-sr4b2-runtime-row-locks.md) correct PostgreSQL
locking under the non-owner runtime role. Three configuration tables gain a
constant, constrained lock column with column-only UPDATE for the operator;
application control/configuration fields remain read-only. A receipt-bound,
IAM-only initial repair applies this additive correction before accepted durable
work, without changing admission, epoch, identities or the activated application
image. A separately pinned administration image retains the existing private
function and permissions. Real PostgreSQL privilege/serialization tests and
browser acceptance gate DNS; D-25 general release/maintenance remains separate.

**SR4b3 initial ingestion memory correction (frozen 2026-10-11):**
[Initial memory budgets](docs/phase5-sr4b3-initial-memory.md) permits one
receipt-bound change from budget/configuration revision one to two in the initial
active deployment. Only the measured native execution memory fields change;
the existing 2 GiB Lambda allocation, concurrency, quotas, application image,
epoch, identities and durable work remain intact. The owner transaction holds
the admission control lock and refuses any live held admission. Actual 8 MiB
ingestion and query acceptance remain required before DNS.

**SR4b4 invocation preflight connection correction (frozen 2026-10-11):**
[Connection lifetime](docs/phase5-sr4b4-preflight-connections.md) closes both
preflight SQL clients immediately and handles checked-out client errors through
invocation cancellation. Retain the five-second SQL idle timeout. Before initial
DNS publication, permit one independently tested, protocol-compatible connection
repair image through a private provenance record binding the original activation
to the replacement image. Preserve original SQL activation receipts, epoch,
budgets, identities and queued work; initial administration commands then close.
Saved-plan and complete application acceptance gates remain mandatory.

**SR4b6 buffered request completion (frozen 2026-10-11):**
Implement [the request-completion contract](docs/phase5-sr4b6-request-completion.md).
The Lambda bridge marks its fully validated buffered IncomingMessage complete
before EOF; normal body consumption must not become client cancellation. Real
invocation/client aborts still cancel and reap work. Replace the pre-DNS pilot
application through an exact, private two-step provenance chain preserving the
original activation and connection repair. No SQL, protocol, deadline, quota,
allocation, authentication, endpoint or UI change. Verify a real hosted POST
query through the bridge and explicit cancellation, the full root suite, native
runtime smoke, unchanged demo and real AWS upload/query/isolation acceptance.

**SR4b5 pilot execution allowance (frozen 2026-10-11):**
[Execution allowance](docs/phase5-sr4b5-execution-budget.md) adds a private,
receipt-bound extension of only default/node active execution time, up to 90
seconds and within each invocation's existing platform deadline. Select 30 seconds
for the first measured correction. Serialize with admission, require no live held
attempt, preserve original activation provenance, and atomically advance matching
budget/configuration revisions. No memory, concurrency, quota, epoch or idle timer
change is included. Real AWS acceptance continues to gate DNS.

---

### Phase 5: upload storage diagnostics and AWS acceptance (#91)

Frozen 2026-10-15. The operator inspects one explicitly selected deployment,
tenant and namespace in a bounded, consistent read-only snapshot. PostgreSQL
uses numbered parameters, verified TLS with an explicit CA, connection/statement
deadlines and guaranteed socket cleanup. SQLite uses an actual read-only open.
Neither backend runs migrations or changes counters, pins, events or retention.
A private IAM-only Lambda entrypoint supplies the same diagnostic inside the
existing VPC, loads only the operator credential secret, and returns bounded
metadata; it has no HTTP route, scheduler, arbitrary SQL input or mutation mode.
Its temporary role and runner are removed after operator acceptance.

Usage distinguishes live referenced/pinned storage, active reservations and
cleanup obligations. Reclamation eligibility must use the collector's existing
reference/pin/operation/retention rules, including indefinite references. Report
the earliest eligible time only for actual pending cleanup; it is not a promise
of completed deletion. Fail closed on invalid references or overlarge reports.
Namespace-wide quota totals may be explained to an authorized uploader; detailed
object identifiers remain operator-only. The hosted upload error carries only a
validated bounded quota summary with named `USAGE_LIMIT_EXCEEDED`, and the web
client displays that summary. Other backend error details remain private.

Acceptance includes real PostgreSQL parameter/read-only/snapshot/cleanup checks,
hosted API and client error propagation, pins/live references, namespace
isolation, and a bounded live Aurora inspection. Inspect failed cleanup evidence
without deleting/redriving messages or adjusting the ledger. Any repair requires
a separately reviewed scoped protocol; inspection never performs repair. Keep
cloud identifiers and raw diagnostic evidence outside both repositories.

AWS acceptance correction (2026-10-15): the object collector classifies a verified
S3 HEAD absence (named NotFound/NoSuchKey/NoSuchVersion with HTTP 404) inside the
invocation-owned AWS call, before provider errors are sanitized. A missing latest
key can release an unbound reservation; a missing exact version after DELETE can
complete its existing fenced cleanup transaction. HTTP 403, unnamed 404, transport
failure, timeout and a successful HEAD remain non-proof. Other AWS failures retain
their sanitized named errors. Regression tests exercise the real InvocationAws
wrapper, quota release and duplicate cleanup. This corrects future collector
execution only; it does not revive expired events or authorize a ledger repair.

### Phase 5: bounded pilot SR3 migration release

Frozen 2026-10-15 under the operator's instruction to deploy the merged release.
[D-71](docs/itd/D-71-pilot-migration-release.md) defines a narrow recurring-operator
bridge for the additive SR2-to-SR3 transition. Promote the attested public image
and frontend without rebuilding them. The ordinary private CI compatibility guard
stays unchanged; record a new compatibility baseline only after the actual schema,
runtime configuration, application versions and frontend have been promoted and
verified together.

The bridge is IAM-only, temporary, version-pinned, VPC-local and has no arbitrary
SQL, public route, event source, quota adjustment or restore command. Validate a
digest-bound plan, expected current release/configuration and conditional operation
lock. Refuse live jobs, pending operations, nonexpired durable obligations, active
admissions, active artifact references or present artifact versions in this pilot
transition. Preserve expired outbox/DLQ evidence for separately reviewed recovery.
After stopping runtime admission/mappings and draining their hard timeout plus ten
seconds, advance the independent epoch record and SQL maintenance gate with an
operation-bound idempotent receipt. Never reuse the initial activation commands.

Before DDL, register a completed encrypted Aurora snapshot with the operation,
schema/source identity, empty artifact-version inventory, key-version references,
authorization/deletion audit digest and independent epoch record. Retain the
snapshot for seven days; it is held evidence, not an automatically eligible data
restore. A restore requires the separately reviewed D-25 authority reconciliation.
No object pins are needed only because this transition refuses present versions.

Run the existing additive serverless migration in one advisory-locked transaction;
commit its checksum-bound receipt and audit atomically. Verify runtime grants and
tenant denial of the private execution tables. Keep source definitions, users,
quota gauges, object records and retry/fence high-water marks unchanged. Reopening
requires the exact operation/advanced epoch, verified candidate promotion and an
independent watchdog; ambiguous failure retains closed admission and the operation
lock. No automatic down-migration, old-state restore, blind redrive or IAM widening.

Operator promotion retains exact prior code/frontend/configuration receipts, updates
the worker's existing SMTP references, promotes the selected application artifact,
runs bounded authenticated upload/ingestion/refresh/query/isolation checks and records
the real resulting release/configuration by CAS. Only then release the lock and
validate the private CI preflight against the new baseline. Generic infrastructure
apply, data restore, live-email fault drills and expired cleanup repair remain
separate tasks; their absence does not justify claiming those issues complete.
Tests cover stale/replayed commands, drain requirements, atomic migration receipts,
restricted grants and failure-held gates; full root tests remain required.

## 7. Repository Layout

```
opensight/
├── SOLUTION_DESIGN.md        # this file — the living design doc
├── README.md
├── LICENSE                  # Apache 2.0 (proposed, D6)
├── package.json              # workspace root (proposed: pnpm + Turborepo, D7)
├── docs/
│   ├── research/             # bundle format notes, API surface inventory
│   └── adr/                  # decision records spun out of this doc
├── fixtures/                 # synthetic regression specs + sanitized real export
├── packages/
│   ├── api/                  # QuickSight-compatible REST API (Phase 1)
│   ├── web/                  # React renderer + authoring (Phase 1)
│   ├── bundle-parser/        # observed ZIP import + separate synthetic inventory
│   ├── query-engine/         # planner + expression compiler on DuckDB (Phase 1)
│   └── cli/                  # opensight import/export/validate (Phase 1)
└── conformance/              # round-trip + fidelity tests (Phase 1+)
```

---

## 8. Conformance & Testing Strategy

**Running today:** Node 24+, `npm ci`, `npm run build`, `npm test`. CI runs build and
the full suite on pushes/PRs. TypeScript stays strict with `noUncheckedIndexedAccess`;
a consumer typecheck and runtime import exercise the public package exports. Tests
cover the checked-in summary/CLI output, omitted sheets and optional fields, malformed
nested objects with JSON paths, union cardinality/parameter variants, rich-text titles,
and preservation of unknown properties through a synthetic JSON round trip. The
render fixture checks source/field/layout linkage and executes handwritten reference
SQL against deterministic CSV in Node's in-memory SQLite. Those independent checks
establish data-oracle consistency. `@opensight/query-engine` additionally compiles all
five visuals and executes generated parameterized DuckDB SQL against that CSV,
comparing ordered rows and SQL shape to `expected-queries.json`. Tests cover each
semantic case, row-expression typing/dependencies/cycles, aggregation/null/filter
ordering, multi-dimension grain, CSV validation and malformed/protected/unsupported
inputs. Deferred semantic references also run in DuckDB as test-only oracles with a
calendar-date syntax adaptation; planner and executor must still reject those features.
Public-entry consumer typechecking and a native-version/extension lock check run with
the package tests. Root `npm test` includes both workspaces. These are local regression
tests, not renderer, QuickSight result or remote-pushdown conformance.
The parser also accepts the real four-member `.qs` fixture, checks IDs, camelCase
pie field wells and summaries, and preserves every member's JSON through test ZIP
repacking. Located malformed-member and ZIP error regressions, public camelCase
consumer typechecks and fixture account/ARN hygiene checks cover this import boundary.

**Required as the corresponding runtime is implemented:**

1. **Archive acceptance/round trip:** load the sanitized real export, dispatch every
   observed resource, then export and compare member structure, unknown fields,
   omitted properties and dependency references. Initial acceptance and test repacking
   pass for the AWS sample; a production exporter and AWS reimport remain pending.
2. **Semantic conformance:** compare every enabled calculation and evaluation stage
   with captured QuickSight results. Include missing periods, nulls, zero denominators,
   row/aggregate ratios and filter ordering; deferred cases must cause execution errors.
3. **Rendering fidelity:** render the five fixture visual types and compare with
   QuickSight screenshots/data (tolerance-based visual equivalence).
4. **API contracts:** compare separate metadata and definition endpoints with recorded
   requests/responses against the pinned SDK/service-model revision (§3.2).
5. **Execution gates:** verify unsupported filters/parameters block their full scope,
   unsupported dependencies block dependent visuals, and RLS/CLS/unresolved policies
   block query, preview, caching and data export from the first runnable slice.
6. **Postgres integration:** pin binding/core/extension versions and capture actual remote
   queries, row/byte transfer, fallback costs and result equivalence (D8).

---

## 9. Open Questions

| ID | Question | Notes |
|---|---|---|
| OQ-1 | Project name | **Decided 2026-09-26: OpenSight.** "QuickSight" is an AWS trademark — not used in the name. The name is crowded on GitHub (6+ unrelated repos: cash-flow forecasting, marketing analytics, brand AI-monitoring, YOLO image annotation, video analytics, k8s manifests; none BI-related), but repo names are per-account so this does not block us; revisit only if discoverability becomes a problem. Rejected: "openquick" (active samuellawrentz/openquick collision + trademark-adjacent to QuickSight); openprism / openpulse / openlantern / openlumen (all crowded); OpenMeridian / OpenAperture / OpenFathom (clear on GitHub, but Tom preferred opensight). |
| OQ-2 | Real bundle samples | **Initial import unblocked:** sanitized AWS sample and observed schemas checked in. Tom's complex export still needed for nonempty calculations/parameters/filters, additional visuals, security and other resource types. |
| OQ-3 | Auth model for Phase 1 | Start simple (local users + API keys)? OIDC from the start? Leaning simple-first, OIDC in Phase 3. |
| OQ-4 | Which QuickSight API version to track | Exact SDK revision + service-model checksum and recorded contracts required **before endpoints** (§3.2); no API implementation yet. |
| OQ-5 | Geospatial visuals | ECharts maps vs. dedicated mapping lib — decide in Phase 2 when visual coverage expands. |
| OQ-6 | Numeric and temporal source semantics | D10 uses DOUBLE arithmetic and date-only UTC input. Capture QuickSight null/COUNT/rounding/overflow and timezone behavior before enabling production semantics, division or broader timestamps; choose an exact decimal contract if required. |
| OQ-7 | Local engine lifecycle and budgets | Per-query in-memory instances suffice for small trusted fixtures. Define cancellation, source/result byte limits, pooling/cache freshness and a trusted policy resolver before exposing execution through an API. Local security assertions must never come from imported assets. |
| OQ-8 | Deferred semantic enablement | Obtain captured results for period gaps, zero/null division and row versus aggregate ratios; until then these cases remain planning errors, even though their proposed reference SQL has local oracle tests. |

---

## 10. How This Document Evolves

- Small updates: edit in place, add a changelog row.
- Big decisions: write the options/reasoning here first; spin out a full ADR in
  `docs/adr/` only when the discussion outgrows a section.
- Every phase kickoff re-reads this doc and updates statuses (`proposed` → `decided`,
  unchecked → checked).
- Nothing here is precious. When we learn something that contradicts it, we change the
  doc first, then the code.

---

## 11. Deployment (AWS) — serverless direction, 2026-10-10

**Confirmed direction:** [ITD D-18](docs/itd/D-18-serverless-development-deployment.md)
selects Lambda + API Gateway, a private S3/CloudFront frontend, Aurora Serverless
v2 PostgreSQL metadata with zero-ACU auto-pause, and private S3 analytical artifacts.
The first audience is an operator and an authorized test agent. The objective is
low idle running cost and automatic wake-up; cold-start latency is acceptable.
Skip the interim EC2/Fargate deployment. No monthly budget or AWS resource
creation is authorized by this design change.

**Detailed phase specification:** [AWS serverless readiness and development
deployment](docs/aws-serverless-plan.md), proposed for review. It defines SR0–SR6,
acceptance evidence and unresolved implementation gates. This section supersedes
the original free-tier/RDS-first plan and its assumptions that the hosted API was
stateless and DuckDB would be removed from production.

**Next deployment review:** prepare the
[isolated validation plan](docs/phase5-aws-validation-plan.md) with IPv6 egress
and S3 gateway access, one private zero-to-two-ACU writer and IAM-only test
functions. D-19 selects this as the candidate to validate, with no automatic NAT
or interface-endpoint fallback. Review the exact image, IaC, IAM diff, cost and
cleanup plan before provisioning. A platform-only experiment does not complete
SR5 or authorize canonical DNS/TLS/public ingress changes.

**Required behavior:**
- The hosted web application loads independently of database compute. A bounded
  startup flow handles Aurora resume without blindly replaying writes or MFA.
- Invocation-scoped database connections, durable artifact/claim/admission state
  and externally triggered jobs replace H8's lifetime connection, ephemeral
  cache authority and interval scheduler. Keep all current isolation semantics.
- Native DuckDB, uploads/results, HTTP deadlines and worker cancellation are
  validated against the deployed Lambda platform before release.
- Terraform and GitHub Actions use reusable public modules/builds and private
  environment/deploy control with OIDC. Credentials, state, plans, backups and
  account-specific configuration never enter public source or build artifacts;
  secret values and state are excluded from both repositories.
- A reviewed egress plan and itemized estimate account for network services,
  database idle tails, storage, secrets, requests and backups. Free-tier credits,
  zero total idle cost and automatic budget enforcement are not assumed.
- Deployment follows a reviewed resource plan and explicit authorization.
  Migrations, alias/frontend promotion, rollback and fail-closed restore are
  tested; no auto-deploy from public merges is implied.

**First engineering gate (SR0):** resolve networking/email reachability, trusted
proxy/wake handling, upload reservation and durable claim contracts. The detailed
plan may not invent successful transport or weaken tenant roles to close a gate.
Local builds remain subject to AGENTS.md's network rules; AWS validation is a
separate, authorized activity. Publishing still follows the Git Database API
workflow, with workflow-file permissions checked before publishing `.github` files.

## 12. Issue #11 — multi-input dataset preparation (decided 2026-09-29)

This additive contract extends the existing version-1 prep pipeline. Existing
string input IDs and explicit right-column aliases retain their behavior. Right
outer joins already exist; this work completes reusable inputs and join editing.

**Input references and graph.** `PrepPipeline.input` accepts a connected source ID
(string) or `{dataset: dataSetId}`. A join's `config.source` accepts either of those
or `{step: stepId}`, referring only to an earlier step in the same pipeline.
The preceding step is always the left relation. Earlier results, including joined
results, may also be reused on the right. The canvas derives one input node per
unique source reference, with labeled connections to the main input or consuming
join(s); previous-step references connect to that step, not a fabricated source.
There is no separate editable inputs registry or duplicated pipeline data. Raw
source IDs, dataset IDs and step IDs occupy distinct reference namespaces. Moving
or deleting a referenced step leaves an explicit invalid-reference error until
repaired. Append, pivot and unpivot configuration/semantics are unchanged.

**Reusable prepared datasets.** Dataset references resolve to the current saved
pipeline owned by the authenticated user in the same namespace, never to cached
rows. The compiler expands them as SQL relations without inner preview limits or
datetime formatting. Dependencies are validated on every preview/save, including
steps after the selected preview stage. Missing/deleted/expired sources,
protected bindings, cycles (including replacing a dataset with a self-dependent
version), and cross-engine/connection combinations fail closed with named errors.
Expansion is bounded to 16 nested datasets and 500 total transformation steps per
compilation; each distinct dataset is compiled once. Cycles/invalid earlier-step
references use `INVALID_PREP_PIPELINE`; expansion limits use
`PREP_LIMIT_EXCEEDED`. Trusted host bindings still authorize every physical leaf.
References carry no connection strings, table names, authorization assertions or
cache settings, allowing future host-side source resolution for #12 without
pretending caching is available now.

**Join keys and outputs.** Inner, left, right and full outer equijoins accept one
or more `{left,right}` key pairs combined with AND. Keys must have identical prep
types (including INTEGER versus DECIMAL); users can add Change type explicitly.
Missing columns/type mismatches use `PREP_SCHEMA_MISMATCH` with the key and types
identified. Repeated identical key pairs are invalid. SQL null keys never match;
duplicate keys multiply rows. All left columns are retained, with null extension
for unmatched right rows. Right keys are retained only through the chosen output
mode; keys are never implicitly coalesced.

A join specifies exactly one output mode: existing nonempty
`columns: [{column,name}]`, or `prefix: 'right_'`, which includes **all** right
columns (including keys) in source order with that literal prefix. No automatic
suffixes or silently omitted columns. Generated names must satisfy the existing
128-character limit, and the combined schema must contain at most 256 columns.
Duplicate/case-ambiguous names (including collisions with left columns) fail with
`PREP_SCHEMA_MISMATCH`; explicit aliases can resolve them. Prefix is nonempty.

**Editor and hosted API.** The source picker distinguishes uploaded/connector
sources, saved prepared datasets, and earlier steps. Join keys show column types
and visible named validation errors while editing. Users choose prefix-all or
explicit aliases and can inspect resulting names before applying. Applying a
valid join automatically previews that stage through the existing hosted preview
endpoint before saving, bounded to 100 displayed rows (API maximum 500). The API
source listing includes owned prepared dataset summaries with derived columns;
unavailable dependencies report an availability error code. Saving persists only
pipeline metadata. Static-demo sample schemas permit multi-input configuration
and export, but live previews/saves say “Needs hosted API.” Dependency updates are
resolved afresh; the editor refresh action reloads source and dataset metadata.

**Portability and verification.** JSON and `.qs` import/export preserve all typed
references, join modes and step order; imports grant no source access. Bundle
members keep unrelated properties. Dependency datasets must be saved/rebound on
the destination host; importing a bundle does not automatically save them.
Verification includes all join types, composite/null/duplicate keys, mismatched
and missing keys, collisions and bounds, self/previous/prepared joins, subsequent
transforms, parameter/preview isolation, actual DuckDB-versus-Postgres (PGlite)
execution, authenticated API ownership/cycle/expiry checks, UI editing/errors and
bundle round trips. Rebuild the static demo and compare screenshots with available
references; record limits honestly. No new dependency, AWS call, merge, publish or
issue closure is part of this build.

## 13. Issue #12 — Blaze prepared dataset execution (decided 2026-09-29)

**Scope and modes.** Owned, saved prep datasets gain host-side `DIRECT_QUERY` or
`BLAZE` execution settings, separate from portable pipeline metadata. Existing
simple pipelines default to direct. Blaze is an ephemeral, in-process columnar scalar
store on the self-hosted API; no service, extension download, new dependency or AI
provider is involved. This implements the in-memory slice of D8, superseding its
proposed Parquet storage for this slice. Restart preserves configured modes and
intervals when the prep metadata store is configured, but never persists rows or
claims that a previous process's cache is ready.

**Issue #15 materialization contract.** Cross-source joins and advanced prep steps
(`pivot`, `unpivot`, `append`, `aggregate`) MUST materialize through Blaze before
serving saved output rows or visual queries. Single-source simple pipelines may
continue compiling to live SQL. The host checks the saved dependency graph:
advanced steps in reusable pipelines cannot bypass this rule; distinct connected
source IDs or distinct cached dataset inputs count as separate sources. Reusing
the same source or an earlier step alone does not make a join cross-source.
Save, dependency changes and startup promote required datasets to Blaze (manual
refresh by default), without automatically executing the pipeline. Selecting
DIRECT_QUERY for a required dataset fails with `BLAZE_MATERIALIZATION_REQUIRED`;
output routes enforce the rule independently. Execution status and prep controls
explain the requirement. Bounded draft previews remain available for editing and
validation; they do not publish dataset output or satisfy materialization.
Existing cross-engine limits still apply: materialize PostgreSQL inputs separately
before joining them to file/cached inputs in the local engine.

**Materialization and reads.** Manual refresh executes the complete saved pipeline
(including joins/aggregations, without a preview limit), normalizes typed output,
and publishes a complete snapshot only after validation and bounds checks. Source
results are consumed in bounded batches, with SQL scalar-size guards before driver
transfer. Cached query execution uses the existing shared visual planner/evaluator;
supported numeric/string/datetime fields retain shared semantics. Boolean columns
remain available in prep/cached previews and joins; the existing visual query
surface rejects unsupported Boolean fields by name. Direct queries execute the
current pipeline against its source, subject to the same bounded result intake.
`POST /api/datasets/:id/query` supports owned prepared datasets and returns explicit
execution provenance; `GET /api/datasets/:id/execution`, `PUT` on that resource
(`mode`, `intervalMinutes`, null disables scheduling), and `POST .../refresh`
manage execution. `GET .../rows` returns at most 100 output rows and provenance.
The existing `/prep/preview` always previews a draft's source execution and labels
any cached dependencies; it is not a read of the root dataset's Blaze snapshot.
The reserved fixture ID `sales` cannot be saved as a prepared dataset.

**Honesty and failure.** Every cached result carries mode, cached flag, snapshot
refresh time and dependency refresh times. Direct results with cached join inputs
identify those inputs and never claim all-live data. Status exposes last success,
row count, accounted bytes, state and named errors. Running refreshes block reads
(`BLAZE_REFRESH_IN_PROGRESS`); failed refreshes drop readable rows and block reads
(`BLAZE_REFRESH_FAILED`, with a safe cause code; invalid definitions use
`BLAZE_PIPELINE_INVALID`). There is no fallback to source or stale rows. Missing,
evicted or invalidated snapshots use `BLAZE_NOT_READY`, `BLAZE_EVICTED` or
`BLAZE_INVALIDATED`. Last-success timestamps are diagnostic history, never evidence
that an unavailable cache is readable. Switching direct discards the snapshot.
Saving/deleting a pipeline or changing its mode invalidates dependent snapshots;
generation checks prevent a concurrent refresh from publishing obsolete output.

**Limits and refresh scheduler.** Environment-only server limits default to
`OPENSIGHT_BLAZE_MAX_BYTES=67108864`,
`OPENSIGHT_BLAZE_DATASET_BYTES=16777216`,
`OPENSIGHT_BLAZE_MAX_ROWS=100000`, and
`OPENSIGHT_BLAZE_CELL_CHARS=16384`. Configuration must be positive safe integers,
with dataset capacity no greater than total capacity. Storage charges schema,
column slots and conservative scalar/string overhead (UTF-16), not just JSON
payload size. A single global intake reservation bounds simultaneous materialize
and direct-query intake; overlaps refuse with `BLAZE_BUSY`. Least-recently-read
snapshots are evicted until that reservation fits; the snapshot being refreshed
is released first. Oversized output refuses with `BLAZE_DATASET_TOO_LARGE`, never
truncates or publishes a partial snapshot. SQL execution keeps the existing
10-second timeout and DuckDB memory/no-spill limits. Accounted store capacity is
not an operating-system RSS limit: bounded driver batches, existing upload staging,
SQL working memory and evaluator/result copies have separate overhead, documented
for operators. No unbounded source result arrays are collected before checking.

Intervals are whole minutes, 1–525600, or null. The existing in-process one-second
scheduler checks due datasets, runs refreshes serially, coalesces missed intervals,
and sets the next due time from completion (also after failure); manual success or
failure resets that interval. No overlapping refresh or catch-up storm. It starts
with the API listener and stops on close; scheduled execution rechecks the owner's
current build capability. Restart begins empty and schedules the first refresh one
interval after startup. Manual refresh is available immediately.

**Reusable inputs and security.** This extends §12's direct-only dataset resolution:
a trusted host binding may substitute a ready Blaze snapshot for a dataset relation.
The existing `{dataset: id}` join API stays unchanged. Cached inputs run as bounded
temporary DuckDB relations using their stored schema; no source scan or pipeline
expansion occurs across a cache boundary. File/direct and cached joins, including
all-cached joins whose original sources were PostgreSQL, run locally. A direct
PostgreSQL relation mixed with a cached relation still fails the existing
cross-engine check; materialize both sides first. Ownership/namespace resolution,
protected-source refusal and graph validation remain fail-closed. Cache metadata
from HTTP bodies or imported bundles never grants access. Root refresh revalidates
its current pipeline and resolves dependencies anew. Source expiry does not erase a
valid standalone snapshot, but a refresh fails visibly if its sources are missing.

**UI and verification.** Prep shows mode, schedule, manual refresh, status, refresh
time, row count and a labeled cached-output view. Source pickers/canvas show execution
mode and cached dependency times. DatasetHeader accepts prepared dataset identity
and execution metadata for data-panel use while retaining the existing local sample
badge and sales flow; attaching arbitrary prepared datasets to the analysis editor
remains outside this issue's publication scope. Static mode disables hosted controls
and says “Needs hosted API”; its sample import is explicitly offline. Tests cover
full output, shared query semantics, source-free reads/joins, isolation/bypasses,
refresh failure and invalid pipelines, bounds/LRU, invalidation/races/restart and
fake-timer scheduling. Rebuild and screenshot-compare the demo; refresh affected
README screenshots. The sweep owner handles the hero GIF, merge, publish and issue
closure; this branch does none of those actions.

## 14. Issue #18 — prep divergent paths: branching from a single step (decided 2026-09-29)

This additive contract extends the version-1 prep pipeline from §12. Existing
linear pipelines validate and execute exactly as before; branching is opt-in
per step. QuickSight's new experience supports divergent paths — up to 5 paths
from a single step (e.g. one cleaned table feeding both an aggregate path and a
detail path). OpenSight adopts the same 5-path fan-out cap and a stricter
explicit-output model instead of QuickSight's implicit main-path selection.

**Graph model.** A step may name its left input explicitly via optional
`from: string` on `PrepStep`, referencing an earlier step in the same pipeline.
Default (unchanged): a step's left input is the preceding array element, and the
first step reads the pipeline input. Branching is any deviation from that
default — two or more steps whose resolved left input is the same step, or a
step whose `from` is not its immediate predecessor. The join right-side
`{step: id}` references from §12 keep working alongside `from`.

**Validation (fail closed).** `from` must name a step that appears strictly
earlier in `steps[]` — cycles are impossible by construction. Unknown,
later-or-equal-position, or self `from` references fail with
`INVALID_PREP_PIPELINE`; a first step may not carry `from` at all. Moving or
deleting a referenced step leaves an explicit invalid-reference error until
repaired, exactly like §12's join step references. Each step's left input is
resolved independently of array position, so array order must remain
topological (a step after its `from` and after any join-source step ref).
Disconnected steps — branches that feed nothing and are not the output — are
allowed and render as detached branches, not errors. At most **5 direct
downstream consumers** per step (resolved left inputs plus join right-side
`{step:}` refs); violations fail with `PREP_LIMIT_EXCEEDED`. `from` reuses
earlier results and never counts against the 32 import-step budget.

**Output selector.** Optional pipeline-level `output: string` names the output
step; default is the last step in array order (today's behavior). `output` must
name an existing step, else `INVALID_PREP_PIPELINE`. The compiler selects the
output stage for saved output and full-pipeline execution; the existing
`through` compile option remains the per-preview override (an explicit `through`
wins for that preview, otherwise `pipeline.output ?? last step`). Deleting the
output step resets `output` to the new last step. For Blaze materialization
(§13/#15), the mandatory-materialization rule is evaluated on the output path;
advanced steps on non-output branches keep bounded draft previews but never
publish saved output.

**Compilation.** Each step still compiles to exactly one CTE; shared upstream
stages are naturally reused by multiple consumers, so branching adds no new
compilation machinery beyond resolving each step's left input from
`from ?? previous step`. All steps still compile (not only the output path) so
every stage keeps valid columns and previews. Stage metadata (`stages[]`)
already keys previews by step id, so each path previews independently with no
schema change. Dialects, 50-step, and 500-expanded-step budgets are unchanged.

**Editor and hosted API.** The canvas renders the transformation graph as a DAG
(nodes: input + steps; edges: resolved left inputs) instead of the current
strictly ordered list; join/append secondary-source connections keep their
existing labeled rendering. Each step node offers **Add branch** (appends a new
step with `from` set to that step) and **Set as output** (moves the output
marker). The output step carries an explicit Output marker; selecting any step
previews that stage independently. `from`, fan-out, and output validation
errors surface as visible named errors and fail closed on save/preview. Static
demo permits branching configuration on sample schemas; live previews and
saves say “Needs hosted API” as today.

**Portability and verification.** JSON and `.qs` import/export preserve `from`
and `output`; the validator runs on import and grants no source access.
Verification: linear-default regression (byte-identical plans), `from` chains,
5-consumer cap (including join right-side refs), invalid `from` variants,
output default/override/delete-reset, delete-referenced-step repair errors,
import/export round trips, actual DuckDB-versus-Postgres execution of a branched
pipeline, UI branch creation/DAG rendering/per-path previews/output marker
moves/error states, bundle round trips. Rebuild the static demo and compare
screenshots; refresh the README hero GIF and affected feature screenshots —
branching changes user-visible UI. Update `docs/data-prep.md` (branching
semantics, output selector, the 5-consumer limit row). No new dependency, AWS
call, merge, publish or issue closure is part of this build; the sweep owner
handles those.


### D-94 held-maintenance correction (2026-11-14)

The egress/AI-receipt transition also adds nullable text access-request columns
`notify_claim_token` and `notify_claim_expires_at`. Follow the narrowly scoped
registered-backup normalization and immutable runner reconciliation specified in
[D-94](docs/itd/D-94-egress-receipt-maintenance.md). Every original row value remains
exact and newly added values must be null; all other preservation gates remain.


### Phase 5 dependency maintenance (2026-11-29; #349–#354)

Integrate the requested Dependabot dependency updates while retaining exact lockfile
resolution, permitted licenses and the approved tslib exception. Keep the action
inventory synchronized with the pinned setup-node workflow reference. Every embed
build, including the API build in a clean offline checkout, prepares the existing
pinned fixture files before bundling a full-app surface. This generates local
fixtures only and preserves fixture hash validation and hosted security behavior.
Verify the combined dependency tree with the full root test suite and rebuilt demo.

### Phase 5 hosted cold starts and release completion (#443, #473)

After trusted ingress validation, serve the three fixed MCP discovery documents
and the access-request OPTIONS response without opening SQL. Use the canonical
configured origin and the same discovery metadata and marketing CORS policy as
the hosted server. Reject foreign preflight origins and unsupported preflight
methods or headers. Keep tenant data and authorization behind readiness.

Allow the initial database connection up to 18 seconds for sign-in, restore,
MCP protocol and OAuth operations, access requests and anonymous embed entry
points. Keep the gateway deadline for business requests and the existing
cleanup reserve. Report a transient pre-dispatch wake as WORKSPACE_STARTING
with Retry-After. Never replay credentials, mutations or application requests.
Keep the explicit startup contract, ordinary three-second connection budget
and Aurora auto-pause policy.

Keep the generated CloudFront function within the engine's regular expression
budget for analysis reopen (#471) and other admitted paths with browser headers.
Validate all header names and values, including late malformed fields, with the
same duplicate, control-character, byte, principal and origin restrictions. Test
the generated bytes in the CloudFront engine before promotion.

Allow the CI build job 75 minutes for the full offline suite, isolated Postgres,
runtime packaging, export and artifact upload. Preserve the audit, publication
and provenance requirements. Verify a complete master build and publication.

### Phase 5 runtime workspace packaging (#473)

After the offline production prune, package the root dependency tree and
each shipped Node workspace's own installed dependencies at their original
relative paths, including symlinks. A missing workspace dependency directory
is normal for a fully hoisted workspace. Preserve manifest coverage for
nested files. Exclude workspace sources, test tools and the non-runtime
Python shim. Verify resolution of both a nested package and a hoisted
package from the packaged workspace, then import the actual Lambda entry
with the Lambda Node flags before publishing the image.

### Phase 5 AWS/GitHub readiness (2026-11-21; #110, #117, #209, #236)

Before the next deployment, complete the existing operator handoffs using the
bounded contract in [ITD D-95](docs/itd/D-95-operator-readiness.md). Add a pinned,
read-only dependency-audit job to CI; publication depends on both audit and build.
Separate the SMTP sender address/verified identity from the budget-alert recipient,
with only the exact sender and verified destination identity ARNs required by SES
and unchanged fixed FromAddress/Recipients restrictions,
retaining the one-recipient SES sandbox IAM restriction. Provision inbound support
and privacy aliases using private parameters, SES receipt rules, encrypted private
S3 retention, and a least-privilege Lambda forwarding only to the approved owner.
No account IDs, recipient addresses, credentials, DNS selectors, or mail contents
enter source control. Keep Stripe and SES sandboxed.

Static app/marketing/demo responses receive an enforced CSP: same-origin scripts
without unsafe-inline/eval, inline styles required by React/ECharts, same-origin
frames, self/data/blob images, self/blob media, no objects/base overrides, and
connect only to self, the configured app origin and exact approved artifact-bucket
HTTPS origins. Preserve dynamic API/embed headers and per-session frame policy.
Package the hosted demo's single inline module as a separate bounded, hashed
manifest member; the downloadable offline HTML remains self-contained. The
existing demo's exact script hash may be allowed only during migration.

Verify rejection/boundary tests, full root npm test, isolated PostgreSQL, rebuilt
hosted/demo packages, real-browser CSP behavior, DNS/mail delivery and exact AWS
readbacks. Merge with phase history and changelog, publish through the Git Database
API, then deploy the newest attested release under the existing independent
approval, maintenance/compatibility, rollback and live-acceptance gates.

### Operator transition: retry counters and analytics quarantine (D-96)

The authorized latest-release deployment uses registered maintenance for the
unchanged egress/AI-receipt table inventory. Add nonnegative delivery cumulative
attempt/retry counters with exact legacy backfill, and nullable analytics
quarantine state. Preserve every other value, object, cleanup obligation, epoch
and recovery entry. D-96 specifies snapshot normalization, PostgreSQL rehearsal,
exact cloud authority, ITD D-95 sender fingerprint recording and attested promotion.
No arbitrary compatibility relabeling, billing activation or startup DDL bypass.


#### ITD D-95 Free-plan CSP correction

The existing CloudFront Free plan rejects custom response headers policies.
Preserve that plan and its managed security headers. Enforce the generated CSP
with a viewer-response CloudFront Function on the two static frontend behaviors
only, preserving viewer-request functions and all dynamic API/embed headers.
The function changes only CSP; conflicting response-function associations fail
closed. Origin error responses of 400 or higher keep managed headers because
CloudFront does not invoke viewer-response functions for those responses. See
[ITD D-95](docs/itd/D-95-operator-readiness.md) for the measured restriction and checks.

### Operator transition: MCP and hosted refresh (D-100)

Deploy the authorized latest release through the registered maintenance bridge
described in [D-100](docs/itd/D-100-mcp-refresh-maintenance.md). Preserve existing
rows, retry counters, cleanup schedules, recovery history and the external epoch.
The schema additions are the four MCP authorization tables, hosted refresh-token
table (#332/#282), and #334's `migration-import` resource kind with a required
member owner. Route `/.well-known/oauth-*` through one uncached API CloudFront
behavior in both infrastructure entry points, keeping four ordered behaviors
plus the default within the Free plan budget. The API edge admits exactly the
three MCP discovery paths and rejects other wildcard matches before origin
access. A retry after a committed additive migration captures the actual current
inventory in a fresh registered snapshot and preserves all authentication rows
and prior migration receipts under a new operation. Preserve static CSP, SMTP
configuration and sandbox restrictions. Rehearse the additive migration and
failure rollback, bind the exact release and helper bytes, and require fresh
backup, held promotion, browser/authentication checks and final readback.


### Lambda module startup and recorded forward recovery (D-100)

The bundle importer resolves compression through explicit Node/browser module
entry points. Validate the packaged Lambda handler with experimental module
auto-detection and require-module disabled before release and promotion. Do not
turn on experimental Lambda flags. D-100 permits a recorded return to the prior
verified runtime after a post-reopen startup failure only when exact snapshot
comparison proves no application writes, excluding only this operation's known
control/audit/receipt changes; preserve the current database and all history.

### Phase 5 — OpenSight homepage product tour (#93, #452)

The homepage opens on a silent, looping product story. Follow one sales
question from a business user's regional comparison through checking the
numbers to an analyst asking Ask O for a dashboard, reviewing the proposed
charts and choosing whether to add the sheet. Give evaluators a direct path
to try the demo. Keep the approved product identity, comparison, licensing,
feature and access copy available on the page.

Record real OpenSight interactions against synthetic orders in an isolated
hosted test workspace. Label the example AI responses and distinguish the
hosted generative workflow from the offline demo. No production data, live
model calls, fabricated interface, new tracking or external media service.
Use legible close-ups, action captions and pointer movement. The MP4, WebM,
poster and companion GIF use the existing first-party asset paths.

Make the inline tour easy to pause, replay by chapter and enlarge. Respect
reduced motion, data saving, visibility and deliberate pauses. Provide a
static fallback, native controls without script and an equivalent written
walkthrough. Check desktop and phone layouts, playback, keyboard access,
failed media and the rendered data against the captured example. Product
behavior, the offline demo and the release process stay unchanged.

## Phase 8 — AWS database connectivity and scoped warehouse reads

Follow [ITD D-110](docs/itd/D-110-cloud-sources.md). Distinguish finding an
endpoint, connecting to a service, and successfully running a governed read.
Record the evidence for each separately. No automatic provisioning, account
scanning from the app, billable probes or changes to production defaults.

* Continue using PostgreSQL, MySQL and MariaDB for their matching RDS engines,
  including Aurora PostgreSQL/MySQL and supported Multi-AZ clusters. Keep
  Aurora discovery scoped to that family. Add server-only, region-scoped
  Redshift discovery for provisioned clusters and Serverless workgroups
  through their own SDKs. Classify only usable endpoints for manual Redshift.
  Apply the RDS deadline, pagination, cancellation, least-data, error and
  environment-name rules. Never infer credentials or automatic permission.
  Require TLS identity and chain verification for remote MySQL and MariaDB
  source and library reads. Preserve explicit plaintext loopback test setups.
  Document the RDS trust bundle and hostname requirement.
* Add source reads for Athena and Snowflake to the hosted source API, gallery
  and preparation path. An explicit, operator-owned grant names one tenant,
  namespace and user, connector, schema, table, typed columns, optional
  tenant column and environment references. Enabling remote work requires
  explicit operator cost consent. The request supplies only a grant ID,
  connector ID and policy. Pin the approved target, reject changes, recheck
  scope on access, and keep secrets and provider details off the wire.
  Grant removal must deny existing bindings including cached reads.
  In the source picker, let authors search by RDS, Aurora or Redshift
  Serverless and show the matching engines. For Athena and Snowflake show
  only authorized source choices, a cost warning and setup guidance.
  The browser never collects credentials for these operator grants.
* Use the existing hosted work budgets and version checks for direct reads,
  join samples and refresh. Validate policy, projection and identifiers
  before I/O. Bind row rules and AND the immutable tenant predicate.
  Bound time, rows, values and pages. Abort on cancellation, unexpected
  schema, overflow or partial results. Reuse local preparation and guarded
  cache semantics. Preserve existing file-only sharing restrictions. Keep
  warehouse-backed serverless responses inline until chunk retrieval can
  independently revalidate the grant. Refuse oversized responses.
* Use Athena's workgroup scan cutoff and checked result destination with
  the server credential chain. Allow an explicitly selected existing
  federated catalog for simple unquoted identifiers only. No catalog setup,
  arbitrary SQL or fallback to the default catalog on error. For Snowflake,
  use one generated read over the SQL API with a fixed account HTTPS origin,
  OAuth, explicit database, warehouse and role, typed binds, bounded polling,
  partition checks and cancellation. This source adapter does not imply
  unrestricted visual SQL support.
  Require Athena engine version 3 for hosted reads. Check returned execution
  identity, output and catalog against the grant, accepting the service's
  case variants of the default catalog. Refuse changing decimal metadata.
  Require unambiguous uppercase Snowflake schema, table and column names
  so account-specific quoting rules cannot silently select another object.
  Preserve the case of data values and reject failed partition envelopes.
* Exercise real driver boundaries offline, scope/revocation failures, prep,
  direct/cached reads and discovery. Publish a coverage guide distinguishing
  native, federated and unverified paths. For this phase use only previously
  captured or no-charge control-plane evidence. Obtain explicit approval
  before enabling or testing anything that could incur a charge.

### Phase 8 follow-up — Connect a personal Snowflake table (D-111)

* Distinguish a new connection from choosing an approved table. In Create
  data source show locally bundled product marks or distinctive connector
  artwork beside accessible product names. Never fetch an icon at runtime.
  Hosted builders can connect directly to Snowflake even in an empty
  workspace. Keep saved sources available, omit empty selectors, and explain
  the hosted requirement in the demo. Preserve D-110 operator grants.
* Collect a unique source name, public org-account identifier, warehouse,
  database, role, schema, table or view and a masked programmatic or OAuth
  access token. Use standard unquoted identifiers normalized to uppercase.
  Explain charges for the test and future reads, require explicit consent,
  and run only on **Test and connect**. Show success and discovered fields
  before a separate action to open preparation. Provide actionable, redacted
  errors. Never cache, log or echo credentials. Clear them on success or exit.
* On the existing hosted source PUT, require a non-embed builder and
  personal credentials. Never consult operator grants or process environment
  for this path. Restrict requests to the validated public Snowflake account
  over HTTPS. Use the existing bounded SQL API transport for one generated
  SELECT * FROM the quoted schema and table with LIMIT 0. Validate the
  result envelope, supported types and unambiguous uppercase columns.
  Recheck authority, cancellation and revisions before atomically saving
  an owner-scoped v6 binding and encrypted settings and token. Fail closed
  on collisions or failed probes. Never accept client SQL or inferred fields.
* Enforce the binding through preparation, direct reads, cache and retirement.
  Keep results inline and exclude embeds and sharing. Respect the existing
  network boundary. Verify with offline provider responses, negative access
  tests, a rebuilt demo and a hosted UI fixture. No live provider tests or
  paid infrastructure changes without separate approval.

### Phase 8 follow-up — Personal database connections (D-112)

* Extend D-111 to PostgreSQL, MySQL, MariaDB, manual Redshift, Athena
  and Snowflake. Preserve approved operator sources, the Snowflake v6
  save API, local file uploads and the honest demo. In the hosted picker
  offer a new connection or an available saved source. Show connection
  management from Data sources. Only standalone authenticated builders
  can enter credentials or use personal sources.
* Show provider fields, a charge warning and affirmative consent before
  testing. Keep secrets in memory only during setup. Never echo, log,
  persist in the browser, forward on redirects or automatically retry.
  Test credentials and let users browse databases, schemas where supported,
  tables and views. MySQL and MariaDB use database as schema. Athena uses
  a configured catalog and database. Allow exact names for restricted
  catalogs. Bound lists at 200, signal truncation, discard stale choices,
  and distinguish empty results, unsupported metadata and connection errors.
* Use server-generated statements or provider metadata requests only.
  Support PostgreSQL (including compatible RDS and Aurora), MySQL
  (including compatible RDS and Aurora), MariaDB and Redshift provisioned
  or Serverless via a public DNS hostname, standard database port,
  username and password. Require verified TLS, reject private and special
  destinations, pin a validated address for each connection and verify
  the requested hostname. Keep the existing network closed by default.
  Document operator-controlled IPv6 database egress for the serverless
  deployment. Do not change deployed networking or provision services.
* Athena takes explicit personal AWS credentials including optional session
  token, region, workgroup, catalog and S3 output location. Enforce existing
  workgroup limits, engine and output controls, with no ambient AWS identity.
  Snowflake keeps the pinned public account, warehouse, role and token.
  Test and browse through budgeted authenticated POSTs without storing
  settings. Accept no caller SQL, provider URLs or client-inferred columns.
* Validate the chosen table or view on save, then atomically seal one
  owner-only table binding with discovered fields, fixed scope and target.
  Keep v6 for Snowflake and use v7 for the other personal sources. Guard
  reads, caches, and inline results through the existing runtime. Deny
  embeds and sharing. Preview at most ten rows on explicit request in
  setup and offer **Create dataset** through data preparation. Warn that
  previews and later reads may incur charges even when row counts are low.
* Let owners test replacement credentials and update them in place only
  when the destination and columns match. Preserve source IDs and dependent
  datasets. Check versions and authority, invalidate obsolete cached reads,
  and retire with confirmation and secret removal. Keep old credentials
  intact on failure. Preserve unrelated session and grant behavior.
* Exercise synthetic provider and access checks, real local drivers where
  possible, full tests and browser walkthroughs. Refresh docs and screenshots.
  No live cloud tests or paid changes without explicit approval.

### Phase 5 follow-up — Release verification and connector readiness (D-116)

Extend SR4c (D-105) and the personal connection flow (D-112) for #86 and #578.

* Run independent root `npm test` on a clean, isolated offline build. Permit
  the operator to reuse that successful local run for up to 24 hours across
  commits with the exact same Git tree, verified build inputs, runtime and
  test recipe. Keep private evidence outside the checkout, check integrity
  and completeness, reject dirty or unsafe inputs and support forced reruns.
  Missing or invalid evidence requires a fresh run. Keep the separate TLS
  PostgreSQL check, CI and signed master build independent.
* For exact PR test reuse, distinguish the two generated CloudFront viewer
  files from verification policy. Require ordinary modifications to both
  copies alongside generator inputs, identical bytes across copies and
  candidate revisions, and successful independent regeneration in the PR
  audit. Repeat the check on master. All other policy changes and ambiguous
  evidence still take the full route. Keep marketing routing unchanged.
* Load the Data page catalog once per mounted access scope. Share it with
  the dialog, overlap independent reads and compose once where supported.
  Discard stale results on access or navigation changes and refresh on
  explicit reload and source mutations. Hosted builders can start a new
  connection while saved sources load or fail. Show status and retry,
  preserve edits on completion and retain existing saved-source selection
  when available. Keep demo, embedded and role restrictions and explicit
  provider consent.
* Bound hosted source discovery metadata work independently of source
  count. Reuse validated records and principal and build checks only within
  one request. Batch final revision and expiry checks, preserve publication
  guards, ownership, visibility and embed rules, and expose no secrets.
* Before activation, exercise the packaged hosted frontend offline in
  Chromium with a synthetic session and deliberately delayed catalogs.
  Require all six connection forms and logos, preserved input, recovery
  and no duplicate discovery or provider calls. Fail the build on errors.
  Keep live acceptance, backup, migration, maintenance, rollback and
  network controls unchanged. Measure local checks separately from the
  next observed deployment.
* Verify the hosted invitation lifetime in the five-role HTTP test
  against the same controlled clock as the authentication fixture. Require
  exactly seven days for every role even if the host adjusts its clock
  during the request. Keep production time and all access checks unchanged.
