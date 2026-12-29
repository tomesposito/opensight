# AGENTS.md — how we build OpenSight

This is the working contract for anyone (human or agent) contributing to
this repo. `SOLUTION_DESIGN.md` is the design source of truth; this file
is the *process* source of truth: how we work, how we decide, and the
style we hold.

## 1. How we work

**Spec first, code second.** Every phase is specified in
`SOLUTION_DESIGN.md` before it is built. The spec is the contract — a
build implements exactly what the spec says, no more, no less. If the
spec is wrong, fix the spec in its own commit; never drift silently.

**One branch per phase.** Branch from `master`, name it
`work/<phase>-<topic>` (e.g. `work/phase3c-folders-sharing`). Commit
*only* on that branch. Never push from a build branch — publishing is a
separate, deliberate step.

**Checkpoint commits.** Commit incrementally as each spec item lands.
A phase is never one giant commit at the end. Each commit message names
the phase and the item (`Phase 3c: folder CRUD with validation`).

**Verify independently.** After the build, run the *full* test suite
from the repo root (`npm test`). Every suite must be green; the only
acceptable skip is the live-Postgres integration test (no live Postgres
in dev). Report exact counts: passed / failed / skipped.

**Merge, then publish.** Merge with `--no-ff` and a message naming the
phase. Publishing to GitHub goes through the Git Database API
(`gh-replicate-history`); plain `git push` may not work from all
environments. Note: tokens with only `public_repo` scope get a 404 from
the API when a tree contains `.github/workflows/*` — that file must be
added via the web UI or a re-scoped token.

**Rebuild the demo.** The static demo (`packages/web/dist`) is rebuilt
after every phase and screenshot-compared against the reference set
(see §4). Never present the static demo as a deployed server.

**Keep the changelog.** Every merged slice appends its notable changes
to `CHANGELOG.md` under `## [Unreleased]`, in the right Keep a Changelog
category (Added / Changed / Deprecated / Removed / Fixed / Security),
in the same merge — not as a later cleanup. An entry names the
user-visible change and the issue it shipped under, not the commit.
Internal-only work with no user-visible effect needs no entry. When a
release is cut, the release flow moves the Unreleased entries into a
new `## [x.y.z] - YYYY-MM-DD` section, leaves an empty Unreleased
section on top, and tags the release.

## 2. How we decide

These principles resolve trade-offs. In order:

1. **Compatibility is measured, not chased.** QuickSight compatibility
   matters where it wins migrations: reading, preserving, mapping, and
   exporting a measured subset of bundles and behavior, tracked in a
   per-feature ledger (read, edit, execute, verified return). It does not
   outrank user value for new work, parity is never claimed beyond what the
   ledger shows, and where semantics are ours to choose, we choose for our
   users rather than matching QuickSight by default. (Ruled 2026-12-28 on
   the December zoom-out recommendation; supersedes the earlier
   compatibility-first rule.)
2. **Honest over fake.** If a feature needs a hosted backend, say so in
   the UI ("needs hosted API"). Never fake functionality in the demo.
3. **Fail closed.** Unresolved principals, protected datasets without
   rules, denied columns — all denied with named errors. Never silently
   drop, never silently stale.
4. **Shared semantics across engines.** DuckDB, Postgres, and
   client/fixture paths must agree. SQL-mappable logic goes in the
   dialect layers; table calculations and level-aware aggregations live
   in shared post-processing. Differential tests prove it.
5. **Dependencies: MIT/Apache-2.0 only.** Verify every new dependency's
   license. Commercial-licensed libraries are forbidden. This governs code we
   bundle and ship (libraries, embedded binaries). Server infrastructure the
   operator installs and configures (e.g. Postgres) is not bundled: it must be
   open-source and freely available — the PostgreSQL License qualifies;
   SSPL/RSAL/BSL-style terms do not.
   **Approved exception (2026-10-10, D-27):** `tslib` 2.8.1 may use its
   0BSD license for the standard AWS SDK. This narrowly updates the existing
   `tslib` helper; it does not permit other dependencies or licenses generally.
6. **Nothing personal, ever.** No credentials, tokens, customer data,
   private hostnames, account IDs, or unsanitized exports in the repo.
   Configuration comes strictly from environment variables.

