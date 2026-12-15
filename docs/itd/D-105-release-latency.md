# ITD D-105 — Shorter verified releases

✅ Confirmed 2026-12-15. Related decisions include ITD D-34, ITD D-77 and ITD D-78.

## CONTEXT

For #481, the PR and master checked out the same tree. Their builds took
38m16s and 40m09s. The API workspace used about 24 minutes per pass. Seven
marketing files changed. All 18,055 application files in the rebuilt layer
retained their contents despite timestamp changes.

## THE PROBLEM

How can an editor publish an approved homepage without stopping the application,
and how can an application release avoid repeating equivalent work?

## OPTIONS CONSIDERED

1. Keep the combined release and increase runner size.
2. Publish PR artifacts directly.
3. Separate marketing promotion, share compiled inputs within each trust
   boundary, parallelize the suite and reuse only independently verified results.

## REASONING

Option 3 avoids runtime mutation for content changes. Faster hardware still
repeats work. Publishing PR artifacts would remove the trusted master build.
The exact merge tree provides a narrow equivalence check. A missing proof
costs time and falls back to a fresh suite. The operator still determines
which exact release may ship.

## IMPLICATIONS

- Keep a standalone full test command and the full application deployment path.
  Measure real elapsed time before making any service-level commitment.
- The static path requires the deployed marketing predecessor and a matching
  file inventory. A mixed or unmatched change can use a full master build.
  Record the actual application and marketing sources separately.
- Keep the private controller pinned. Activation requires normal separate pin
  review and configuration reconciliation. No live approval is implied.
- An interrupted static promotion leaves an operation record for the operator.
  It must never invoke the application admission watchdog.
