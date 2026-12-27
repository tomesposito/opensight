---
status: ✅ Confirmed
owner: Tom Esposito
date: 2026-12-26
labels: [itd]
---

# ITD D-109 — Help delivery

## CONTEXT

The marketing site ships signed, enumerated files. The workspace checks
current role and scope on the server. Help must preserve both boundaries.

## THE PROBLEM

How can public tasks stay searchable without exposing restricted guidance
or attributing a change to an unverified deployment?

## OPTIONS CONSIDERED

1. Ship one client-side catalog filtered by role.
2. Compile a public catalog and return restricted content on demand from
   the same server that authorizes workspace administration.

## REASONING

Option 2 keeps privileged titles, steps and images out of public packages.
The browser filters public links locally. A fixed external Help link opens
with no referrer or opener in the standalone app. No new identity, hosted
search service, analytics request or database is necessary.

## IMPLICATIONS

Generate escaped static pages from constrained article sources. Verify
the packaged routes and image inventory, sitemap, CSP, canonical paths
and viewer size. Require a full signed release for inventory changes.
Use the Users permission check for GET on the scoped or unscoped admin
help endpoint and mark replies uncacheable. Clear loaded help on close.

Record a verified deployment once, with its identity, completion time and
affected article revisions. Bind each date to the corresponding behavior.
Review new notes after verifying the deployed source. Keep unreleased
changes out of public history. Promote the reviewed help snapshot through
the normal signed process. A failed promotion retains the previous snapshot.
Rollback restores the matching inventory, routes, notes and guide versions.