**Decisions are IDDs and ITDs.** Consequential decisions are recorded
as decision files following `docs/decisions/README.md` (CONTEXT → THE
PROBLEM → OPTIONS CONSIDERED → REASONING → IMPLICATIONS), with stable
IDs that continue the existing `HQ-N` / `D-N` numbering. **IDD**
(Important Design Decision) covers customer experience and business
decisions; **ITD** (Important Technical Decision) covers how we
accomplish and build. IDDs live under `docs/idd/`, ITDs under
`docs/itd/`. Drafts are marked 🚧, confirmed decisions ✅. The
`docs/hosted-architecture.md` §7 register links to the decision file
once a decision is recorded there.

## 3. Code style

- **TypeScript strict** everywhere. No `any` without justification.
- **API:** plain `node:http`, resource routes with validation, named
  errors. Follow the existing route/validation patterns in
  `packages/api`.
- **Web:** React 19 + Apache ECharts 6 via the visual compiler
  (definition → compiler → ECharts options). Maps are dependency-free
  and offline — no commercial tiles or API keys.
- **Tests** live next to what they test and are wired into root
  `npm test`: scheduler tests use fake timers, email tests use the stub
  transport, security tests include explicit bypass attempts.
- **Docs:** each phase gets a short doc in `docs/` (resources,
  configuration, semantics). Keep them factual and current.

## 4. UI style guide

The builder models the QuickSight analysis editor:

- **Left-to-right flow.** Data panel → Visuals/field-wells panel →
  analysis sheet as the *primary focus*. The sheet canvas is dominant;
  controls dock left in a predictable order and support the build.
  No floating boxes competing with the canvas.
- **Chrome.** Dark navy menu toolbar (File Edit Data Insert Sheets
  Objects Search), FIT TO WIDTH, PUBLISH (honest stub until hosted),
  NEW LOOK light/dark theme toggle, per-visual palettes.
- **Editor typography.** Use `Arial, "Helvetica Neue", Helvetica, sans-serif`
  for editor chrome, docks and card controls: a compact system-font
  approximation of the reference, with no bundled or downloaded font. Use
  12px body/control text, 13px dock headings and 4/8px spacing. Analysis
  themes still own chart and table typefaces and explicit text sizes.
- **Properties panel** mirrors QuickSight's sections: Display settings,
  Headers/Cells, Totals/Subtotals, Row/Column/Value names, Conditional
  formatting, Analysis theme.
- **Look-and-feel loop.** After each phase, capture the demo and compare
  against the reference screenshots. Record findings in the gap notes;
  file anything user-visible as a GitHub issue and schedule it into the
  phase plan.
- **README stays great.** The README hero GIF (`docs/images/opensight-tour.gif`)
  and feature screenshots (`docs/images/`) are refreshed on every phase that
  changes user-visible UI — never older than the latest shipped phase.
  Regenerate the GIF with the capture script
  (`~/workspace/tools/screenshots/readme-gif.mjs` + the ffmpeg assembly
  commands at its bottom) against the freshly rebuilt demo, then re-capture
  any feature screenshots whose UI changed.

## 5. What we don't do

- No AWS calls or spending from builds. Deployment is design-only until
  explicitly authorized.
- No network access in builds beyond `npm install`.
- No editing `SOLUTION_DESIGN.md` inside a build phase — it's the
  contract, not a scratchpad.
- No claiming parity we haven't measured. The demo footer says it:
  *visual fidelity not measured.*

## 6. Pull-request workflow (planned — not yet adopted)

When the project outgrows merge-straight-to-main:

- **Branches:** `work/<phase>-<topic>` land only via PR into `master`.
  Branch protection: no direct pushes, CI must pass.
- **CI:** GitHub Actions builds and tests every PR (the workflow file
  needs adding via web UI or a re-scoped token — see §1).
- **Reviews:** the assistant reviews Codex's PRs (full suite, spec
  compliance, AGENTS.md principles, screenshot compare for UI). A second
  Codex run reviews the assistant's PRs (specs, docs, small fixes).
- **Tom** reviews only product-level decisions and vision — never a
  bottleneck on routine PRs.
- **Merge style:** `--no-ff` merge commits (keeps phase history
  readable); revisit if it gets noisy.
