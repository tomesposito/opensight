# Find slow and frequent queries

Workspace administrators can use the query watch to see which visuals took
the longest to load, how often they ran and whether they’re getting slower.

## Read the watch

On a self-hosted server with sign-in enabled, send an authenticated
`GET /api/admin/query-watch` request as a workspace administrator. You can
only see your own workspace. The watch is read-only. It makes no automatic
changes and does not yet suggest optimizations.

By default, the watch looks back 24 hours from the time of your request and
returns up to 20 entries in each list. To see the top five over the past
week, use `GET /api/admin/query-watch?windowHours=168&limit=5`.

| Parameter | What to enter |
| --- | --- |
| `windowHours` | A whole number from 1 to 168 |
| `limit` | A whole number from 1 to 100 |

An invalid, repeated or unknown parameter returns 400
`QUERY_WATCH_INVALID_PARAMETERS`. The hosted service returns 409
`QUERY_WATCH_UNAVAILABLE`.

## Compare the lists

The response includes the selected `windowHours`, the time the report was
created (`generatedAt`) and two lists.

- **Slowest** (`slowest`) puts the longest single run first.
- **Most frequent** (`mostFrequent`) puts the most runs first.

Ties go to the query with the higher average run time. A visual that appears
in both lists ran often and had at least one relatively slow run. Compare
its average with its maximum to see whether that run was typical.

Each entry groups completed queries by `surface` (`visual` or `dashboard`),
`assetId` (analysis or dashboard), and the visual and dataset IDs when
available (`visualId` and `datasetId`). A direct dataset query uses the
`visual` surface and the dataset ID as its asset ID, with no visual ID.

| Field | Meaning |
| --- | --- |
| `count` | Number of recorded runs in the selected hours |
| `avgElapsedMs`, `maxElapsedMs` | Average and longest run times in milliseconds |
| `avgQueueMs`, `maxQueueMs` | Average and longest waits before execution in milliseconds. Queries that run without a queue report zero. |
| `lastSeenAt` | Time of the most recent recorded run. Like `generatedAt`, this is milliseconds since January 1, 1970 UTC. |
| `trend` | Change in average run time between the first and second halves of the selected hours |

For example, if a visual averaged 300 ms in the first 12 hours and 450 ms
in the next 12, its `trend` has a `deltaMs` of 150 and a `direction` of
`rising`. A decrease is `falling` and no change is `flat`. If either half
has no runs, the trend is `null`.

## How much history is available?

Each server process keeps timings in memory for up to 2,000 runs per
workspace and 20,000 runs across all workspaces. It drops the oldest runs
when either limit is reached. Restarting the process clears its history.
If several processes serve your workspace, the report covers only the one
that answered your request.

An empty list means the process has no recorded timings in that window.
Queries that fail or time out before they produce a timing won’t appear.
The watch stores identifiers and timings only. It leaves out query text,
results and user names.
