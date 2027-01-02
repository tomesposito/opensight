# Hosted error reporting (#582, D-107)

The hosted API and signed-in workspace support reporting. The fixture, local
and self-hosted API return 404. The web app requires a tenant and an
`errorReporting` setting from the session. The offline demo and embedded
views do not mount reporting.

## Configuration

Run the existing metadata migration before enabling the new hosted runtime.
For #583, install a separate fine-grained GitHub token restricted to
`tomesposito/opensight` with Issues write permission in the hosted API's
**OPENSIGHT_ERROR_REPORT_GITHUB_TOKEN** environment variable. Keep it out of
web builds, other jobs and source control. The destination and `app-error`
label are fixed. Missing credentials and failed GitHub requests leave the
report stored. There is no automatic replay of stored reports.

## Flow

- The authenticated `GET /api/error-reports` returns a fresh random report ID,
  timestamp and app version for a manual preview. It receives no page or
  error details. The API verifies the timestamp and ID together on submission.
  Previews expire after 30 minutes.
- `POST /api/error-reports` accepts JSON up to 16 KiB. The `automatic` flag
  selects the workspace policy and stays out of the report. Both the web
  client and server select fixed codes, templates, page paths and browser
  families. Exceptions can include up to five application bundle line and
  column locations. Unknown codes become a generic request failure.
- The server supplies its package version, time and random ID. A receipt
  returns `filed` or `commented` with an issue number, `stored` for a saved
  report without a public write, or `disabled` for a blocked automatic report.
- Workspace administrators use **Admin → AI provider settings → Error reports**
  to change automatic reporting. `GET` and `POST /api/admin/error-reports`
  read and save the boolean `automatic` value. It defaults to on. The server
  applies the saved value to every automatic submission, including requests
  from sessions opened before a change. Manual reporting remains available.

## Storage and limits

The API permits 20 submissions per member and workspace namespace in ten
minutes, including invalid attempts. Further attempts receive HTTP 429
(`ERROR_REPORT_RATE_LIMITED`). The separate UTC daily ceilings of 10 GitHub
writes per workspace and 100 overall count reserved attempts, including
comments and failed deliveries. Reports beyond either ceiling are still
saved and counted.

The metadata database stores anonymous bodies in `h8_error_reports`.
`h8_error_fingerprints` groups occurrences across workspaces by error code,
page path and first app location. A matching report within 30 days of the
last occurrence adds the count and latest version to the open issue. Closed
issues and longer gaps start a new issue. A short reservation serializes
filing per fingerprint without holding a transaction over a network call.
If a concurrent report cannot obtain the reservation after a bounded wait,
it stays stored. Only `h8_error_settings` associates a workspace with its
switch and daily counter. Tenant erasure removes that row.
