---
status: ✅ Confirmed
owner: Tom Esposito
date: 2026-12-03
labels: [idd]
---

# IDD D-104 — Bring-your-own renderer (Highcharts)

## Purpose

Record Tom's 2026-12-03 ruling of Q1–Q8, all option (a), for the
bring-your-own renderer work shipped as issues #412–#414. This file is the
approved scope against which future source-loading and licensing changes are
evaluated; the implementation notes live in
[the tenant renderer doc](../tenant-renderer.md).

## Scope

The renderer seam, the external (customer-supplied) renderer target, its
loading sources, the tenant setting and license attestation, export
rendering, and the testing bar for a new compile target.

## Out of Scope

Hosted external rendering (v1 is self-hosted only; hosted support is a
follow-on decision), naming a renderer source in the admin UI/API (a
follow-on slice noted in `docs/issue-414-gap-notes.md`), and any change to
D4: ECharts stays the default and the only bundled renderer.

### ✅ IDD D-104 — May a customer render visuals with their own commercial chart library instead of the bundled ECharts renderer, and under what limits?

#### CONTEXT

A customer with an existing Highcharts license asked to use Highcharts as
the visualization renderer on top of the OpenSight platform and engine,
instead of the built-in ECharts renderer. OpenSight already has a grammar
(the visual definition) and a compiler: `compileVisual` turns a definition
into a compiled visual, and the engine, governed queries, security, and the
Insight and forecast computations sit above that seam and do not depend on
the renderer. A second renderer is a second compile/render target for the
same definition, not a second grammar and not an engine change.

Two constraints shape the answer. The repo rule is MIT/Apache-2.0
dependencies only, and Highcharts is commercial, so it can never be bundled
or served by OpenSight: the customer supplies the library and the license,
and OpenSight ships only an adapter, present but inert until a tenant
configures it. And the customer's existing license probably does not cover
this use as-is: under Highsoft's published terms an Internal license covers
only the licensee's own internal applications on their own servers, and an
OEM license is required when Highcharts is used in a product distributed to
or hosted by customers, which includes a platform that lets third parties
build or deploy dashboards. The clean case is a customer self-hosting
OpenSight for internal use; anything hosted, or dashboards served to the
customer's own customers, points at an OEM conversation between the
customer and Highsoft. That step is theirs, but it has to be said plainly
up front.

#### THE PROBLEM

How may a tenant use an externally supplied commercial renderer without
OpenSight bundling proprietary code, weakening script-source trust, or
taking on the customer's licensing obligation?

#### OPTIONS CONSIDERED

| Question | Selected option (a) | Alternatives |
| --- | --- | --- |
| Q1: Form | ✅ **A pluggable renderer seam: ECharts built in, plus a tenant-configured external renderer, with Highcharts as the first supported target** | (b) A Highcharts-specific hard-coded exception; (c) no renderer option, ECharts only |
| Q2: Deployments in v1 | ✅ **Self-hosted deployments only; hosted tenants stay on ECharts until the licensing and script-trust questions have a hosted answer** | (b) Self-hosted and hosted from the start |
| Q3: Loading | ✅ **The tenant admin configures it: files the customer places in their own deployment, or Highsoft's official CDN at a pinned version with an integrity hash verified before execution; no other script source is accepted, and the library is never bundled** | (b) The admin pastes any script URL; (c) bundle Highcharts behind a configuration flag |
| Q4: Coverage | ✅ **The core chart kinds (bar, line, area, pie/donut, scatter, combo) render through the configured renderer; any other kind falls back to ECharts for that visual only, and the authoring surface shows which renderer each visual uses (viewers see no renderer notices)** | (b) All-or-nothing per dashboard; (c) uncovered kinds blocked from authoring |
| Q5: Setting | ✅ **One tenant-level admin setting: one renderer choice per tenant, applying to the app and to that tenant's embeds** | (b) Per-workspace; (c) per-dashboard, chosen by the author |
| Q6: License responsibility | ✅ **The admin enabling the renderer attests, in the setting itself, that their organization holds a license covering this use, next to a plain notice that hosted or customer-facing use may require an OEM license from Highsoft; OpenSight does not verify beyond the attestation** | (b) Verify the customer's license with Highsoft before enabling; (c) no attestation and no notice |
| Q7: Exports | ✅ **Exports, snapshots, and scheduled deliveries keep rendering with ECharts in v1, recorded as a known difference: a delivered PDF or snapshot may not pixel-match the on-screen external rendering** | (b) Exports must use the tenant's configured renderer too |
| Q8: Testing bar | ✅ **The external target joins the conformance suite as option-shape tests: definitions compile to Highcharts options with asserted shape, run in the root suite without the library present; live rendering is verified manually per release** | (b) No automated tests until a customer is live on it |

#### REASONING

Q1: the seam is the durable asset. A customer asking for Highcharts is
really asking "can the renderer be mine," and a hard-coded exception bakes
one vendor into the product as a special case to maintain forever; the seam
costs little more and keeps the exception a configuration, not a fork.
Q2: self-hosting is where the customer's license is cleanest — their
servers, their library files, their responsibility — and where loading
their script raises no trust question for the hosted origin. Q3: a script
loaded into the app runs with full page access, so an arbitrary URL would
turn a tenant setting into a stored script-injection hole, and bundling
violates both the repo license rule and Highsoft's distribution terms;
exactly one vendor source, pinned and hashed, keeps the supply chain
auditable. Q4: the long tail (pivot, geospatial, Insight graphics, radar,
sankey) is where the mapping work lives and should not gate the core ask;
per-visual fallback keeps every existing dashboard working, and the author
sees the renderer per visual because mixed rendering is a fact they need
while building, not a gap to announce to viewers. Q5: a license is held by
an organization, not a dashboard; one tenant choice keeps the licensing
story auditable — one tenant, one attestation, one configuration. Q6:
there is no verification channel with Highsoft to check against, so
verification would be theater, while no notice would fail the customer,
because the OEM trap is exactly what a reasonable customer would want
flagged before building on it; attestation plus a plain notice is the
honest middle. Q7: server-side export rendering with a customer-supplied
browser library is a separate infrastructure and licensing problem, and
blocking v1 on it would kill the feature for the common case, which is
people looking at live dashboards. Q8: it is the same discipline the
ECharts target already lives under, and it works precisely because the
library is not bundled — OpenSight tests the options it produces, not
Highsoft's rendering of them.

#### IMPLICATIONS

- No proprietary code or asset enters the repo, and no new dependency is
  added by the renderer work; bundled dependencies remain MIT/Apache-2.0
  only. The external option is inert until a tenant configures it, and any
  load failure, refusal, or uncovered visual kind falls back to ECharts.
- The setting is admin-only, persists per tenant, and the attestation
  (who/when, with the exact notice acknowledged) is recorded in tenant
  action history. In hosted deployments the setting is unavailable in v1.
- A stored external choice whose attestation no longer validates falls
  back to ECharts for viewers until an administrator re-attests (#439).
- Exports, snapshots, and scheduled deliveries rendering with ECharts is
  a recorded known difference from the interactive surface, not a gap.
- Shipped as #412 (renderer seam + tenant setting), #413 (Highcharts
  compile target for the core kinds), and #414 (external loading,
  per-visual fallback, authoring indicator). This record was filed
  retroactively under #440 after the weekly Codex review found it missing
  from the tree; it records the 2026-12-03 decision unchanged.
