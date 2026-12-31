---
status: ✅ Confirmed
owner: Tom Esposito
date: 2026-12-28
labels: [idd]
---

## Purpose

Record Tom's ruling on #468 about where people can read a prepared dashboard.

## Scope

Registered fixed dashboard and visual embeds, scheduled reports and alert
evaluation and delivery for published hosted dashboards.

## Out of Scope

Anonymous access, new session-tag rules, embedded questions and authoring,
local preparation, and changes to job scheduling or delivery guarantees.

### ✅ IDD D-113 — Where should the reader's prepared dashboard result be available?

#### CONTEXT

Issue #468 showed that even the owner could open a prepared dashboard in
OpenSight but could neither embed it nor schedule a report.
[IDD D-85](D-85-share-the-recipe.md) limited recipe sharing to the reader
and export. HQ-4 requires proof of tenant and reader isolation before
extending that access.

#### THE PROBLEM

Should the same person see the same authorized result when a prepared dashboard reaches them through an embed or scheduled delivery?

#### OPTIONS CONSIDERED

1. ✅ **Apply the reader's recipe and source checks to each viewer and recipient.**
2. Keep the exclusion for fixed embeds and scheduled delivery.

#### REASONING

1. People can use their existing dashboards wherever they work. Running
   the recipe for each reader costs compute, but lets the service apply
   that person's current permissions before joins and aggregation.
2. The exclusion limits the number of paths to secure. It also prevents
   delivery even when the service can prove access to every input.

#### IMPLICATIONS

This supersedes the fixed embed and scheduled rendering exclusion in
IDD D-85. Keep separate dashboard and input grants, session scope, job
leases, recipient checks and delivery receipts. A publisher's prepared
rows cannot stand in for a reader's result. Refuse the entire render on
revocation or when the access rules cannot be proved.
