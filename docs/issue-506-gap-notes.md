# Query timeout visual review (#506)

A local Chromium session used the built web app and a synthetic administrator.
On the [self-hosted settings page](images/analytics-settings.png), the initial
timeout matched the 30-second local budget. Saving 45 seconds and reloading
showed the workspace setting alongside the 120-second maximum. **Use default**
restored 30 seconds. The controls fit at 1440 and 390 pixels. On the narrow
screen the reset button wrapped below the input without horizontal scrolling.

![A saved 45-second query timeout](images/query-timeout.png)

The [hosted settings page](images/ai-provider-settings.png) used the local
hosted API test fixture. Its 409 response showed the deployment-managed
message with no timeout controls. Neither browser session reported page errors.

The rebuilt offline demo has no administrator settings. Compared with the
previous demo, no pixel exceeded a per-channel tolerance of 16 on Home,
the light and dark editors, or the Ask O revenue-by-region result. Using
the repository's parity harness and the same QuickSight references, the
region-weighted differences stayed at 44.9% for the classic editor, 70.5%
for the dark editor against the new-look reference and 49.7% for Ask O.
These comparisons cover only the captured states. The refreshed README tour
used the local demo and its current Data navigation.
