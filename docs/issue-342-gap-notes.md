# Issue #342 form verification

The operator capture shows the optional source and AI prompt in the existing
two-column form, between the administrator fields and the starting plan. The
earlier capture and the issue #192 reference use the same field order for
workspace name, slug, administrator and plan. [Updated operator form](images/operator-create-tenant.png)

Chromium exercised the waiting-list and signup forms with a blank source, an
AI assistant and GitHub. Switching from AI to GitHub hid the prompt and dropped
it from the submission. A successful waiting-list submission reset both fields.
The operator form submitted the selected AI source and prompt. All seven
submissions used local fixtures. The three forms fit a 390-pixel viewport
without horizontal scrolling.

The refreshed README tour opens on the rebuilt static demo's Renderable Sales
dashboard. Its navigation, chart grid and total revenue of 500 match the prior
opening frame. The 50-frame capture continued through Ask O, data preparation
and the connector gallery with no browser errors.
