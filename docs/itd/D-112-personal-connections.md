---
status: ✅ Confirmed
date: 2026-12-28
labels: [itd]
---

# ITD D-112 — Personal database connections

## CONTEXT

D-110 lets operators grant access to individual tables. D-111 lets an
author bring a Snowflake token. Other engines still require an operator,
and even the Snowflake author needs to know every object name in advance.

## THE PROBLEM

How can an author browse and connect a table without exposing a shared
credential, private network or another user's data?

## OPTIONS CONSIDERED

1. Ask the operator to maintain a catalog of all useful tables.
2. Save a general-purpose database login and accept arbitrary SQL.
3. Test and browse with personal credentials, then bind one chosen
   table or view to a source. Replace credentials on that exact source.

## REASONING

Option 3 gives builders a common workflow while retaining existing table
policy, execution limits and resource identity. A limit on returned rows
cannot guarantee a cheap query, so provider work needs explicit consent.
Provider-specific adapters can enforce verified transport and validate
the actual column types before saving secrets.

## IMPLICATIONS

Keep the test and browse steps stateless. Scope encrypted bindings to one
owner and exclude embedded and shared access. Require verified public TLS
for personal database endpoints, with the network as an independent
boundary. Keep private connectivity under operator control. A change of
target or schema requires a new source. An expired credential can be
replaced without rebuilding the dataset. No live compatibility claim
follows from simulated service responses.
