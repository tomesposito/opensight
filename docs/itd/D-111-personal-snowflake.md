---
status: ✅ Confirmed
date: 2026-12-28
labels: [itd]
---

# ITD D-111 — Connect a personal Snowflake table

## CONTEXT

The D-110 picker can reuse an approved table. A builder starting with an
empty workspace has no way to connect their own Snowflake warehouse.

## THE PROBLEM

How can a builder connect directly without gaining access to a shared
identity, sending secrets to arbitrary servers or triggering surprise reads?

## OPTIONS CONSIDERED

1. Keep setup exclusively in server configuration.
2. Offer personal, owner-only connections alongside operator grants.
3. Let builders edit the destination of a shared credential.

## REASONING

Option 2 lets a builder bring a role-limited token for one table. The
server constructs the account URL, probes the table only after explicit
cost consent and derives the column list itself. A single test and save
avoids handing credentials back to the client or running a second probe.

## IMPLICATIONS

Protect the token and connection details in the existing secret store.
Bind the source to its owner and target, keep embeds out and enforce
the same read limits and lifecycle as other managed sources. Operator
grants remain independent. Network access and token lifetime still depend
on the provider. A successful metadata check does not promise future reads.
