---
status: ✅ Confirmed
date: 2026-12-28
labels: [itd]
---

# ITD D-113 — Release verification and connector readiness

## CONTEXT

D-105 parallelized CI. The #577 release still repeated suites for a merge
that changed generated viewer files. A browser check waited for two rounds
of catalog discovery and delayed reopening the app.

## THE PROBLEM

How can an operator avoid repeating a verified run and find a slow or
unreachable connection form before activation?

## OPTIONS CONSIDERED

1. Increase the live timeout and continue every rerun.
2. Trust a PR build for promotion or drop the independent suite.
3. Verify exact inputs in each environment and exercise the packaged UI
   before publication. Make new connections independent of saved results.

## REASONING

Option 3 keeps PR code and logs outside the operator's evidence store.
The Git tree identifies the entire source, including tests and lockfile.
An isolated run tied to a specific browser image can cover a second commit
with identical content. The CloudFront generator can reproduce both viewer
copies independently. Testing with both catalog responses withheld catches
a blocked form without predicting how long the service might take.

## IMPLICATIONS

* Reuse expires in 24 hours. Missing proof costs a fresh run. A changed
  merge tree still needs independent tests. Keep the master build and
  attestation, isolated PostgreSQL tests and live checks.
* Reuse only metadata within a scoped discovery request. Maintain all
  authorization and publication checks. Never cache a user's permissions
  or credentials across requests.
* A synthetic browser check can establish UI readiness and request counts.
  Only the live check can measure deployed latency and availability.
  No cloud resource or network permission changes follow from this decision.
