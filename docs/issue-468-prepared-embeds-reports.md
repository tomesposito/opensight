# Prepared dashboards in registered embeds and scheduled delivery (#468)

[IDD D-113](idd/D-113-prepared-dashboard-delivery.md) supersedes the delivery
exclusion in [IDD D-85](idd/D-85-share-the-recipe.md). A registered fixed
dashboard or visual, a scheduled report and an alert now use the same
prepared result as the [hosted reader and export](issue-155-reader-prepared-access.md)
for the same identity, release, filters and data.

## What runs

The latest published version supplies the recipe owner, dataset ID and
revision mode. Its binding must match the dashboard link. A same-ID legacy
dataset cannot substitute for the recipe. Pinned releases keep their reviewed
recipes and metrics, even for the owner. With an unpinned release, the owner
keeps the in-app execution and cache settings.

Each reader needs dashboard and folder access plus authorization for every
transitive input. This can come from independent sources or existing
[version-specific input grants](issue-459-dashboard-input-grants.md).
HostedPrep applies row and tenant restrictions at each leaf and removes
denied columns before preparation. Readers recompute the recipe without
reading the publisher's root or nested prepared caches.

Visual scope, filters, parameters and bookmarks use the authorized output
schema. Bookmark validation executes no visual queries. Reports render for
the recipient. Alerts check the selected dataset, visual, measure, dimensions
and period, and evaluate the recipient's own result before sending. The
scheduler retains its leases, recipient checks, revision checks and receipts.
Its existing automatic alert dispatch follows legacy dataset refreshes.
A prepared refresh alone does not enqueue an alert in this change.

## What stays denied

- Anonymous fixed sessions have no independent source identity. Fixed
  sessions with row tags have no proved intersection with a prepared recipe.
  Both fail closed, including for bookmarks. Full-app tag rules are unchanged.
- Q topics address legacy datasets only. The embedded console cannot render
  or overwrite a prepared analysis through its legacy dataset selector.
- Unpublished recipes and multiple dataset bindings lack the single reviewed
  dashboard binding this path requires. Local preparation and personal
  connection restrictions remain in force.
- Missing, revoked or cross-tenant inputs, a required denied column, invalid
  or cyclic recipes and inconsistent bindings block the entire result.
  A revoked promoted input cannot fall back to a personal copy.
- A mismatched alert dataset, invalid field or period, ambiguous or missing
  metric, or a recipient whose condition is false prevents delivery.

## Changed files

| Area | Files |
| --- | --- |
| API in `packages/api/src/` | `hosted-prep.ts`, `hosted-dashboards.ts`, `embed-content.ts`, `embed-session-routes.ts`, `hosted-server.ts`, `serverless-application.ts`, `job-renderer.ts` |
| API tests in `packages/api/test/` | `prepared-embeds-reports.test.mjs`, `reader-prepared-dashboards.test.mjs`, `v1-dashboards.test.mjs` |
| Decisions and guides | This guide, IDDs D-85 and D-113, `docs/hosted-architecture.md`, the linked #155 and #459 guides, `CHANGELOG.md` |
| Help | `docs/help-center.md`, `docs/help/embed.md`, `docs/help/releases.json`, `site/build-help.mjs`, generated `site/help/{,embed/}index.html`, `conformance/{ci-route,help-center}.test.mjs` |

## Verification

The fixture contains east 10, west 20 and east 30. The in-app query, HTTP
dashboard and visual sessions and report HTML all give **60 for the owner**
and **40 for the east-only reader**. A threshold of 50 triggers only for
the owner. Completed-day comparisons give 400% and 200% respectively.
Revoking the dashboard blocks the open session, a new render and a pending
retry with saved HTML. The stub transport records only the initial delivery.

The docs and help builds and offline site check passed. The New entry is
pending deployment verification, so it cannot date the guide or appear in
public release history. No deployment or external email was attempted.

## Static demo and gap notes

The rebuilt static demo and the previous build produced byte-identical
1440 × 1000 Chromium captures with four SVG charts, no page errors and no
external requests. The visible chart layout and totals match
`docs/images/sample-dashboard.png`. Minor font and logo differences from
that reference predate this change. The sandbox screenshot still matches
the registered controls. The static demo cannot issue hosted sessions.
