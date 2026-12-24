# AI Assistant rename (#556)

The starting tree contained 330 literal occurrences of “Ask O”. The rename
replaced 227. The 103 retained occurrences below describe earlier work.
The new changelog entry and this inventory also name the old label so that
readers can identify the change.

## Historical records

| File | Occurrences | Reason kept |
| --- | ---: | --- |
| `CHANGELOG.md` | 34 | Earlier entries record the name at the time of each change, including entries still under Unreleased. |
| `SOLUTION_DESIGN.md` | 1 | The design contract is outside this rename. |
| `docs/hosted-architecture.md` | 1 | The register records the original D-97 ruling. |
| `docs/idd/D-97-quicksight-migration.md` | 7 | The confirmed migration decision records the name used when it was made. |
| `docs/issue-140-gap-notes.md` | 4 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-157-gap-notes.md` | 3 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-158-gap-notes.md` | 2 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-172-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-190-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-249-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-282-session-restore.md` | 1 | The #444 verification paragraph identifies a previously measured screenshot. |
| `docs/issue-334-gap-notes.md` | 6 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-336-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-339-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-342-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-412-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-464-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-465-gap-notes.md` | 2 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-483-gap-notes.md` | 2 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-484-gap-notes.md` | 4 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-487-gap-notes.md` | 2 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-489-gap-notes.md` | 2 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-490-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-491-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-492-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-493-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-494-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-495-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-496-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-497-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-498-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-506-gap-notes.md` | 2 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-507-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-508-gap-notes.md` | 2 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-509-gap-notes.md` | 2 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-510-gap-notes.md` | 2 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-511-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-515-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-516-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/issue-518-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/parity-pivot-column-label-sort-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |
| `docs/parity-pivot-row-label-sort-gap-notes.md` | 1 | The gap notes record the panel as it appeared during that review. |

The counts are case-sensitive. The older changelog entry about the panel
heading also quotes its uppercase spelling. Dated browser observations and
test counts in `docs/o-entry-point.md` and `docs/roles-ai-settings.md` retain
the short form used during those runs.

## Stable identifiers

These identifiers are separate from display text and do not contribute to
the counts above.

| Files | What stays and why |
| --- | --- |
| `packages/web/src/app-navigation.ts`, `AppNavigation.tsx`, `Application.tsx`, `AskOPage.tsx` | The page key `ask-o`, path `/ask-o` and component `AskOPage` preserve navigation, bookmarks and imports. |
| `packages/embedding-sdk/src/events.ts`, `session.ts`, `docs/embed-sessions.md`, `packages/api/scripts/verify-full-app-browser.mjs` | The SDK, documented landing route and browser checks use the same `/ask-o` path. Embed tests in `packages/api/test/` and `packages/web/test/` exercise that contract. |
| `packages/web/src/QSidePanel.tsx`, `OEntry.tsx`, `OModeNotice.tsx`, `ORevision.tsx`, `style.css`, `app-chrome.css` | Component names, DOM IDs and CSS selectors such as `o-question`, `o-mark`, `o-mode-tabs` and `q-side-panel` connect the UI, styles and automation. |
| `packages/web/src/o-authoring.ts`, `o-provenance.ts`, `bundle-authoring.ts`, `compiler.ts`, `packages/query-engine/src/planner.ts` | Calculated field names such as `O sum revenue` and provenance fields such as `opensightO` must round-trip in saved analyses, queries and bundles. |
| `packages/web/src/api-client.ts`, `o-followup.ts`, `packages/api/src/o-generative.ts`, `o-migration.ts`, `packages/o-interpreter/src/migration.ts` | Module names, `@opensight/o-interpreter`, methods such as `queryO`, `/api/o/` routes and `O_*` error codes are programmatic contracts. |
| `packages/api/src/analytics.ts`, `embed-session-routes.ts`, `hosted-ai.ts`, `o-generative.ts`, `docs/usage-tracking.md` | The `ask_o_asked` event and its examples match existing analytics data and consumers. |
| `packages/web/scripts/persona-journeys/` (`j1-discover.mjs`, `j4-reader-daily.mjs`, `j12-reader-handoff.mjs`, `j13-ask-o-reopen.mjs`, `run-all.mjs`, `README.md`), `docs/issue-151-editor-publish.md` | Journey and step IDs such as `reader-ask-o-docking` identify saved reports and captures. |
| `README.md`, `docs/o-entry-point.md`, `docs/issue-190-hosted-generative.md`, `packages/web/scripts/capture-grounded-ask-o.mjs` | Existing file paths such as `docs/grounded-ask-o.md`, `docs/images/ask-o-*.png` and the capture script name keep links and commands working. |
