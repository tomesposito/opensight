# Changelog

All notable changes to OpenSight are recorded in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

No numbered release has been cut yet, so every shipped change so far sits
under Unreleased. When the first release is cut, the release flow moves the
Unreleased entries into a new version section (see AGENTS.md §1).

## [Unreleased]

### Security

- cross-spawn is bumped from 7.1.0 to 7.1.2 in the lockfile, clearing GHSA-w3gc-668g-rf8f (command injection on Windows via batch-file argument handling), which the 7.1.0 bump in #445 did not clear because 7.1.0 is still inside that advisory's vulnerable range — this is what kept the CI audit job failing on every master merge (#453).

### Changed

- The getopensight.org homepage now plays a 28-second Ask O tour. Follow a sales question, check the regional totals, then edit a dashboard draft and find the strongest month. The player has chapter controls, a transcript and a still poster for visitors who prefer reduced motion or data saving (#93, #452).
- The chart renderer settings form no longer offers the external renderer choice to a workspace that has not saved it: no renderer source can be named in the settings surface yet, so the preference could never take effect. A workspace with a saved external preference still sees it as its current value, with its attestation, and can switch back to ECharts (#467).
- Published claims now match the product: the homepage governed-metrics card says every view built on a metric shares its definition (and that a measure whose join could fan out is refused with a named error) instead of claiming metrics apply to every dashboard and change everywhere, and the published-dashboard heading no longer claims "Live data" unconditionally. The site's "60 tools" MCP claim was verified true after #462 made the hosted route serve the full generated set (#466).
- The getopensight.org homepage feature section now leads with Ask O, followed by a governed metrics block; the Blaze engine card moves below visual data prep and embedding, and a new "Built for agents, too" block between "Speaks QuickSight" and the Apache-2.0 band covers the MCP server, API, SDK and CLI (#452).
- The getopensight.org homepage and QuickSight alternatives page now open with the same identity statement — what OpenSight is, where it lives, its Apache-2.0 terms, and which other products named OpenSight it is not — and the homepage's "Speaks QuickSight" section and the migration guide now carry one round-trip statement that says exactly what survives a bundle round-trip and that AWS QuickSight re-import of an edited bundle is untested and not claimed (#448).

### Added

- Ask O authors can build a dashboard around an answer they have already checked: the reviewed chart is reused once, exactly as edited, with a total, a monthly trend and a category breakdown proposed from its definitions where the dataset supports them — unsupported views are omitted with a reason, the maximum additional credit cost (0, since proposals are derived locally) is shown before committing, and discard leaves the original answer untouched (#485).
- Ask O readers can compare two members of a grouped sum, inspect the returned rows and check how monthly differences add up to the overall gap. Follow-ups stay in the current session and use the reader’s dashboard access (#484).
- A new release check follows an agent-saved analysis from one upload through publication and sharing. It verifies that a reader restricted to east sees and downloads 40 of the owner's 60, and that same-named assets stay separate across workspaces (#472).
- A hosted analysis can now be reopened in the editor from the analyses list under the normal session: "My analyses" lists the analyses saved in the workspace (including ones an agent saved through MCP), and opening one loads it at the exact revision that was saved, with its dataset bindings and resolved schemas, so the next hosted save continues from that revision. A new `GET /api/v1/analyses/{id}/reopen` route serves the record under the caller's own authorization — no embed token — and tenant isolation is preserved (an ungranted member or another tenant gets the same 404 as the item read, and denied columns never leave in a schema) (#471).
- The getopensight.org marketing site now has a branded 404 page (`site/404.html`) in the site's existing design, with a plain-words headline and links to home, pricing, the QuickSight alternative page, the migration guide and the docs; it carries the noindex treatment and stays out of the sitemap. Serving it is a deploy step: the distribution's custom error response must point at this page while keeping the 404 status (#476).
- The hosted MCP surface now serves the full 60-tool set: folder, source and asset-catalog tools (including `list_sources`) were previously filtered out of the hosted route, leaving 43 of 60. A drift test asserts the hosted tool listing against the generated set, and the site and docs now state the real count of 60 (#462).
- Hosted dashboard publishers and administrators can check and grant a member or group access to selected upload columns and rows for one published version. Queries, Ask O and exports recheck access, including on retry (#459).
- The getopensight.org marketing site now carries a privacy-first PostHog pageview tag on every sitemap page (home, pricing, legal, alternatives, versus and docs pages): pageviews only, no autocapture, no person profiles, memory-only persistence and no session recording, with event properties filtered to the page URL and the referrer's origin. The /demo/ app shell is not tagged (#442).
- A Highcharts compile target for the core chart kinds (bar, line, area, pie/donut, scatter, combo): the same visual definition the ECharts target consumes now also compiles to a plain Highcharts options object with identical data, with conformance tests on the produced options and kinds outside the core set reported as not covered so the render path can fall back per visual (#413).
- External renderer loading: a configured external renderer loads only from a file placed in the customer's own deployment or from the vendor's official CDN at a pinned version whose integrity hash is verified before execution — any other source, a tampered script, or a failed load falls back to ECharts. Fallback is per visual (kinds the external target does not cover render with ECharts), and the authoring surface shows which renderer each visual uses; exports and scheduled deliveries keep rendering with ECharts (#414).

### Fixed

- Ask O’s default sales overview now publishes without execution diagnostics. Readers see the total, regional breakdown, monthly trend and category breakdown for the rows they can access (#483).
- Reopening a saved hosted analysis now keeps Ask O’s calculated fields and chart edits. All four revenue visuals in Sales overview render again and can still be revised with Ask O (#482).
- The static site's Content Security Policy now allows privacy-first PostHog pageviews on marketing and documentation pages. The demo and 404 page remain untracked (#477, #488).
- Hosted analysis reopen and dashboard queries now fit within the CloudFront regular expression limit with large browser headers and long identifiers (#471, #462).
- Hosted MCP discovery and the access form preflight now work while the database sleeps. Sign-in, session restore, MCP and embed requests allow more time for the database to wake (#443).
- A real dataset named `sales` no longer fails draft validation or vanishes when selected in the editor: the bundled sample's identity is confined to its fixture adapter under a sentinel id outside the dataset-id namespace, so any otherwise-valid dataset name — including `sales` — validates, saves and reopens normally (#470).
- Dashboard CSV exports now return the table the reader is looking at: the export endpoint accepts the same declared `controlValues` as a visual query and, by default, emits the rectangular compiled table under those controls instead of a row-per-cell dump under default controls. The old whole-dashboard shape remains available only under its explicit name (`exportKind: "whole-dashboard-legacy"`, with a `-whole-dashboard-legacy` filename) (#469).
- Test-only imports are now declared where they are used: `@opensight/web` declares `fflate` (plus `@electric-sql/pglite`, `@duckdb/node-api` and `qrcode-terminal`) and `@opensight/api` declares `js-yaml` and `@cfworker/json-schema` as devDependencies, so the test suites no longer depend on lockfile hoisting to resolve them (#475).

- Hosted queries, previews, outputs and refreshes now count once per operation toward the same UTC calendar month quota shown to operators. Retrying the same operation uses its original admission (#465).

- Hosted pages can load data in parallel under a monthly egress cap. Each request reserves up to 64 KiB of the remaining allowance, and stranded reservations expire after 15 minutes. Usage reflects the bytes actually served (#464).

- Adding or removing a tooltip field in the offline author preview now preserves the same rows, groups and revenue totals. Regional previews and filter choices include both East and West (#463).

- Dashboard publishing now requires the reviewed analysis revision in `If-Match`. If another save lands first, publishing stops with `409 ANALYSIS_REVISION_CONFLICT` and creates no dashboard version. Retrying a successful publish with the same key, revision and body returns the original receipt (#461).

- Published dashboards now keep the reviewed recipe and governed metric revisions while querying live rows. Publishers can opt into tracking the latest definitions. Older versions are labeled `legacy-unpinned` (#460).

- Muted text in the app and demo now meets the 4.5:1 contrast minimum: the slate used for captions, provenance, footer, sheet-tab counts, and empty-state text darkens from #6b7a90 to #5a6a7f, and the chart-kind label color darkens from #69808c to #54707f, clearing the serious axe color-contrast violation found in the demo (#451).

- Embed shells for tenants with many allowed parent origins now load through the gateway with uncompressed responses: the exact origin list is sent only in the response's frame-ancestors header, and the shell itself carries a compact origin filter the frame checks the parent against, so a tenant configured with the maximum 64 parent origins stays within the response limit. A single parent origin is now limited to 128 characters when embedding is configured, so the maximum configuration is bounded instead of failing when the shell is served (#450).

- Full-app embeds now load through the gateway when the browser requests uncompressed responses. The shell, stylesheet and JavaScript chunks each fit the response limit and are served under the session URL (#449).

- Hosted analysis saves now confirm promptly while chart previews are loading. Concurrent previews and saves can verify the same session and read workspace metadata in parallel (#446).

- A stored external-renderer choice whose license attestation no longer validates (a stale notice after renewal, or missing attribution) no longer selects the external renderer for app and embed viewers: the viewer projection now applies the same attestation validation as the admin read and falls back to ECharts until the setting is re-attested (#439).

- Migration extraction now enforces its limits before doing the work they bound: an unselected run stops reading inventory at the first asset that proves the member overflow instead of retaining every page first, selection and dependency membership are set lookups rather than per-item scans, and member measurement plus the bundle writer share one byte-capped serializer that aborts at the reader's byte limit instead of allocating the whole bundle string and buffer before checking it (#438).

- Forecast visuals and selectable charts no longer render through the external (Highcharts) renderer: its translation turned a forecast's confidence band into ordinary lines and its chart discarded selection callbacks, so those visuals now delegate to ECharts until the adapter implements their semantics (#437).

- Branded embed shells no longer inline the selected logo and favicon as base64 data URLs: the shell now references per-session asset URLs and the images are served separately under the session, so a valid maximum-size branding selection fits the gateway envelope with identity encoding instead of only when the client accepts gzip (#436).

- Full-app embed result downloads now stay cancellable until assembly finishes: the app transport keeps its timeout and controller live past the response headers, the caller's own cancellation reaches every result chunk so a superseded query stops downloading, and a chunk failure keeps its named error (such as `RESULT_EXPIRED`) instead of hiding the frame as `EMBED_UNAVAILABLE` (#435).

- Listing governed metrics no longer loads every metric's full version history and every dataset body in the workspace to serve a single page: the list now pages from a lightweight summary of each metric, checks dataset existence by key, and loads full records only for the metrics on the requested page, so a large catalog cannot stall other workspace writes behind one list request (#434).

- Refunded login rate-limit attempts no longer leave zero-count bucket rows behind: when a wider bucket denies an attempt, the narrower buckets it charged are now removed if their refund reaches zero, so a saturated window cannot grow the attempts table without bound through fresh principals (#433).

- MCP connections past the first page are reachable again: the web client now carries the API's paging cursor and the account connections screen has next/previous page controls, so an older active grant can be found and revoked instead of being hidden after the first 50 (#432).

- MCP OAuth client registration no longer interrupts a live consent: reclamation now runs as bounded, indexed batches instead of four unrestricted cleanup statements, and a client with a pending consent interaction is retained until that interaction lapses, so an approval already on screen can still complete (#431).

- An invocation-mode dataset update can no longer commit while its idempotency receipt records failure: the v1 dataset `PUT` now persists the receipt inside the dataset's own metadata transaction (the analysis-write pattern), so a receipt-capacity failure or a process interruption between the two writes rolls the dataset version back with the receipt instead of leaving a durable update the client can neither replay nor retry into (#430).

- A text calculation that shares its name with a column-level-security-denied datetime column now keeps its calculated value through shared post-processing: the evaluator normalizes returned rows by the effective projected types (source columns minus denied ones, with row calculations under their own types) instead of the physical schema, so the value is no longer rewritten as a timestamp or rejected — and a denied name stays indistinguishable from a missing one (#429).

- MySQL and Redshift queries that need shared post-processing no longer substitute the `[cell too large]` display marker into intermediate rows: distinct oversized categories could merge into one group and filters and totals could silently differ across engines. Oversized intermediate cells are now nulled in SQL and carried with a bounded cell-overflow flag, and the query rejects before shared evaluation when an intermediate value exceeds the cell limit; the display marker still bounds final results (#426).

- Startup reconciliation for stored tables can no longer delete a recoverable generation: every live generation pointer is verified before the sweep deletes anything — the pointer must be a generation identifier the writer could have produced and its file must be present as a regular file — and any failure fails startup closed with `STORED_TABLE_INVENTORY_INCOMPLETE`, preserving every file on disk instead of sweeping against a damaged pointer (#421).

- Embed custom actions that cannot run are now suppressed before the menu renders instead of closing silently on click with no event delivered: an action whose required columns fall outside the visual's authorized column mapping never appears (absent, denied and ambiguous columns stay indistinguishable), and an action whose columns cannot resolve for the selected row is removed once that row is selected — if no action remains, no action menu renders (#406).

- Custom Insight narratives are now bounded before substitution: a template source over 4,000 characters or with more than 100 placeholders fails closed with `INSIGHT_CUSTOM_NARRATIVE_TOO_LARGE` before parsing, the 1,000-character rendered budget is enforced incrementally as each part is substituted instead of after joining the whole string, and a repeated field placeholder reuses its cached total instead of recomputing the sum over every result row for each occurrence (#405).

- The migration extractor now normalizes AWS SDK timestamps at the reader boundary: `Date` values (for example a date-time parameter's static default, or a timestamp retained in an opaque property) become ISO strings before definition validation, the canonical digest, and file output all derive from that same JSON representation, so a valid asset no longer fails extraction on a `Date` default and a timestamp-only change is no longer reported as unchanged; an invalid `Date` fails the asset closed (#404).

- The migration extractor now applies its 1,000-member limit to the selected assets and their dependencies instead of the whole account inventory, so a small selection extracts successfully from an account with more than 1,000 discoverable assets; it also enforces a running byte budget in the exact written bundle representation and aborts with `EXTRACTION_OUTPUT_LIMIT` before an oversized bundle is serialized, instead of retaining every member and failing only at the JSON reader — a single asset that alone exceeds the limit aborts the same way rather than failing closed as an invalid definition, and a no-selection extract whose inventory alone exceeds the member limit aborts before any Describe call (#403).

- Imported drafts saved before the versioned import report (#334) no longer break the migration guide: their legacy report entries (path, name and messages only) are rebuilt from the retained original bundle when the draft loads, against the author's current edits, so Ask O guidance renders from a full structured report instead of throwing `MIGRATION_REPORT_INVALID`; malformed current reports are rejected at draft load, and any remaining guidance failure is contained inside the guide with the analysis unchanged (#402).

- Bundle imports now keep a target staged when the native planner returns diagnostics for its bound definition (for example an analysis declaring multiple datasets, whose visuals the current query path cannot execute): the diagnostics are recorded as structural failed-closed findings in the versioned import report instead of being discarded, so such a target is no longer marked imported (#401).

- Embed session shells now carry only the branding images the tenant's appearance actually selects (its logo and favicon) instead of every registered image, and fixed shells are gzip-compressed when the client accepts it like full-app shells already were: a tenant with many registered images, each up to 64 KiB, could push the fixed shell past the runtime's 2 MiB envelope and make a valid embed fail to load (#400).

- Visual-only embed sessions now take their filter and parameter control labels from the issued sheet alone: another sheet that labels the same control differently no longer replaces the issued sheet's title or leaks its authored text into the visual-only response, and a sheet with no matching control falls back to the column or parameter name (#399).

- Embed sessions without claims now keep the pre-#338 bare-digest bootstrap verifier, so during a rolling upgrade an older node can redeem a session a newer node issued (and the reverse already worked). Sessions carrying claims keep the signed verifier format, so an older node cannot redeem them, and a registered session carrying claims (including an explicitly empty SessionTags) keeps its salted credential hash, so its credential stays unusable on older nodes too (#398).

- A migrated analysis now reopens in the embedded editor through its verified dataset binding: the editor validates the definition's single declaration against the server-resolved binding instead of demanding the literal `opensight:dataset:` ARN, so an imported single-dataset analysis opens and saves again while its source ARN is preserved for round-trip export (#396).

- Full-app embeds on the serverless runtime now honor the D-26 idle-reconnect display lease instead of polling session status every 20 seconds: an idle full-app frame hides its content, makes zero requests until Connect, and keeps unsaved drafts across the reconnect (#395).

### Changed

- On-demand workspaces now open directly to sign-in. Submitting the form wakes the workspace, and returning users with a session hint wake and restore automatically. A loading shell shows progress and offers recovery if the workspace cannot be reached (#444).

- The MCP server's Model Context Protocol SDK is updated from 1.32.1 to 1.32.2, picking up explicit-undefined Transport optional properties and registration after connect() when the capability was declared (#418).
- The MCP server's JSON Schema validator (@cfworker/json-schema, a development dependency of the MCP SDK tooling) is updated from 4.1.1 to 4.1.7, picking up embedded-schema anchor scoping and format-conformance fixes (#416).
- The migration extractor's QuickSight SDK client is updated from 3.1169.0 to 3.1182.0, picking up the current QuickSight API endpoint definitions (#415).
- Governed-metric discovery and the metric list now read only the records a page needs: dataset headers for the listing, and schema/calculations for the requested page alone, instead of loading and cloning the whole workspace catalog (analyses, dashboards, metric histories, other owners' sources) before slicing the page (#390).

### Added

- Self-hosted tenant administrators can choose a renderer for workspace charts and embeds. Saving an external preference records the administrator’s license acknowledgement in workspace action history. ECharts continues to render all visuals in this release (#412).

- The waiting list, hosted signup, and operator workspace form now let people share how they heard about OpenSight. People who select an AI assistant can also share their prompt. Operators can review the answers on the request or workspace record (#342).

- Seamless embed step 7: tenants whose appearance config supplies their own product name and logo now get embed frames with no OpenSight branding or notices (D-102 Q7, amending HQ-5 for embedded surfaces only); the `brandingRemoval` capability is supported, and tenants without full branding of their own keep the previous frames exactly (#341).

### Security

- The lockfile now resolves cross-spawn to 7.1.0, clearing CVE-2026-137199 (GHSA-ghv9-86vm-4v8m, command injection on Windows when spawning batch files) that had failed the CI dependency audit on every merge since the advisory published; no direct dependency changed (#445).

- The external renderer loader now enforces the final destination of a deployment file: its path is resolved against an explicit deployment base and the resolved URL must stay on the base's origin and under its path, percent-encoded traversal is refused during validation, and the fetch rejects redirects — a source accepted as a local deployment file can no longer resolve outside the deployment, and any refusal still falls back to ECharts (#428).

- Embed session renewal now rejects all legacy bare-digest verifiers with `INVALID_EMBED_TOKEN`, preventing a damaged grant from losing its access restrictions during renewal. The backend must issue a fresh session for these grants. All new sessions, including untagged ones, use signed verifiers and can renew normally (#427).

- MCP and v1 now return `AI_FIELD_NAME_PII` without echoing the sensitive name when a dashboard description, a dataset query result, or a stored analysis definition exposes a field name that matches a sensitive-data pattern. The check covers governed metric names, synonyms, and expression references, including those in dataset query receipts saved before this fix (#425).

- Governed-metric discovery now shows editors only the columns and calculations their dataset and source policies allow. A prepared dataset that needs a denied column returns an item error without exposing its schema (#424).

- The Unique Values insight no longer discloses a denied column name the caller never supplied: its implicit COUNT carrier is now chosen from the authorized column projection the planner already binds against, so an insight over a permitted dimension plans on the next permitted numeric column (or the permitted dimension itself when no numeric column is permitted) instead of failing with a diagnostic naming a restricted field (#423).

- The visual-present variant of the CLS column-existence oracle is closed: the per-visual planner pass in shared analysis validation now receives the same authorized column projection as the expression binder, so a calculated field named after a denied column no longer produces a duplicate-name diagnostic when the analysis contains a visual — it is admitted exactly like one named after a missing column, on the save, dashboard publish, and bundle import paths alike (#422).

- The calculated-field name-collision variant of the CLS column-existence oracle is closed: denied columns are now excluded from the expression binder entirely on the shared analysis validation, planner, and Ask O paths, so naming a calculated field after a denied column is admitted exactly like naming it after a missing column, while a name colliding with an authorized column still fails the duplicate check; the planner's row-calculation CTE also projects the shadowed physical column out explicitly, so a calculation that shares a denied column's name returns its own calculated values and never the denied column's (#420).

- Shared analysis validation no longer reveals whether a referenced column exists but is CLS-denied: a denied column now fails with the same `UNRESOLVED_BINDING` "unknown column" diagnostic as a missing one across analysis save, dashboard publish, and bundle import, closing the column-existence oracle the planner and Ask O paths already closed in #180 (#411).

- Hosted auth rate limiting now charges the per-peer and per-principal buckets before the deployment-wide global bucket, so a single unauthenticated peer can no longer exhaust the global bucket and deny every login, enrollment, and invitation acceptance across all tenants; genuinely distributed attempts still trip the global cap (#410).

- Legacy (pre-#338) embed grants carrying session-tag claims can no longer be used or renewed on stored claims alone: an already-redeemed legacy anonymous claimed grant now fails closed with `INVALID_EMBED_TOKEN` and must be reissued by the backend, renewal refuses every legacy claimed grant instead of signing its stored request into a new grant, and a pending legacy grant's verifier is upgraded to the signed format atomically when its original bootstrap is redeemed (#397).

- Full-app embed writes now recheck the session deadline immediately before the tenant transaction commits: a session that expires while a guarded write is in flight fails with `EMBED_SESSION_EXPIRED` and the write rolls back — change, usage accounting, and idempotency receipt alike — instead of committing after expiry (#392).

- Full-app embed sessions now enforce the tenant's interaction flags on dashboard queries: the verified session's features travel through the v1 bridge into control resolution, so a parameter override is rejected with `EMBED_FEATURE_DISABLED` when the tenant disabled parameter controls (and a filter override when filtering is disabled), on first execution and on idempotent replay alike; standalone authorized v1 queries are unaffected (#391).

- The verified SES identity ARN accepted for the hosted SMTP sender must now be one literal identity: the IAM `?` single-character wildcard is rejected alongside `*`, `$` (policy variables), and `/` in both the mail module and the serverless validation root, so the string copied into the `ses:SendRawEmail` policy resource can no longer pattern-match multiple identities (#389).

- Single-node reference backups now include the connectable MCP tables: a restore preserves OAuth client registrations and connection history (grants and tokens) while revoking restored grants, consuming restored tokens, and discarding pending consent interactions, matching the serverless restore fence (#387).

- A queued query retry now rechecks the session that started the query before it is sent again: if the workspace or identity changed during the queue-wait backoff, the retry is stopped as superseded instead of running the previous session's query under the new member (#386).

- The ingress operator's plan gate now matches the Free-plan edge it reviews: it rejects any custom response-headers policy, validates the `static_security` CloudFront Function (exact name, runtime, and the reviewed generated CSP in its code), requires the AWS managed SecurityHeadersPolicy on the static behaviors with exactly the viewer-request/viewer-response associations their inputs call for, and fails review if the CSP function is attached to an API or embed behavior (#385).

- The inbound mail forwarder now validates the full original envelope (`mail.destination`), not only the recipients matched by the SES receipt rule: a mixed-recipient message naming anyone beyond the two configured aliases is denied before the stored original is read or anything is sent (#384).

- Scope denials are now recorded in workspace action history: when a verified delegated member (an OAuth/MCP connection) is refused for insufficient scope — either on a direct v1 request or at the hosted MCP tool filter — one denied entry is written under that member and the operation, while requests with invalid credentials and no verified actor still record nothing (#383).

- Workspace action history no longer exposes invitation data to ordinary members: invitation events stay visible with their actor, but the recipient address and the assigned role are redacted for anyone who is not an administrator of that tenant; tenant administrators and the operator audit view keep the full record (#382).

### Fixed

- Closing a full-app embed or cancelling its invocation now releases tenant capacity used by in-flight queries and prevents an interrupted Ask O answer from consuming a credit (#394).

- Ask O now works inside the full-app embed: the Ask button and Enter key submit through explicit handlers instead of native form submission, which the SDK iframe sandbox (no `allow-forms`) blocks, so embedded readers can ask dashboard-scoped questions again (#393).

- Workspace action history now reads through a composite index on the audit table (tenant, timestamp, event): first and cursor pages no longer scan and sort the whole deployment's audit history, so one tenant's activity no longer raises history read costs for every other tenant. The index is added by the owner migration to existing deployments as well as new ones (#388).

- The field-name PII guard now also checks result-column aliases and calculated-field dependencies: a sensitive `fieldId` or a sensitive field referenced by a calculated expression under a benign name stops dashboard questions, dataset queries, and analysis writes with `AI_FIELD_NAME_PII`, while the same text inside a string literal stays data (#381).

- The workspace picker can no longer lengthen a sign-in: the remember-me lifetime chosen before MFA is stored on the picker challenge as a ceiling, completion can only shorten it, and challenges minted before the ceiling was stored issue only the short 15-minute session. The sign-in screen now also says plainly that signing out ends a restored sign-in right away (#380).

- A session restore that loses a concurrent rotation race no longer expires the shared browser cookie: the stale 401 leaves the winning tab's replacement cookie in place, so the next reload still restores, while genuinely dead credentials (unknown, expired, or revoked with no live successor) still clear the cookie (#379).

- Hosted MCP OAuth state is now reclaimed before it can permanently fill registration or backups: expired grant families and abandoned registrations are removed, dead tokens are dropped while replay evidence is kept for a live family's whole life, and the connections list is paged instead of returning a member's entire grant history (#378).

- Hosted MCP now charges one API call for each admitted request, including tool discovery, and meters the exact response bytes sent to the client. Exhausting either quota stops the request before discovery or tool execution (#377).

- Hosted MCP clients in invocation mode now discover only the tools their connection can call. They can list and query prepared datasets, and dataset requests with an idempotency key can replay across invocations (#376).

- Hosted MCP tool results are now budgeted on their final serialized JSON-RPC representation, including gateway base64 encoding: a result that passes the 1 MiB v1 check but would overflow the invocation bridge after the MCP layer embeds it twice now returns the documented `MCP_RESULT_TOO_LARGE` tool response with the request ID preserved, instead of a transport-level 413 that discarded it (#375).

- Insight Top/Bottom Movers wells now project in category-then-time role order even when one computation supplies only the time field and a later one supplies the category, matching the native planner instead of rejecting the projected wells; field IDs that differ only by case are now rejected as collisions on the web path too, matching the planner's case-insensitive rule (#367).

- A table with no dimension is now rejected before query execution when it carries an explicit row sort on a measure alone, instead of running a query whose result the table visual cannot display (#366).

- Insight anomaly narratives now retain only the formatted matches a reader can reach — the five the default narrative displays, or the exact item positions a custom narrative references — alongside the true match count, instead of building a formatted record for every match an admitted multi-computation narrative finds (#365).

- Insight anomaly work is now budgeted over the computations that will actually run, before any of them starts: a period-to-date or forecast computation placed first no longer sorts the series or forecasts before an oversized anomaly workload is rejected, and anomaly computations a custom narrative never references no longer count against the budget (#364).

- Author visual exports now come from the card that displays the visual on both rendering paths: a standard fixture-preview card registers its compiled table so its CSV/Excel download matches the rows it shows instead of reporting that no data has loaded, and a live card whose visual fails compilation no longer exports raw untransformed rows — export is cleared, matching the error the card displays (#363).

- Join fan-out diagnostics now sum every key group that matches an opposing key under the database's cross-type equality, so two distinct high-precision keys that both equal one floating-point key correctly report a multiplicity of 2 and trigger the fan-out warning instead of reporting 1 (#362).

- Hosted storage usage and publish quotas now count each stored dataset generation while readers still hold it. Its bytes become available again as soon as the last reader releases it or recovery removes the file (#361).

- MySQL, MariaDB, and Redshift queries now replace text cells over 16 KiB, or a lower configured byte limit, with a marker before sending results to the driver. Queries still process every row (#360).

- Insight computation bindings with a blank field or column name, or a missing or blank dataset identifier, are now rejected before author rebinding can replace them with valid wells and issue a query the compiler would have rejected as supplied (#359).

- Governed-metric combination and formatting now use the publication each field's reference actually selects: a pinned version keeps its own aggregation semantics and format, and an unpinned reference uses the current publication — never whichever publication of the same metric happens to be listed first (#358).


- Deleting a stored dataset is now serialized with publishing it (#357): cleanup runs under the same per-key exclusion as publication, only a confirmed missing dataset counts as deleted when cleanup decides which generations to keep, and a publish retires the generation that was current under its lock — so a dataset recreated during a delete can no longer lose its published table to the delete's cleanup, and a superseded publish can no longer leave an intermediate generation orphaned on disk.

- Saving or importing a recipe during a stored-table refresh keeps the latest published rows readable and preserves the refresh's storage reservation (#356).

- The reference PostgreSQL deployment now starts with durable stored tables enabled (#355): the startup sweep reads the stored-table inventory through scoped tenant transactions instead of one unscoped cross-tenant read the restricted tenant connection rejects, and an unreadable dataset body now stops startup instead of risking the sweep of a retained generation.

- The hosted sign-in screen's lifetime help no longer says reloading or closing the page ends sign-in (#344): since session restore (#282), both remember-me choices are signed back in automatically until the original session deadline (15 minutes, or the configured session up to 600 minutes).

- Reduce authenticated dashboard request work in the CloudFront viewer by dispatching through the relevant shared route family and using constant-time header-policy lookup (#347).

- Restore hosted Lambda startup by resolving ZIP inflation through the dependency's explicit Node module entry point; release images now check startup with Lambda's experimental module features disabled (#332).

- Keep MCP discovery routing within the CloudFront Free plan cache-behavior limit while rejecting unknown OAuth paths at the edge (#332).

- Route the three MCP OAuth discovery endpoints through the uncached hosted API in both AWS infrastructure entry points (#332); discovery previously reached static hosting and returned a missing page.

- Hosted page reloads silently restore a valid sign-in using a rotating HttpOnly refresh cookie, waking sleeping workspaces before opening the app. Logout and revoked access prevent restoration; bearer tokens remain only in memory (#282).

- MCP OAuth exchanges and revocations now have separate per-connection budgets, so independent connections behind one host do not share a ten-request IP limit or consume interactive sign-in budgets; unknown credentials retain dedicated abuse limits (#332).

- Hosted MCP now reports `MCP_RESULT_TOO_LARGE` for unsupported large results instead of returning an unusable chunk descriptor as tool success; the error directs callers to reduce the result size (#332).

- Updated the dashboard grid dependency with upstream drag, resize, collision, and touch interaction fixes (#292), and aligned React with its DOM and test renderers at 19.3.1 (#291).

- The operator tenant detail page now states the billing state plainly in waiting list mode (#326): since the waiting-list change (#241), a tenant on a deployment without Stripe configured has a billing record, so the page showed tier facts with no notice and operators could not tell billing was unconfigured. The Plan & billing section now says billing is not configured on this deployment, that the tenant is in waiting list mode with no payment links, and that a plan is granted manually by an operator when the administrator requests one. Checkout-mode tenants are unchanged.

- Visual queries now recover from transient queue pressure instead of dying as permanent errors (#325): when the server rejects a query with `QUEUE_WAIT_EXCEEDED` (HTTP 429) because the tenant's queued wait expired under concurrent tile loads, the web client retries up to twice with a short abort-aware backoff and renders the result once the queue drains; budget and admission refusals remain final, and a persistent queue-wait rejection still surfaces after the retries. The J4 persona journey's author chart wait now uses the same 45-second timeout as the journey's other chart waits.

- Insight projected wells now deduplicate bindings by canonical semantics instead of raw JSON text (#322): an omitted date grain and an explicit DAY on the same field are one dimension (matching the native planner), reordered JSON members no longer defeat deduplication, the first original definition is preserved unchanged for export, and one fieldId bound with conflicting column, dataset or grain semantics across computations fails closed with `INSIGHT_FIELD_UNBOUND` instead of projecting two wells that fail validation after native admission.

- Native planning now enforces the Insight two-measure limit before query execution (#321): an Insight collection whose computations together derive three or more distinct measures (for example a metric comparison over revenue and profit plus a maximum/minimum over a third measure) planned successfully and only failed in the web narrative compiler with `INSIGHT_VALUES_REQUIRED`; the planner now rejects it at planning time with `INVALID_INPUT`, matching the renderer's collection cardinality rule, with planner↔renderer agreement tests covering both the admitted two-measure boundary and the rejected three-measure collections.

- Native planning now admits a `CategorySort` FieldSort on a bound measure (#320): the category editor's 'By field' selector offers bound measures and serializes the pick as a FieldSort on the measure's field ID, which the web compiler accepts, but the native planner required the first category dimension for both sort variants — a bar grouped by region and sorted by revenue rendered interactively yet failed native planning with `INVALID_INPUT`. FieldSort admission now matches the compiler (any bound dimension or measure); AggregationSort keeps the category-dimension requirement.

- Native planning now validates renderer-compatible field wells before admitting a CategorySort, CategoryItemsLimit or table RowSort (#319): a visual whose measures are not explicit SUM bindings (or governed metric bindings) — or a pie with more than one measure, or a category chart with more than one category dimension — fails at planning time with a named error instead of executing a query whose result the web compiler would reject at render or export. Definitions without a sort/limit admission keep the planner's wider native allowances, and planner-admitted definitions are covered by planner↔compiler agreement tests.

- Trended KPIs now reject a non-SUM primary measure before any author query executes (#318): one shared eligibility check covers the primary and target bindings at field assignment, draft validation and query construction, and the visual card names the specific `KPI_TREND_AGGREGATION` diagnostic instead of running a grouped query the compiler would reject. Previously only the target was guarded, so a governed AVG primary with a trend group wasted the query and left an unrenderable author state.

- Insight anomaly computations now share work and respect a documented budget (#317): the chronological preparation is decoded and sorted once per narrative and the median/MAD statistics are computed once per distinct measure instead of once per computation, and a series over 100,000 points or a total estimated work above 8,000,000 units fails closed with `INSIGHT_ANOMALY_WORK_EXCEEDED` before any anomaly sorting, rather than repeating full-series sorts up to the 100-computation limit.

- Shared cell sorting is now a consistent total order for mixed-type columns (#316): numbers sort before strings and strings before booleans, each in their established within-type order, with null still last in either direction. The previous numeric-pair/string-otherwise rule was intransitive (2 < 10, 10 < "15", "15" < 2), so category and facet limits could keep different members depending on row order.

- KPI trend groups now detect duplicates on the canonical decoded period (#315): equivalent date labels (`2025-01` vs `2025-01-01T00:00:00Z`) and distinct timestamps inside one declared period are rejected as duplicate trend groups instead of silently counting as separate observations in the total, sparkline and comparison. Every date label is decoded through the shared grain-aware decoder, matching the Insight fix in #259/#265.

- Author CSV and Excel exports now download the visual's compiled data-view table instead of the raw query rows (#314): visual sorts, category/facet limits (including the “Other” bucket) and table/pivot presentation ordering reach the download, matching what the visual shows and what the hosted dashboard CSV already exported.

- KPI trend totals, target totals and category/small-multiple “Other” buckets now combine governed measures only when their aggregation semantics are proven (#313). SUM/COUNT add and MIN/MAX take extrema; ratios, weighted averages, AVG, DISTINCT_COUNT and missing metric definitions fail with `NONADDITIVE_MEASURE_COMBINATION` when groups must be combined. Single-group values remain usable.

- Prep join diagnostics now count matches with native join-key equality (#311): the counts are computed by the engine over the bounded samples with a real grouped join on the raw key values, instead of formatting keys to milliseconds and comparing them as JavaScript numbers/strings. Timestamps differing below a millisecond, decimals differing beyond float precision, and mixed native types (REAL vs DOUBLE, DATE vs TIMESTAMP) now count exactly as an actual join counts them, in both dialects.

- Prep join diagnostics no longer fail on MySQL/MariaDB and Redshift sources larger than the 10,000-row sample (#310): the sample/probe row contract is now explicit in the read limits — diagnostics reads forward the probe row (row 10,001) to the sink so truncation is reported instead of erroring, while ordinary dataset reads keep treating that row as the overflow sentinel and byte guards still apply to every row including the probe.

- Stored (computed) table generations orphaned by a crash around publication are now recovered (#309): deferred deletions of leased generations are persisted in a per-key journal, startup and pre-publish reconciliation delete any generation the metadata does not reference while never unlinking a referenced or actively leased file, and storage accounting counts the current generation plus a pending replacement together instead of taking the larger of the two.

- Table downloads now admit encoding memory before allocating copies, stream CSV in bounded chunks, and isolate XLSX encoding in a cancellable worker (#308). Slow or disconnected clients keep their response memory and work reservations until transmission or cleanup finishes, so concurrent downloads cannot bypass admission.

- Hosted Tables page no longer hides computed tables when input tables are unavailable (#307): hosted input-table paths now answer 404 `RESOURCE_NOT_FOUND` (the #285 contract), and the Tables page renders that as an input-tables unavailable notice alongside the computed tables instead of a page-level "Could not load tables" error. Authorization and other input-table errors still fail the page.

- Computed table publication now records the stored-child generations actually read and rejects a concurrent child refresh before committing the parent (#306). A rejected refresh keeps the last good parent table with a named failure, removes the unpublished artifact, and releases its storage reservation; older rows can no longer be mislabeled current by stamping a newer child generation.

- Computed table freshness status can no longer restore a deleted stored generation (#305): materialization status writes (stale marking and refresh-failure records) are now generation compare-and-swap — if a concurrent refresh has published a newer generation and removed the old file, the delayed status write is rejected with `STORED_GENERATION_CHANGED` and the newer pointer stands, instead of pointing metadata at a removed file and failing reads with `STORED_ARTIFACT_INVALID` until the next refresh.

- Redshift auto-discovery no longer claims RDS discovery (#304): the discovery service only calls the RDS API, which cannot see Redshift clusters (they live behind Redshift's own `DescribeClusters` API), so the `redshift` registry entry is now an honest hosted stub, RDS responses are no longer classified into the manual Redshift connector, and the docs say so. RDS/Aurora discovery and the manual Redshift connector are unchanged.

- Redshift and MySQL/MariaDB library queries now enforce row, per-cell and cumulative byte limits while streaming, before drivers buffer the full result (#303). Oversized results close the connection and fail explicitly instead of risking unbounded memory or returning partial aggregates; trusted callers can lower the hard caps.

- Athena execution parameters are now encoded as typed SQL literals (#301): string and datetime parameters are sent as quoted literals with apostrophes escaped, so string/date filters match instead of being read as expressions, while numeric parameters stay bare. Numeric-looking strings and expression-shaped input stay inert quoted literals, and the parameters remain separate from the query string.

- Opening a deleted, missing or inaccessible notebook now shows an item-level "Notebook not found" error instead of the false server-wide "Notebooks are not available on this server" notice (#299): the Notebooks page reserves that notice for the hosted unsupported contract (`RESOURCE_NOT_FOUND`, #285) and for a failed notebook-list load, while a detail load's `NOTEBOOK_NOT_FOUND` is reported as the single notebook being gone.

- Forecast work-bound regressions now assert the work itself (#298): `computeForecast` can report the grid tier selected, the filter runs and steps performed, and the seasonal ring-buffer writes via a `ForecastWorkStats` out-parameter, and the tests pin exact counts at the step-budget thresholds — a regression to the unconditional full grid (issue #262) or to the O(season-length) seasonal rotation now fails on counts instead of passing on output shape alone. No forecast results change.

- Forecast work-bound regressions now also count seasonal element accesses through the state array itself (#368): the ring-buffer write counter records one logical update per step regardless of how the step is implemented, so `ForecastWorkStats` now additionally reports every seasonal-state element read and write (counted by an instrumented array wrapper), and the tests pin the exact total and a constant per-update bound — a whole-season copy or scan hidden inside one step now fails on counts even though the logical update count is unchanged. No forecast results change.

### Security

- MCP token and revocation requests now have their rate-limit budget enforced before any shared authentication lock is taken (#374): the token endpoint establishes client, credential, and PKCE binding with plain lookups and charges the bound or unbound budget first, so traffic already over its limit is refused with 429 without touching the signing-key, tenant, or grant locks, and an exhausted global budget no longer creates new per-peer limiter buckets. Verified replays and dead grants are still decided under the lock, so replay revocation keeps working over an exhausted budget (#373).

- Replaying an already-exchanged MCP authorization code now revokes the connection it minted even after the code's 60-second exchange window has passed, for the whole life of the grant — but only once the client, redirect URI, and PKCE verifier all check out, so an unverified replay claim cannot kill a live connection (#373).

- OAuth revocation now accepts only access and refresh credentials (#372): the revocation lookup previously matched any credential hash belonging to the public client, so presenting an authorization code — fresh, consumed, or expired — revoked the whole MCP connection without the PKCE verifier required at exchange. A code is now treated like an unknown token and leaves the connection intact.

- A confirmed logout now revokes the whole browser sign-in, not just the session the presented cookie was issued under (#371): sign-ins carry a stable session family that session restore and workspace switch inherit, and logout revokes every session and refresh credential in the family — previously, if a restore committed first, logout with the preceding cookie reported success while the replacement bearer and refresh cookie stayed valid until their original deadline.

- MCP discovery no longer returns sensitive field names to a model host (#370): dataset and source describe now apply the `AI_FIELD_NAME_PII` stop to the permitted schema before any representation is built, and governed-metric discovery (list, describe, version history, and export) applies the same stop to metric names, stored synonyms, expression field references, and promoted-calculation names in current and historical definitions — each stops with HTTP 400 `AI_FIELD_NAME_PII` without echoing the sensitive name, where previously a connector could receive a name that its own dataset queries would refuse. The metric-datasets index fails an affected dataset's item closed with the same error code instead of returning its columns or calculations.

- MCP credential replay now revokes the whole connection even when an earlier refresh narrowed its scopes; client and PKCE binding remain required before revocation (#332).

- The field-name PII stop now reaches the v1 machine surface that MCP tools map to (#328): `AI_FIELD_NAME_PII` was previously enforced only on the generative Ask O routes, so an AI agent working through MCP never hit it. Dataset queries now check the dataset's permitted (CLS-filtered) columns plus the query's own field names, dashboard questions check their query's field names, and analysis create/update checks every field reference in the definition — each stops with HTTP 400 `AI_FIELD_NAME_PII` before execution or storage, without echoing the sensitive name. The J10 persona journey's PII step now passes as a real assertion instead of a recorded gap.

- Athena queries now require a scanned-byte cost bound before they start (#302): the connector's workgroup setting is required, and the executor verifies via `GetWorkGroup` that the operator-selected workgroup enforces a per-query `BytesScannedCutoffPerQuery`, failing closed with `INVALID_CONNECTOR_CONFIG` when it does not. While polling, reported `DataScannedInBytes` are checked against the verified cutoff; an execution that passes it is stopped and rejected instead of returning results. Athena configurations without a workgroup environment name no longer validate.

- S3 operator grants are now scoped to the tenants allowed to use them (#300): each `OPENSIGHT_S3_SOURCES` entry binds its exact config to required `tenantIds` (plus optional `namespaceIds`/`userIds`), enforced at browse, at source creation, and on every later admission of a stored S3 source — knowing another tenant's allowlisted config no longer lets an author browse or ingest it with the operator's credentials. Pre-#300 bare-config entries are rejected at startup; operators must wrap each config in the grant shape and name its tenants.

### Changed

- Separate the verified application email sender from the sandbox recipient and budget-alert address (#117).

- Prep join diagnostics now support hosted file/S3 uploads, nested BLAZE/STORED snapshots, and governed input tables with bounded preview counts and honest truncation provenance (#288). Older uploads or artifacts without a persisted sample require explicit re-upload or refresh; diagnostics never recompute cached recipes.

- Forecast grid search work is now bounded (issue #262): the seasonal state rotates through a ring buffer (O(1) per observation instead of an O(season-length) array copy), fitted values are retained only for each candidate's winning grid point, and a step budget (`MAX_FORECAST_GRID_STEPS`) steps very long series down to deterministic coarser grid tiers — the maximum-seasonality case (season 366, 732 observations) still runs the full grid, with identical results on ordinary series.

- Docs pages now carry the full OG/Twitter social block with the shared og-image and each page's own title and description; docs pages link the pricing page, the migration guide links the QuickSight alternative and pricing pages, the alternatives/versus pages cross-link the QuickSight alternative page, pricing links onward to the alternatives and migration pages, and pricing serves a SoftwareApplication JSON-LD with the hosted tier offers (#239).

- Marketing meta batch: the page titles and meta descriptions on the home, pricing, QuickSight/Tableau/Power BI alternatives, Metabase/Superset versus and docs pages now match the approved values exactly — no truncated titles and no auto-truncated excerpt descriptions on those pages; the docs generator carries the approved docs values as explicit meta overrides (#238).

### Added

- Hosted embed SDKs can receive selection, filter, navigation and save events, update reader filters, navigate or refresh the current view, and register visual menu actions that return only their declared, column-authorized values (#340).

- Tenant administrators can theme embedded views and full-app sessions with validated design tokens for colors, chart palettes, fonts, corners and spacing. The offline preview includes light and dark examples (#339).

- Product backends can issue registered and delegated embed sessions with signed account or other attribute claims. Dataset tag rules narrow the rows a viewer can read, existing column permissions still apply, and an unusable claim denies the read (#338).

- Tenant administrators can limit embed experiences and controls. Hosts can hide or disable menus, authoring and other actions, and the header for each SDK mount within the session grant (#337).

- Registered full-app embeds can land on dashboards, the data catalog, the real analysis editor, preparation or configured Ask O, navigate in-frame, and keep editing after repeated saves in the same session. Existing resource permissions, RLS/CLS and revocation remain enforced; the four fixed embed experiences retain their behavior (#336).

- Live dashboard and visual embeds now offer working filters and parameter controls when enabled by the tenant, with typed frame-local state, reset to saved defaults, and viewer RLS/CLS enforced on every refresh; both capabilities remain off by default (#335).

- Customer-run QuickSight definition extractor with a List/Describe-only IAM policy, local credential-free outputs, diff-aware manifests and a shared versioned import-report contract with finding fingerprints and per-asset coverage. Multi-member bundle JSON works with the existing local importer. Hosted v1/CLI/SDK/MCP imports atomically retain member-owned reports and stage unresolved assets; Ask O provides deterministic extractor guidance and fingerprint-grouped remediation proposals that require normal authoring confirmation (#334).

- Native planning now admits Insight `TotalAggregation` computations (phase-plan parity slice `parity-insight-total-aggregation-planner`; no GitHub issue). A total binds only its SUM measure and derives no dimension, so a collection containing one takes its single dimension from a sibling computation and a total-only collection still fails closed — completing native planner admission for all eleven web-supported Insight computation kinds.

- Hosted MCP connections now use dynamic public-client OAuth with PKCE and member consent, read/write scopes, one-hour access tokens, rotating refresh tokens, and self-serve revocation under Account. The same 58 tools retain v1 governance and member-attributed action history (#332).

- Insight custom narratives now import, render, export unchanged and can be authored with computation/measure placeholders and number/date formats (#333, IDD D-96 custom narratives). Templates reuse the existing query results and computation values; unsupported syntax, unresolved references and rendered text over 1,000 characters fail with named errors.

- Pivot column labels can now be sorted independently at each Columns level with QuickSight `ColumnLabelSort`, including editable Properties controls and bundle/native round-trips (phase-plan parity slice `parity-pivot-column-label-sort`; no GitHub issue). Label sorts override the same field’s flat field sort; measure-based ColumnSort keeps precedence at the outermost level, with row order and all values preserved.

- Pivot RowLabelSort orders each row dimension by its labels, with per-field Row label sort controls, validated editable bundle/native imports, and stable precedence alongside field and measure sorts (phase-plan parity slice `parity-pivot-row-label-sort`; no GitHub issue).

- Workspace members can inspect tenant-scoped action history through the v1 API, MCP, CLI and headless SDKs, including the delegating member identity and outcomes of successful, denied and failed hosted v1 calls (#330).

- Agents can ask grounded generative questions through the v1 API, MCP, CLI and TypeScript/Python SDKs (#329). Managed asks share the existing workspace AI spend cap, capability and field-name PII checks; queries execute separately from generation.

- Agents can discover governed metrics and their versions through MCP, CLI and both headless SDKs, then query historical published versions with `__metric_<id>@v<version>` references; draft and missing versions fail closed (#327).

- Bounded SES forwarding for support/privacy aliases with private retention and duplicate-send protection (#209).

- Native/API insight visuals with a MetricComparison computation (one measure compared against a distinct target measure over the bound date or category dimension) now pass query planning with strict binding, required-measure, distinct-measure and SUM validation and unchanged query plans; the narrative consumer still owns comparison math and sentence rendering (phase-plan fallback: parity-insight-metric-comparison-planner; no GitHub issue).

- Native/API insight visuals with a GrowthRate computation (latest period versus previous period over the bound date dimension, PeriodSize 2) now pass query planning with strict date, SUM and period-size validation and unchanged query plans; the narrative consumer still owns growth-rate math and sentence rendering (phase-plan fallback: parity-insight-growth-rate-planner; no GitHub issue).

- Native/API insight visuals with a PeriodOverPeriod computation (period comparison over the bound date dimension) now pass query planning with strict date and SUM binding validation and unchanged query plans; the narrative consumer still owns period comparison math and sentence rendering (phase-plan fallback: parity-insight-period-over-period-planner; no GitHub issue).

- Native/API insight visuals with a TopBottomRanked computation (top/bottom groups of the bound date or category dimension) now pass query planning with strict type and result-size validation and unchanged query plans; the narrative consumer still owns ranking, limiting and rendering the groups (phase-plan fallback: parity-insight-top-bottom-ranked-planner; no GitHub issue).

- Native/API insight visuals with a MaximumMinimum computation (highest/lowest group of the bound date or category dimension) now pass query planning with strict validation and unchanged query plans; the narrative consumer still owns picking and rendering the extreme group (phase-plan fallback: parity-insight-maximum-minimum-planner; no GitHub issue).

- Native/API table visuals with a row sort now pass query planning with strict validation and unchanged query plans; the compiler/consumer still owns display ordering (phase-plan fallback: parity-table-row-sort-planner; no GitHub issue).

- Native bar, line/area and pie definitions now admit a category items limit (top-N with Other grouping) with strict validation and unchanged query plans; the compiler/consumer still owns computing the limit over result rows (phase-plan fallback: parity-category-limit-planner; no GitHub issue).

- Native bar, line/area and pie definitions now admit category field and measure-aggregate sorts with strict validation and unchanged query plans; the compiler/consumer still owns display ordering (phase-plan fallback: parity-category-sort-planner; no GitHub issue).

- Native KPI definitions with a measure-based trend sort can now be planned/executed through the native query endpoint, with strict validation and unchanged grouped queries; the consumer/compiler still owns display ordering (phase-plan fallback: parity-kpi-trend-agg-sort-planner; no GitHub issue).

- KPI trend groups can sort by a bound measure aggregate, with editable measure/aggregation/direction controls, null-last ordering, comparisons following the reordered groups, and validated draft/native/bundle round-trips (phase-plan fallback: kpi-trend-aggregation-sort; no GitHub issue).

- KPIs support an editable Target value, targets at the primary aggregate grain, accessible progress bars with honest unavailable states, and signed trend-comparison arrows; bundle/native imports retain unsupported definitions (phase-plan fallback: parity-kpi-targets; no GitHub issue).

- KPIs support an optional date/categorical Trend group, typed ascending/descending TrendGroupSort, grouped SUM totals, line/area sparklines, last-group comparisons and editable bundle/native round-trips (phase-plan fallback: parity-kpi-trend-group-sort; no GitHub issue).

- Pivots can sort outer row groups by a bound measure aggregate, with stable ties, nulls last, unchanged totals/subtotals, editable Row sort controls and draft/native/bundle round-trips (phase-plan fallback: parity-pivot-row-sort; no GitHub issue).

- Pivots can sort outer column groups by a bound measure aggregate, with stable ties, nulls last, unchanged totals/subtotals, editable Column sort controls and draft/native/bundle round-trips (phase-plan fallback: parity-pivot-column-sort; no GitHub issue).

- Category sorting by a bound measure aggregate (Sum, Average, Min, Max, Count or Distinct count), with stable per-facet ordering before category limits and editable bar/bar100/pie Properties controls (phase-plan fallback `parity-aggregation-sort`; no GitHub issue).

- Pivots can sort each row or column dimension ascending or descending by its own values, with nulls last, unchanged totals/subtotals, editable Field sort controls and draft/native/bundle round-trips (phase-plan fallback: parity-pivot-field-sort; no GitHub issue).

- Tables can sort rows ascending or descending by any bound dimension or measure, with nulls last, intact totals/subtotal groups, editable Row sort controls and draft/native/bundle round-trips (phase-plan fallback: parity-table-row-sort; no GitHub issue).

- Small multiples panels can sort ascending or descending by their facet field before panel limits select the first N, with Other kept last, editable Multiples Options controls and draft/native/bundle round-trips (phase-plan fallback: parity-sm-sort; no GitHub issue).

- Bar, 100% stacked bar, line, area and combo charts now compute category limits with optional Other buckets, per-panel display-order semantics, editable Properties controls and native/bundle round-trips (phase-plan fallback: parity-category-limit; no GitHub issue).

- Insight anomaly computations now detect unusually high or low dated values with deterministic median/MAD statistics, optional direction and sensitivity filters, and an **Anomaly (date required)** authoring preset. Native and bundle configurations round-trip; insufficient data is reported honestly. This is statistical detection, not QuickSight's ML (phase-plan fallback: insight-anomaly; no GitHub issue).

- Prep join diagnostics show matched output rows, unmatched rows per side, and fan-out multiplicities on bounded preview samples with explicit truncation provenance (#286). Local DuckDB/PostgreSQL and hosted admitted SQL sources share the same counts and one ten-second deadline; unsupported full-payload/cache inputs report a named unavailable error, and the static demo remains schema-only.

- Computed tables (issue #280): a dataset pipeline can be published in stored mode — Publish writes the pipeline output as a durable Parquet table that survives restarts and is never Blaze-evicted, counts against the storage quota (a publish or refresh that would exceed it stops before running and reports by how much), and works everywhere a dataset works (visual source, pipeline input including other computed tables, declared notebook input). Refresh swaps the stored table atomically; a failed refresh keeps the last good table, labeled with the failure and its time; an input change labels the table stale while its stored rows keep serving. The Data section gains a Tables surface listing computed and input tables together by kind (rows, size, last refreshed, state; empty state offers a single "Create from a dataset" action), and a published table can be downloaded in full as CSV or XLSX, counted against the egress quota and absent entirely when the workspace disables downloads.

- Prep joins offer name/type key suggestions that require confirmation and labeled Venn choices; every transformation exposes read-only shared-compiler SQL and named compile errors (issue #279). Join match diagnostics follow separately under #286.

- Dataset preparation now offers structured and bounded advanced Window steps for ranking, running/moving calculations, lag/lead and buckets, a Keep first/latest row per group recipe, and optional full-row append deduplication (issue #278).

- Persona Journey 11 covers notebook authoring, governed SQL totals, published run views, explicit re-runs after data changes, calibrated result byte limits and history eviction, plus the hosted availability boundary; it records the current hosted 503/error-banner regression against the designed unavailable notice (issue #277).

- RDS, Aurora and Redshift auto-discovery is now implemented as a library discovery service over the RDS API (issue #274): DB instances and clusters in the configured region are classified by engine into the matching manual connector (PostgreSQL, MySQL, MariaDB, Redshift manual), returning endpoints and identifiers only — never credentials — and a discovered resource becomes a source config built from user-supplied environment variable names, validated by the manual connector's own rules. Fake SDK coverage verifies classification, pagination and the no-credentials rule; hosted provisioning and live AWS verification remain follow-on work.

- S3 objects can now become hosted file sources and prepared datasets, with bounded prefix browsing, operator-allowlisted environment-name configuration, all five upload formats, and the existing file/XLSX size guards (#273). Fake SDK coverage verifies the flow; live AWS verification is Tom's follow-on.

- Athena now has a library query connector with a dedicated SQL dialect, typed results, bounded polling/pagination, timeout and abort cancellation, and sanitized failures (issue #272). Fake SDK tests verify the execution flow; hosted provisioning and live-account verification remain follow-on work.

- Manual Redshift sources now support registered-table discovery, dataset preparation and direct/BLAZE visual queries with tenant/RLS/CLS enforcement, credential rotation and a dedicated SQL layer over the existing pg driver (issue #271). Loopback coverage verifies wire flow and generated SQL; live-cluster verification remains pending.

- MySQL and MariaDB hosted sources now support registered-table discovery, dataset preparation, direct/BLAZE visual queries, tenant/RLS/CLS enforcement and credential rotation, with matching-source selection in the app (issue #270).

- Native and hosted query planning now supports Insight visuals: the secured
  planner derives dimensions and measures from the insight computations
  (forecast, period-to-date, unique values with a plan-only COUNT carrier,
  and top/bottom movers over category and time), validated with the same
  rules as bundle import, so insight dashboards plan through the hosted path
  with row- and column-level security intact (#257).

- Live-result cache statistics now report active fills and tracked fill keys,
  with executor regressions that detect retained fill state after distinct local
  and PostgreSQL failures (#246).

- Insight top/bottom movers computations, ranking categories by percent or
  absolute change in the bound measure between the latest dated period and the
  preceding calendar period, with validated native import/export, disclosed
  exclusions and honest unavailable sentences (parity-insight-top-bottom-movers,
  phase-plan fallback; no GitHub issue).

- Insight unique-values computations and an authoring preset, listing the
  distinct bound-category values in deterministic typed order, with validated
  native import/export and category-only execution for visuals whose
  computations are all UniqueValues (parity-insight-unique-values, phase-plan
  fallback; no GitHub issue).

- Insight period-to-date computations and a date-required authoring preset, with
  UTC calendar-period totals, validated native import/export, null disclosure and
  honest unavailable reasons (parity-insight-period-to-date, phase-plan fallback;
  no GitHub issue).

- Insight forecast computations and a date-required authoring preset, using the
  shared statistical forecast engine for the final projected value and prediction
  interval, with validated native import/export and honest unavailable states
  (parity-insight-forecast, phase-plan fallback; no GitHub issue).

- Detailed tooltips for radar polygons and sankey links, with governed value
  formats and field visibility. Sankey nodes keep basic text; aggregate extra
  fields warn instead of inventing row values (parity-radar-sankey-tooltip,
  phase-plan parity slice; no GitHub issue).

- Detailed tooltips for waterfall visuals: delta bars (plain and breakdown
  mode) show their source row's category, breakdown, measure and extra
  fields, while subtotal, Other and Total bars keep the basic tooltip
  (parity-waterfall-tooltip, phase-plan fallback; no GitHub issue).

- Detailed tooltips for treemaps, word clouds, box plots and histograms, with
  hierarchy/weight values, group statistics and bin frequencies. Leaf/word
  extras follow their source rows; box/histogram extras warn instead of showing
  fabricated values (parity-tooltip-aggregate, phase-plan fallback; no GitHub issue).

- Statistical forecasts on date-based area charts, including each measure in
  small-multiples panels: dashed fitted/future segments, prediction intervals,
  Forecast properties, and editable bundle import/export (parity-forecast-area,
  extends #235).

- Small multiples panel limits in Multiples Options, with first-N panels and
  optional merged Other totals shared by charts, detailed tooltips and view-data;
  limits and facet fields survive editable bundle import/export (parity-sm-limit,
  phase-plan fallback; no GitHub issue).

- Hosted workspaces can request Light, Regular or Heavy plans when Stripe is unconfigured, change or withdraw a pending request, and keep their data without a retention countdown while waiting. Operators can review the queue, grant plans immediately or decline requests; request notifications and grant confirmations explain that no payment is taken (#241).

- Statistical forecasting on line charts with a date dimension: a dashed forecast continuation with a shaded prediction interval (80/90/95%), fitted values for trailing periods, and Auto/None/Custom seasonality, computed with exponential smoothing (ETS/Holt-Winters, corrected-AIC model selection) in the web layer so author view, dashboards, small multiples, and PDF export agree. Edited in the Properties panel's Forecast section; QuickSight `ForecastConfigurations` import and export round-trip, with boundaries applied as clamps. Series with fewer than 4 points render actuals with a quiet note instead of a forecast (#235).

### Fixed

- Enforce static frontend CSP through a CloudFront Function supported by the Free pricing plan, preserving API and embed policies (#110).

- Insight visuals reject malformed or unsupported nested field bindings before changed author wells can replace them, preventing queries for invalid category, time, value, and comparison bindings while preserving valid well changes (#297).

- Job deliveries now enforce both the 10-attempt sequence limit and the 30-attempt cumulative limit atomically in both runners, including recovery and operator retries. Migrated deliveries with 29 prior attempts can make only one more attempt, even after restart (#296).

- Hosted AI receipt cap admission is now serialized per tenant on Postgres (#295): a transaction-scoped advisory lock keyed by tenant holds the expiry cleanup, usage read and receipt insert in one critical section, so concurrent requests under distinct idempotency keys can no longer both claim the final entry or byte slot. SQLite admission already serialized and is unchanged.

- Hosted AI receipt admission now counts retained answer and revision payloads in UTF-8 bytes on both databases (#294), matching how incoming payloads are measured, so retained non-ASCII receipts can no longer collectively exceed the per-tenant byte limit.

- Hosted servers now answer every `/api/notebooks*` path with 404
  `RESOURCE_NOT_FOUND` instead of the generic 503 capability fallback
  (#285), so the Notebooks page on a hosted server shows its designed
  "Notebooks are not available on this server" notice instead of an
  error banner. Hosted notebook support remains out of v1.

- The generated connectors docs page is current again (#284): it now
  describes the shipped S3, MySQL/MariaDB, Redshift and Athena connectors
  instead of the pre-connector-batch text. The stale page also failed the
  site check that runs in the CI test stage, taking master CI red.

- Insight top/bottom movers now reject category/time bindings that resolve
  against wells listed in the opposite order (#268): normalization resolves
  each computation's category and time bindings and fails with
  `INSIGHT_FIELD_UNBOUND` when they are not the category dimension first
  and the time dimension second, instead of discarding the resolved indexes
  and executing with the fields swapped (a date-decoding failure for a
  categorical field, or silently wrong grouping/period semantics with two
  date fields). Multiple movers computations with inconsistent
  category/time roles against the same wells are rejected the same way.

- Insight configurations are now validated completely before any author
  query is issued (#267): draft admission rejects malformed native
  configurations (unknown variants, unsupported properties, duplicate
  computation IDs, custom narratives, mixed top/bottom-movers collections),
  query construction applies the compiler's structural and field-binding
  validation against the visual's own wells and fails closed with no query
  instead of substituting an ordinary query, and bundle import now enforces
  the same Movers-only collection rule as the compiler in both dialects.

- Insight unique-values narratives are now bounded (#266): at most 20
  categories are named in the sentence, each label is truncated at 100
  characters, and the named text is capped at 1,000 characters in total,
  with the omitted category count disclosed in the sentence. The complete
  authorized result remains available through View data/export.

- Insight top/bottom movers now reject duplicate decoded category/period
  pairs (#265): two rows for the same category whose time values are
  different spellings of the same period (for example `2024-01` and
  `2024-01-01` under a MONTH grain) fail with `INSIGHT_VALUE_INVALID`
  instead of one silently overwriting the other and making the ranking
  depend on input order.

- Waterfall detailed tooltips now escape rich-text markup in aggregate
  (subtotal/Other/Total) bar labels and values (#264): a category name
  containing markup such as `{style|text}` displays literally in the
  aggregate fallback, matching the delta-bar detailed path, instead of
  being interpreted as ECharts rich text.

- Imported line/area forecast configurations are now validated in full before
  any editable state is built (#263): a malformed configuration — a string
  boundary, an unknown property, an inverted boundary pair, or any other
  invalid shape — no longer has the offending value silently dropped and a
  sanitized forecast executed in the preview. It stays out of the draft, the
  original definition is preserved verbatim for export, and a blocking
  diagnostic from the compiler normalization check stops the preview.

- Forecasts over very large finite values (residuals near 1e200) no longer
  produce infinite prediction endpoints: the fit scoring and interval width
  are computed in a numerically stable scaled/log form, nonfinite fits are
  rejected, and when no finite model remains the chart and Insight surfaces
  show their unavailable state instead of invalid numbers (#261).

- Notebooks on a server without notebook routes (including the hosted app
  in v1) now show the designed "not available on this server" notice
  instead of a red banner carrying a raw JSON parse error; the API client
  names unreadable response bodies as API_RESPONSE_INVALID with the HTTP
  status instead of leaking the parser's TypeError to any page (#281).

- Forecast model selection now uses one common criterion for every
  candidate: corrected AIC when every candidate's correction is defined,
  plain AIC for all candidates when any correction is undefined (too few
  observations for that candidate's parameter count). The old per-candidate
  fallback let a complex candidate escape the correction entirely and beat
  simpler candidates that paid it in full — five constant points picked
  Holt over level-only despite identical zero residual error (#260).

- Forecast dates are now canonicalized consistently across charts and
  Insight: both surfaces share one chronological preparation that sorts by
  decoded period, rejects two rows that decode to the same period (raw
  aliases such as `2025-01` and `2025-01-01T00:00:00Z` at MONTH grain are
  one period, not two observations), and anchors future dates to the
  latest period — including a trailing null group — instead of the last
  row in display order. Reordered or descending chart rows no longer
  change the fitted history, and fitted values map back to the displayed
  rows they belong to (#259).

- Forecast prediction intervals are now clipped consistently: the estimate
  and both interval endpoints share one clipping range built from the
  imported lower/upper boundaries and the automatic zero floor for
  non-negative histories, so a boundary outside the raw interval can no
  longer leave a reversed range — charts no longer receive negative band
  widths and Insight no longer displays intervals backwards (#258).

- Forecast line and area charts now plan through the native/hosted query
  planner: `ForecastConfigurations` and the line `Type` are validated against
  the same contract as the web compiler (period bounds, prediction interval,
  seasonality, boundaries) instead of failing with `UNSUPPORTED_FEATURE`, and
  a forecast without a date dimension fails closed. Insight visuals remain
  unsupported in the native planner (#257, forecast increment).

- Trial expiry now serializes with paid-plan requests and their resolution, so
  a concurrent decline or withdrawal cannot leave a paused workspace without
  a retention deadline. Pending requests still hold retention, and grants
  restore access (#256).

- Session billing state no longer discloses the paid-plan requester's email
  address to non-administrator workspace members: `requestedByEmail` is
  included only in administrator and operator billing views, for pending and
  resolved requests alike (#253).

- Operator retries of dead-lettered job deliveries are now cumulatively
  bounded: a delivery's total attempts and retry sequences are counted
  durably and never reset, and after 2 retries or 30 total attempts a
  further retry is refused with `DELIVERY_RETRY_BUDGET_EXHAUSTED`, so one
  delivery can no longer be rearmed through unlimited dead-letter cycles
  (#252).

- Job mail delivery now enforces its 10-attempt limit during crash recovery,
  pending claims and receipt failures after SMTP acceptance. Exhausted
  deliveries dead-letter and settle their occurrences instead of sending again
  or retrying indefinitely (#251).

- Access-request notification leases now start when each row is claimed, not
  when the batch started, so a notification batch slower than the five-minute
  lease can no longer have a later row claimed by a competing notifier during
  its live send and emailed twice (#250).

- Hosted Ask O answer receipts now prune expired answers and abandoned
  reservations in indexed, bounded batches across distinct keys, protect active
  replays, and enforce configurable per-tenant entry and payload limits (#249).

- Checkout reuses a URL only while its Stripe session is open and unexpired;
  cancellation, consumption and early expiry now allow a fresh checkout, and
  delayed timeout reconciliation no longer extends the old session's lifetime
  (#248).

- Analytics outbox selection now deserializes and validates each persisted row
  independently: a malformed restored, legacy or corrupted row is quarantined
  with a named reason and skipped, so valid rows from other tenants keep
  draining and the malformed event is never transmitted (#247).

- Input-table audit history now has per-table and store-wide serialized-byte
  budgets alongside entry-count limits, bounding retained large-text changes.
  Paginated audit reads clone only authorization metadata and the requested
  visible page, avoiding allocations for table rows and off-page history (#245).

- Input-table row edits now require the table version the editor loaded, so
  missing or stale versions cannot silently overwrite another editor's changes.
  Rejected saves leave data, version and audit unchanged; reload and reconcile
  before retrying (#244).

- A Stripe subscription still in its trialing state no longer converts a hosted trial: the paid tier is recorded as evidence, but the trial deadline and trial entitlement stay in force — and expiry still pauses access — until an active subscription or a paid checkout verifies payment (#243).

- Stripe events for the same bound subscription created in the same second now converge on the same hosted tier, subscription status and access state regardless of delivery order. Invoice, subscription and checkout ordering are separate, while older events within each domain, duplicate replays and foreign subscriptions remain fenced (#242).

- Hosted migrations against Postgres no longer fail with `relation "sqlite_master" does not exist`: the runtime and serverless migration paths now pass their dialect explicitly into the auth/job schema initializers instead of reading it off a transaction connection that does not carry one, so the #233 delivery dead-letter upgrade inspects `pg_constraint` on Postgres (#240).

- Marketing site hygiene: the sitemap no longer lists the `/demo/` app shell or the cross-host `https://app.getopensight.org/` login shell, and the built demo artifact serves a `noindex, follow` robots meta so the app shell stays out of the index while demo links keep working as CTAs (#237).

- Job mail delivery retries are now bounded: after 10 attempts a delivery dead-letters instead of rescheduling forever, its occurrence settles as `JOB_DELIVERY_EXHAUSTED`, and later periods of the job are admitted again. The job owner or a tenant administrator can retry a dead delivery in place — same delivery and dedupe key, fresh attempt sequence — from the automation page or `POST /api/jobs/:id/deliveries/:deliveryId/retry` (#233).

- Decision D-77 now records that its paid-tier SLA commitment is superseded by the #210 Terms, which include no service-level agreement or uptime guarantee in version 1.0, so pricing and implementation work cannot restore the removed promise from the historical decision text (#234).

### Added

- Terms of Service and Privacy Policy published as site pages at `/legal/terms/` and `/legal/privacy/`, linked from every site footer (and from the signup page's terms line) and listed in the sitemap; the pricing page and the open-economics doc no longer promise an SLA (#210).

- Dependabot configuration covering the npm workspaces and the SHA-pinned GitHub Actions on a weekly schedule, opening labeled update PRs against the triage bar in `docs/dependency-triage.md` (#111).

- An operator Signups panel with trial funnel counts, durable pause/resume, a rolling volume cap and verified queue, plus retention-due entry points into existing D-84 erasure; billing/mail/signup state participates in erasure and encrypted backups (#197).

- An unlinked hosted signup page, session trial countdown, administrator tier checkout and paused-workspace payment/export/closure screens; stored `free` values display as Self-hosted in tier labels (#197).

- Dark-by-default self-serve signup with email verification, existing idempotent provisioning, provider-aware email normalization, disposable-domain filtering, server-verified bot challenges and durable public rate limits (#197).

- Tenant outbound mail now enforces 25 recipients over a trial and D-82 paid monthly allowances across invitations, reports, digests and alerts; operator mail is excluded (#197).

- Hosted 14-day trial billing state, server-clock expiry and 30-day paused retention; payment, export and closure replace the drop-to-Free resolution (#197).

- Ask O dashboard generation with a staged canvas, editable tiles and one-step sheet commit; conversational revision of stamped O tiles preserves presentation and custom titles. Managed credits charge per delivered tile or revision proposal (#196).

- Hosted operator provisioning pages for tenant lists, creation, billing links, inline usage, invitations and lifecycle management; separate required workspace display names from namespace names with validated unique slugs (#192).

- Hosted generative Ask O with deployment-managed Bedrock and monthly usage credits, tenant-admin BYO AI settings with encrypted write-only keys, reader-scoped grounded result visuals, and a clear credit-limit fallback to the standard interpreter (#190).

- SQL notebooks on the local/organization API: author markdown, SQL and shared-compiler visuals, publish parameterized apps that run with each viewer’s data permissions, and save private dataset snapshots with visible as-of times. Includes named SQL/security errors and run history; hosted notebooks and dashboard snapshot consumption remain follow-ons (#164).

- Shared metric digest lists: owners/admins choose workspace members, receive one message per period computed from their intersected row and column access, preview withheld/empty results, and stop the whole list with one-click unsubscribe. Removed or de-authorized recipients are dropped at delivery (#162).

- Governed metric email digests: self-subscribe weekly or daily, compare completed periods, inspect deterministic dimension changes, drill back into the metric, and unsubscribe in one click. Hosted delivery rechecks recipient permissions and deduplicates each subscription/period. (#162).

- Stripe billing for the hosted tiers: the operator can generate a Stripe-hosted payment link for a tenant's tier (Light $29/mo, Regular $99/mo, Heavy $399/mo), and a signature-verified webhook applies subscription state to the tenant's entitlement tier exactly once, with every change in the operator audit trail. Past-due subscriptions pause the tenant's hosted access after Stripe's retries run out — data retained, no automatic downgrade — until an admin pays in Stripe or explicitly drops the tenant to Free. Billing is disabled unless the full Stripe configuration is present in the environment; no card data ever touches OpenSight (#194).

- Four competitor pages on the marketing site in the copy approved for the issue: Tableau and Power BI alternatives pages at /alternatives/tableau and /alternatives/power-bi (per-seat maths from the vendors' published prices, what does not convert, and where each incumbent is the better choice), and versus pages at /vs/metabase and /vs/superset (licence and permissions lines, and where Metabase and Superset are stronger today). Every competitor fact is cited to the vendor's published page, the home-page footer links all four, each page cross-links the other three, and all four are listed in the sitemap (#187).

- A QuickSight alternatives page on the marketing site at /alternatives/quicksight and a migration guide in the docs at /docs/migrating-from-quicksight: what converts on bundle import, what must be rebuilt by hand, and where QuickSight is the better choice, in the copy approved for the issue. The home page's QuickSight section links the alternatives page, and both pages are listed in the sitemap (#186).

- A pricing page on the marketing site at /pricing: OpenSight is free to self-host, and the hosted tiers (Free, Light $29/mo, Regular $99/mo, Heavy $399/mo) differ in quotas, not features, with a worked 20-person cost comparison against Tableau and Power BI from the vendors' published prices. Linked from the home-page nav and listed in the sitemap (#184).

- Governed input tables (writeback v1): a workspace can create OpenSight-owned tables with typed columns (text/number/date/boolean, required or optional), edit them in a grid on the Data page, and join them in data prep like uploaded datasets. Sources are never mutated; editing needs an explicit per-table editor grant plus an author-class role (readers never write), and every change lands in an append-only audit trail that survives table deletion (#161).

- The open-economics rule is published as a docs page: core governance — single sign-on, row-level security, the audit log, and basic embedding — stays in the open product and is never paywalled; paid tiers buy quotas, support, and an SLA. A guard test fails the suite if a published page puts one of the four behind a paid or enterprise tier, and D-77 carries an update recording that its "future enterprise lever" note no longer applies to them (#165).

- Hosted entitlements can now hard-cap egress: an optional monthly `egressBytes` limit counts actual hosted tenant API response bytes and refuses further requests with `USAGE_LIMIT_EXCEEDED` once the cap is reached, instead of only metering egress (#193).

- Indexable documentation pages for local setup, connectors, embedding and shipped
  permissions/row-level security, generated from repository Markdown with freshness
  checks, a docs index, site navigation and sitemap entries (#185).

- Marketing site head now carries a canonical link, the share image's true dimensions (2400x1260) and alt text, and a SoftwareApplication JSON-LD block, so search and AI tools can identify OpenSight cleanly (#183).

- Usage tracking now records the marketing capture events: `data_source_connected` on a live (PostgreSQL) source registration, `dashboard_saved` (with a workspace-first flag) on dashboard publish, and `dashboard_edited` on republish — tenant-level, counts and flags only, so activation and week-4 retention can be computed (#179).

- Hosted workspace members can privately suggest Ideas, follow review status and see decline reasons or shipped references; operators review submissions in a human-controlled queue (#178).

- Request hosted access from the marketing site, with validated capture and a private operator review list for manually provisioned workspaces (#176).

- Hosted access requests can now email the operator when a request lands: set `OPENSIGHT_ACCESS_REQUEST_NOTIFY_TO` and configure SMTP, and each stored request notifies that address. A mail failure never blocks a submission, and unnotified requests stay visible in the operator list and retry on later submissions (#177).

- The GitHub README now links to [getopensight.org](https://getopensight.org), so anyone who finds the repo can reach the marketing site and the hosted option.

- Marketing site: the favicon URL is versioned and an apple-touch-icon is declared, so browsers pick up the current brand mark instead of a cached one.

- Promote saved dataset calculations into draft governed metrics with source provenance, and share prep recipes as versioned templates with owner approval and explicit input binding (#160).

- Dataset-bound governed metrics with versioned definitions, editor drafts, owner/admin
  approval, audit/export, and shared follow-latest consumption in analyses,
  dashboards and Ask O; unsafe join fan-out fails closed (#157).

- Caller-declared SUM/COUNT aggregate tables and opt-in live-query result caching
  with per-dataset TTL and manual invalidation; visual cards identify cached and
  aggregate results (#159).
- Ask O answers are grounded and inspectable: every answer names the defined
  fields it used, any field synonyms it matched (declared in dataset field
  metadata, e.g. "sales" for revenue), and any question terms it did not
  understand; the interpretation is shown as editable steps (aggregation,
  group-by, filters, Top N, granularity, visual type) that re-run the normal
  preview and add-to-analysis path when changed (#158).
- Spreadsheet-style data-prep previews with numbered rows, typed column headers,
  and formula, filter, and rename shortcuts that create ordinary validated
  preparation steps (#156).
- Deterministic field search in Create Analysis, with keyboard-accessible field
  suggestions, explicit unknown/ambiguous-token errors, and normal editable
  KPI or bar analyses from a measure optionally grouped by a dimension (#156).
- Hosted readers can open published prepared dashboards when independently
  authorized for every recipe source. Recipes execute on reader-scoped data,
  including joins and aggregates, without reusing publisher prepared caches;
  missing or revoked source access fails closed (#155, D-85).
- Durable monthly hosted usage records and operator reporting for admitted and
  denied API calls and compute attempts, current storage snapshots, and explicitly
  recorded egress bytes, preparing usage-based billing without changing quotas (#154).
- Tenant erasure now defaults to a read-only store inventory, requires exact
  tenant confirmation to execute, purges private assets and cache entries,
  verifies leftovers, and supports safe retries while retaining audit history
  under normal retention (#115).
- Invited users can set a password and register TOTP from the emailed browser
  link, with a scannable QR code and manual setup key, then sign in with a fresh
  authenticator code and open their workspace or workspace picker. Existing
  users can accept another workspace invitation after signing in (#152).
- Hosted authors can save analyses and publish versioned dashboards from the
  editor. Hosted Home and My stuff list accessible tenant dashboards; readers
  open live visual queries, authored parameter controls, and a docked Ask O
  panel for AI roles. Administrators can grant dashboard viewing access while
  independent dataset permissions remain enforced (#151).
- Hosted workspace administrators can invite members in all five roles, share
  single-use invitations, and list or revoke pending invitations within their
  own workspace. Invitations expire after seven days by default; member removal
  remains operator-managed with the required schedule disposition (#150).
- The hosted pipeline now serves the marketing site's `robots.txt` and
  `sitemap.xml` on the marketing host (correct plain-text and XML content
  types; the app host still returns 404 for both), completing the live
  serving side of the crawler and sitemap work (#149, follow-up to #134).
- Opt-in tenant usage tracking with a private event log, content-free PostHog
  events, and an administrator off switch (#137).
- Marketing site crawler rules, public sitemap, social sharing metadata,
  an approved QuickSight alternative introduction, and an October 2026
  freshness line (#134).
- This changelog, with the update process documented in AGENTS.md (#116).
- Workspace display names and a login-screen workspace picker: operators set
  a display name and unique slug at provisioning, the name shows in the
  invitation, the picker, and the app header, and `tenant_id` stays internal
  and never needs to be typed or remembered (#146, D-83).
- Per-tenant AI spend caps, enforced against the tenant's usage meter (#114).
- Dependency audit gate: `npm run audit` fails on high/critical advisories,
  with the triage process documented in `docs/dependency-triage.md`
  (#111, automation groundwork; the Dependabot and CI files are an owner
  web-UI step and are still pending).
- New OpenSight brand identity — mark, lowercase wordmark, and brand-blue
  accents — across the app header and navigation, first-run, sign-in, the
  author topbar, the README, and the marketing site (#109).
- Headless API v1: the versioned API contract and surfaces for analyses,
  dashboards, datasets and sources, and querying, with a TypeScript SDK, a
  Python SDK, a CLI, and an MCP server (#95).
- Marketing site for getopensight.org: landing page, live-demo entry points,
  and the packaged apex/app routing (#93, #106).

### Changed

- The whole app palette moved to the approved brand colors: brand-blue
  accents and slate borders, tints, and ink replace the pre-brand
  teal/blue-gray system across home, analyses, the editor, data,
  admin, first-run, and embed surfaces. Editor layout and typography
  are unchanged; data-viz theme palettes and semantic colors stay
  as they were (#167).
- Sign-in and invitation enrollment screens restyled to the approved
  brand design (navy page with the brand glow, white card, brand-accent
  actions, Inter), replacing the pre-brand teal styling (#166).
- The brand mark was redrawn to match the approved brand sheets: four
  filled sparkle arms with a four-point star center hole replace the
  earlier ring-arc rendering, across the app header mark, favicons,
  touch icon, marketing site, and the link-preview share card.
- Link previews for getopensight.org now use a designed marketing share
  card (`site/assets/og-image.jpg`, 1200×630) as the og:image and
  twitter:image, replacing the hero video poster frame.
- The question side panel is branded "Ask O" (trigger mark "O", heading
  "ASK O") and docks into the layout — the shell reserves its width instead
  of the panel overlaying the canvas (#135, #136).
- Editor polish passes: an exhaustive interactive audit of the app
  (866 elements, 637 unique surfaces, light and dark) drove a long run of
  hover and paint fixes; the final re-audit came back empty and the polish
  bucket closed (#108).

### Fixed

- Access-request operator notifications are now claimed atomically before sending, so concurrent submissions or maintenance calls can no longer email the operator twice about the same request; a claim whose sender died mid-send is recovered when its five-minute lease lapses (#232).

- Digest audience resolution no longer clones the whole workspace catalog once per recipient: metric authorization for previews and scheduled deliveries now uses a targeted read of the principal, groups, metric, dataset and folder chain, with identical errors and grant semantics (#231).

- Hosted Ask O checks cancellation before charging and preserves validated answers with optional Idempotency-Key receipts, allowing retries after response loss without another generation or charge (#229).

- Ask O conversational revision no longer silently overwrites manual edits: if a stamped tile's filters or field assignments were changed with the normal editors after Ask O created it, revision is blocked with a VISUAL_EDITED explanation before any AI call or credit, instead of replacing the tile from the older interpretation (#228).

- Stripe payment-link and checkout retries now reuse durable operations and idempotency keys; concurrent requests share one result, payment links remain reusable, and checkout reservations expire 24 hours after result persistence (#227).

- Hosted scheduled jobs now honor trial expiry and billing pauses before admission, execution and delivery rendering, avoiding compute charges for work denied by billing and preserving schedules for when access is restored (#226).

- Hosted API-call and query quotas are now enforced per UTC calendar month, matching the published terms and pricing; operator usage shows the same monthly totals (#225).

- Access-request operator notifications now hash their dedupe key into the 64-character hex format the production SMTP transport accepts, so the oldest pending request no longer blocks every later notification in production (#224).

- Deferred analytics delivery skips disabled and inactive tenants before filling each batch, so their pending events cannot block enabled tenants; retained events become deliverable again when analytics is re-enabled or the tenant returns to active (#223).

- Live-result cache metadata is now bounded by in-flight work: failed query fills release their markers through a token-aware `releaseFill` called from both executors' `finally` paths, and invalidation prefix generations are kept only while an active fill can observe them instead of accumulating forever (#222).

- Input-table audit history now retains the newest 1,000 entries per table and 10,000 overall, with optional pagination; single-table and audit reads clone only the requested slices. Legacy stores still load and retained row details remain intact (#220).

- Concurrent input-table cell edits preserve each other's changes and record accurate audit values. Optional version checks reject stale saves, and the row editor uses them to prevent overwriting newer table data (#219).

- The open-economics guard (#165) now exercises executable checks instead of prose alone: behavior tests prove row-level security, the audit log, basic embedding and the identity verifier seam work under every billing tier's entitlement, the entitlement parsers reject governance feature-flag fields, and the site guard scans every published site page, pricing and comparison pages included (#215).

- Hosted egress caps reserve the remaining allowance before sending a response, preventing concurrent requests from multiplying the permitted single-response overshoot. Failed accounting retains the reservation so later requests remain denied (#214).

- Existing hosted tenants keep their configured quotas and billing tier limits enforced when self-serve signup is disabled (#213).

- A trial workspace no longer converts to paid entitlements before payment succeeds: an unpaid checkout or an incomplete subscription now binds and is recorded without assigning the paid tier or clearing the trial expiry, and conversion happens only on a verified paid checkout or an active subscription (#212).

- Delayed Stripe events can no longer restore canceled access, undo tier upgrades, or replace the current subscription through unrelated subscription updates or invoices. Billing now checks event creation order and subscription bindings atomically, and ignores unlisted event types (#211).

- Reject unsupported API paths before scanning large browser headers at the edge, avoiding a CloudFront regex-limit failure during release validation (#199).

- Include the social preview image and all approved pricing, comparison, documentation and dark signup pages in the attested marketing archive, with explicit public routes and reference checks (#183, #184, #185, #186, #187, #197).

- Durable job deliveries (digests, reports, alerts) that fail with a load cancellation — execution-budget `EXECUTION_CANCELLED` or queue-wait `QUEUE_WAIT_EXCEEDED` — now retry with the existing durable backoff instead of being cancelled permanently, keeping delivery at-least-once as decided in HQ-13 (#199).

- Imported visuals' tooltip field references no longer leak foreign QuickSight field IDs into live queries after remap; unresolvable tooltip references stay retained/read-only for export (#195).

- Imported visuals whose only issues are retained, read-only properties now render once remapped to a local dataset with their wells assigned: the retained properties stay named in the import report and are preserved verbatim on export, but are not executed. Unsupported visual types, filter-group and calculated-field issues, and compile errors still block rendering (#191).

- Serverless responses complete after persisting opt-in analytics events, without waiting for PostHog delivery; a durable outbox retries pending copies while respecting tenant opt-out (#175).

- Live-result cache invalidation is now a freshness boundary for in-flight
  queries: a query that missed before invalidation (including a local refresh)
  still returns its rows to its caller but cannot repopulate the cache or
  overwrite a newer cached result (#174).

- Bound opt-in live-query result caches by total and per-result serialized bytes;
  oversized SQL results still return normally, and insertion purges expired
  entries to release their retained bytes (#173).

- Include the marketing site's Apple touch icon in the attested release archive so home-screen bookmarks can load the declared image (#176).

- Hosted governed-metric queries and vocabulary lookups read only their bound
  dataset, metrics and required prep dependencies; unrelated workspace history
  no longer expands the metadata read, and repeated definition bindings share
  one lookup per dataset (#172).

- Ask O grounding now names the governed-metric version that actually executed: the executed versions arrive with the query response and replace the interpretation-time label, which stays visible separately as "Interpreted against" when a publication landed in between (#171).

- Hosted workspace sessions stay signed in when governed metrics or preparation templates are saved or published, including unpublished drafts; stale content work still fails closed (#170).

- Hosted governed-metric listing now honors the exact dataset the browser selected: the serverless ingress validates and forwards the `Metric-Dataset` reference instead of dropping it, so legacy datasets and other owners' prepared datasets no longer fall back to the caller's own prepared dataset; malformed references fail closed at ingress (#169).

- Governed metrics with a DISTINCT_COUNT default aggregation now run in analyses, dashboards and Ask O instead of failing in the shared query planner; distinct counts ignore duplicates and nulls and work on text as well as numeric fields (#168).

- Serverless owner upgrades now admit governed metrics and recipe templates on existing databases while preserving resources, links and ownership constraints (#157, #160).

- Precompile the shared serverless route patterns for CloudFront and bypass v1
  matching for ordinary API requests, preventing edge CPU throttling during
  uploads and hosted authoring (#150, #151; D-86).
- Hosted invitations, analysis saves, publishing, sharing and reader dashboards
  now cross the serverless ingress boundary. Retries and rate limits survive
  Lambda changes, publication receipts commit with metadata, and invitation
  email uses the existing worker queue without exposing SMTP credentials to
  request execution (#150, #151, #152, #155; D-86).
- Fresh hosted workspaces show a real empty dashboard collection for every role
  instead of the pinned synthetic sales showcase. Local sample opt-in and demo
  publication notices retain their existing behavior (#151).
- Dashboard visuals now stack when the available content width is narrow,
  preventing overflow beneath the docked Ask O panel while preserving the
  wide desktop layout (#140).
- Explicit workspace startup now budgets from invocation entry so combined
  ingress/runtime cold starts can leave time for database wake-up; exhausted
  startup deadlines return retryable `WORKSPACE_STARTING` within the existing
  bounds (#148).
- Storage recovery now delivers cleanup continuations through acknowledged
  SQS/Scheduler transport before marking them dispatched, rejects invalid
  dispatch configuration before opening the database, and retries failed
  continuation delivery without duplicating the obligation (#130).
- Removing an analysis dataset now persists an explicit empty state, prevents
  sample data from silently returning on the canvas or in Manage data, and
  supports undo/redo and selecting data again (#129).
- Dataset replacement now preserves saveable drafts with missing or incompatible
  fields, lists repair diagnostics, and names unresolved fields when export is
  blocked (#128).
- Horizontal bar charts keep their orientation in every small-multiples panel,
  with categories on the y-axis and reference lines on the value x-axis (#127).
- Pie slice limits now fold a retained category named "Other" into the Other
  bucket per facet, preserving totals and a single slice, tooltip and data-table
  row; genuinely duplicated source categories still fail validation (#126).
- Multi-measure small-multiples charts now resolve detailed tooltips and
  conditional-formatting rules against each series' own facet rows and
  measure, instead of indexing per-panel row groups by the global series
  index and showing or styling another panel's values (#125).
- Registered maintenance migrations create their durable receipt before reading
  it, so scoped S3 permissions and normalized errors no longer block the first
  write; retries preserve the original evidence and reject conflicts (#133).
- Duplicating an imported sheet now saves and autosaves successfully and exports
  an independent sheet with distinct visual, filter and interaction identities,
  while preserving the original sheet and imported-feature guards (#124).
- Dataset/query and analysis retry receipts now share configurable global and
  per-tenant entry/JSON-byte budgets, count retained analysis definitions and
  access snapshots, and expire during idle periods. Capacity failures return
  `IDEMPOTENCY_CAPACITY_EXCEEDED` without evicting retained retries (#121).
- Dataset/query retries (v1): idempotency keys now bind to request contents
  and version preconditions, reject mismatched retries with
  `IDEMPOTENCY_CONFLICT`, validate retry payloads before replay, and serialize
  concurrent requests sharing a retry key (#120).
- Source deletion guard (v1): deleting a source now checks the stored
  pipeline references of every prepared dataset — including unavailable
  datasets and references through join/append steps or an unavailable
  intermediate dataset — instead of only datasets that pass admission, and
  the check is revalidated against metadata revisions immediately before
  retirement so a stale check cannot retire a newly referenced source
  (#119).
- AI spend accounting: a charge now commits together with a durable warning
  intent, so an accounting or audit failure can no longer leave repeated
  provider calls unmetered past the tenant's cap; stranded warnings are
  retried and delivered exactly once after recovery (#138).
- AI spend accounting (reopen): a failure of the warning-intent store itself
  no longer rolls back the charge either — the intent attempt is savepoint-
  guarded inside the charge transaction, so recorded usage still advances to
  the cap and later provider calls stay bounded while the warning store is
  unavailable (#138).

### Security

- Gate release publication on dependency auditing and update vulnerable dependencies (#111, #236).
- Enforce a scoped static-site Content Security Policy while retaining hosted demo behavior (#110).

- Operator grant/decline of a waiting-list paid request is now bound to the
  tier the operator reviewed: both operator surfaces send the displayed tier
  as a required precondition, and if the tenant changed the tier after the
  operator loaded the request, the resolution is rejected with
  `BILLING_PAID_REQUEST_TIER_CHANGED` and the request stays pending for a
  fresh review — a stale screen can no longer grant a tier nobody reviewed
  (#255).
- Waiting-list paid requests now recheck the requester's current administrator
  role, active membership, and active identity inside the mutation's locking
  boundary, for create, tier change, and withdrawal alike: a downgrade or
  suspension landing after the route's initial administrator check can no
  longer complete a paid request (#254).
- Notebook retained results are now bounded by aggregate byte budgets, not
  only per cell: a run retains at most 8 MiB of result payloads
  (`NOTEBOOK_RESULT_BUDGET_EXCEEDED` past that), each notebook at most 64 MiB
  across its runs and snapshots, and the store at most 256 MiB, with
  oldest-run eviction and snapshot saves refused past budget; the budgets are
  configurable via `OPENSIGHT_NOTEBOOK_RUN_BYTES`,
  `OPENSIGHT_NOTEBOOK_NOTEBOOK_BYTES` and `OPENSIGHT_NOTEBOOK_STORE_BYTES`
  (#230).
- XLSX uploads now validate actual ZIP inflation before spreadsheet parsing,
  enforcing the 16 MiB member and 64 MiB total limits even when headers lie;
  contradictory local/central metadata, data descriptors and ZIP64 overrides
  fail closed (#221).
- Input-table mutations now recheck the caller's editor/manager authorization
  inside the serialized store change, against the current table and current
  role: an editor whose grant is revoked while their request body is in
  flight, or while the write is queued, can no longer commit a row add,
  patch, delete, rename, editor change, or table deletion (#218).
- Managed-AI connection tests in the admin AI settings now pass the same
  pre-call spend gate as answers and record their provider tokens in the
  spend ledger (still zero delivered-answer credits), so repeated tests can
  no longer run past the daily spend cap or hide their operator cost (#217).
- The dark-by-default signup flag is now enforced on the namespace-scoped
  checkout route as well as the literal one: with signup disabled, an
  authenticated administrator can no longer create a Stripe checkout session
  through `/api/namespaces/<ns>/signup/checkout`; billing state stays
  readable with `checkoutEnabled: false` (#216).
- XLSX uploads are now rejected before parsing when the workbook's declared
  uncompressed ZIP sizes exceed the ceilings (16 MiB per member, 64 MiB
  total, 1000 members), so a small high-ratio file can no longer inflate
  unboundedly inside the API process during the SheetJS parse (#182).
- Governed-metric synonyms no longer bypass the generative-AI PII egress
  guard: both Ask O routes check synonyms with field names and return
  `AI_FIELD_NAME_PII` before any provider call, and metric validation rejects
  PII-shaped synonyms so new ones cannot be stored or published (#181).
- Ask O and planner-backed queries now report CLS-denied columns exactly like
  missing columns, preventing error responses from revealing denied-column
  existence while continuing to reject access (#180).

- Generative questions and calculated-field suggestions now reject permitted
  physical or calculated field names matching common PII patterns before any
  provider call, returning `AI_FIELD_NAME_PII` with rename guidance without
  echoing sensitive values (#139).
- Python SDK: the default urllib transport now rejects every HTTP redirect
  instead of following it, so the bearer token is never forwarded to a
  redirect destination (cross-origin or HTTPS→HTTP downgrade); this matches
  the TypeScript SDK, MCP and CLI transports (#118).
