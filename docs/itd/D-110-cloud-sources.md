---
status: ✅ Confirmed
date: 2026-12-28
labels: [itd]
---

# ITD D-110 — Scoped warehouse access

## CONTEXT

RDS and Aurora offer several protocols. Redshift has separate discovery
APIs. Athena and Snowflake can charge the operator each time a read runs.

## THE PROBLEM

How can a builder prepare a table without gaining arbitrary use of a
shared cloud identity or changing where OpenSight sends credentials?

## OPTIONS CONSIDERED

1. Accept connection details and SQL from any builder.
2. Match existing wire drivers to compatible engines, and pin an operator
   grant to one approved table for provider-managed query APIs.

## REASONING

Option 2 lets operators limit both data access and who may initiate work.
An endpoint list proves only metadata access. Even a small read can start
compute, so discovery and registration must stay independent of execution.

## IMPLICATIONS

Keep credentials server-side. Require cost opt-in, provider-side controls
and explicit scope. Reissue a binding if the approved target changes.
Share policy enforcement, preparation and cache checks. Limit federation
to preconfigured Athena catalogs with compatible identifiers and types.
Treat every service's live compatibility as a separate verification result.
