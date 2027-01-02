# Product limits and rate limits

Use the error name in your response to find the limit, who shares it and when you can try again. For HTTP 429, the `Retry-After` header, when present, gives the wait in seconds. If you reach a monthly quota, wait for the next month or request a higher allowance.

[Plans](#hosted-plans) · [Request rates and sign-in](#request-rates-and-sign-in) · [Uploads](#uploads-and-imports) · [Data preparation](#data-preparation) · [Queries and results](#queries-and-results) · [Connectors](#connectors) · [Retries](#hosted-capacity-and-retries) · [API and exports](#api-payloads-and-exports) · [Notebooks](#notebooks) · [Embedding and email](#embedded-views-and-scheduled-email)

On a small screen, scroll a table sideways to see the errors in the last column.

## Hosted plans

These are the [published plan amounts](/pricing/) per workspace (tenant). Monthly allowances reset at the start of each UTC calendar month. Storage measures current use. Deleting data frees space even when you are over the limit.

| Allowance | Free | Light | Regular | Heavy | Error at the limit |
| --- | ---: | ---: | ---: | ---: | --- |
| API calls per month | 10,000 | 30,000 | 300,000 | 2,000,000 | `USAGE_LIMIT_EXCEEDED` |
| Queries per month | 500 | 1,500 | 15,000 | 100,000 | `USAGE_LIMIT_EXCEEDED` |
| Data sent per month (egress) | 5 GB | 20 GB | 150 GB | 800 GB | `USAGE_LIMIT_EXCEEDED` |
| Storage in use | 5 GB | 10 GB | 100 GB | 500 GB | `USAGE_LIMIT_EXCEEDED` |
| Managed AI Assistant answers per month | 10 | 50 | 500 | 3,000 | `AI_CREDITS_EXHAUSTED` |
| Email recipients per month | 100 | 500 | 5,000 | 25,000 | `EMAIL_LIMIT_EXCEEDED` |
| Users | 3 | 5 | 20 | 75 | Published plan sizes only. No separate user quota error. |

The operator sets the actual API, query, byte and managed AI allowances for each plan, trial or workspace. OpenSight counts them separately in each workspace namespace. Storage and egress settings use bytes. On a single server without a plan or operator quota, calls, queries and storage are effectively unrestricted. Egress has no cap unless configured. If a required allowance is missing, contact the operator about `ENTITLEMENT_UNRESOLVED`. Managed AI requires its own allowance (`AI_MANAGED_UNAVAILABLE` if missing).

- **API calls** count once OpenSight accepts an authenticated request, even if it fails later. A request can use both a call and a query.
- **Queries** count when work starts, including previews, outputs and refreshes. A scheduled report can use one query for the job and one per recipient render. Retrying the same operation with the same ID keeps its original decision and count.
- **Egress** counts response body bytes for authenticated workspace API requests. Sign-in, operator, health, billing resolution and embedded session responses are excluded. Each request can temporarily reserve up to 64 KiB of the remaining allowance for up to 15 minutes. **Storage** includes saved data, encoding overhead and any reserved space for files.
- The **AI Assistant** uses one credit per successful managed answer. Using your own provider consumes no OpenSight credits. The operator can also set a daily spend cap in cents per workspace. There is no default cap. Enforcement requires a positive price per million tokens. The default price of zero disables spend tracking. At the cap, new calls return `AI_SPEND_CAP_EXCEEDED` until the next UTC day or a cap increase.
- **Email** counts recipients across the workspace, including each person in a shared digest. Account and operator mail are excluded. The 14-day self-service trial uses Light allowances with a separate limit of 25 email recipients for the entire trial (`EMAIL_LIMIT_EXCEEDED`).

## Request rates and sign-in

Limits marked “default” are operator-configured. The operator can set the v1 and access request rates as high as 100,000 requests in their respective windows. A v1 rate refusal includes the seconds left in the current window.

| Request | Maximum | Shared by | Error or outcome |
| --- | --- | --- | --- |
| v1 API | 600 per minute (default) | Workspace, separately per namespace on serverless | `RATE_LIMIT_EXCEEDED` |
| Access requests | 5 per 10 minutes (default) | IP address | `ACCESS_REQUEST_RATE_LIMITED` |
| Error reports | 20 per 10 minutes | User in a hosted workspace namespace | `ERROR_REPORT_RATE_LIMITED` |
| Idea submissions | 5 per 10 minutes | User in a workspace namespace | `IDEA_RATE_LIMITED` |
| Signup forms | 5 per hour | IP address | `SIGNUP_RATE_LIMITED` |
| Workspace address checks | 30 per hour | IP address | `SIGNUP_RATE_LIMITED` |
| Verification email resends | 5 per hour | IP address | `SIGNUP_RATE_LIMITED` |
| Resends to one address | 3 per hour | Email address | `SIGNUP_RATE_LIMITED` |
| Trial starts from one address | 3 per 24 hours | IP address | Signup waits in the queue |
| Trial starts overall | 25 per 24 hours (default) | Entire service | Signup waits in the queue |
| Sign-in and invitation attempts | 10 per 15 minutes | Email address or invitation | `AUTH_RATE_LIMITED` |
| Attempts to link sign-ins | 10 per 15 minutes | Each sign-in, across all its email addresses | `AUTH_RATE_LIMITED` |
| Sign-in and invitation attempts from one address | 50 per 15 minutes | IP address | `AUTH_RATE_LIMITED` |
| Sign-in and invitation attempts overall | 200 per 15 minutes | Entire service | `AUTH_RATE_LIMITED` |
| Password checks or creation | 2 at once | Server process | `AUTH_BUSY` |

Sign-in limits count attempts, including successful ones. Linking has separate limits for the account you’re using and the sign-in you want to link. Each request counts once toward the shared IP address and service limits. Workspace selection also checks these limits and returns `AUTHENTICATION_FAILED` on refusal. The signup window can end early when sign-in or OAuth activity clears counters older than 15 minutes.

An AI provider can also set its own request rate. If it refuses a connection at that limit, OpenSight reports `AI_RATE_LIMITED` (HTTP 502).

### Connecting an MCP client

OAuth request limits apply separately to each endpoint. A 429 response includes `Retry-After` of 900 seconds. If the service has reached its client capacity, contact the operator.

| Request | Maximum | Shared by | Error |
| --- | --- | --- | --- |
| Registration or requests without a verified identity | 50 per 15 minutes | IP address | `temporarily_unavailable` |
| Requests without a verified identity overall | 200 per 15 minutes | Entire service | `temporarily_unavailable` |
| Approval screens and authorizations | 50 per 15 minutes | User in a workspace namespace | `temporarily_unavailable` |
| Token exchanges and revocations | 10 per 15 minutes | Authorized client connection | `temporarily_unavailable` |
| Registered clients | 10,000 | Entire service | `temporarily_unavailable` |

## Uploads and imports

File sizes below use binary units. One MiB is 1,048,576 bytes and one KiB is 1,024 bytes. For Excel, the file limit applies before opening the workbook. The expanded limits include unused sheets.

| Limit | Maximum | Applies to | Error |
| --- | --- | --- | --- |
| Uploaded file | 8 MiB | Each file, including S3 imports | `UPLOAD_LIMIT_EXCEEDED` |
| Data rows | 100,000 | File or selected sheet, excluding the header | `UPLOAD_LIMIT_EXCEEDED` |
| Columns | 256 | File or selected sheet | `INVALID_UPLOAD` for text or JSON, `UPLOAD_LIMIT_EXCEEDED` for Excel |
| XLSX entries | 1,000 | Workbook | `UPLOAD_LIMIT_EXCEEDED` |
| Expanded XLSX entry | 16 MiB | Each entry | `UPLOAD_LIMIT_EXCEEDED` |
| Expanded XLSX total | 64 MiB | Workbook | `UPLOAD_LIMIT_EXCEEDED` |
| Staged files | 20 | Local upload session | `UPLOAD_LIMIT_EXCEEDED` |
| Upload sessions | 32 | Local server | `UPLOAD_LIMIT_EXCEEDED` |
| QuickSight ZIP | 32 MiB | Archive before expansion | `ValidationError` |
| Bundle entries | 1,000 | Archive or JSON bundle | `ValidationError` |
| Expanded bundle entry | 16 MiB | Each entry or standalone JSON file | `ValidationError` |
| Expanded bundle total | 64 MiB | Archive | `ValidationError` |

If automatic delimiter detection fails on an oversized CSV, you may see `INVALID_UPLOAD`. Bundle validation identifies the file or entry in the message. The browser can also show the size message directly.

## Data preparation

The first source, each append and each join to another source or dataset count as imports. Reusing a step adds no import.

| Limit | Maximum | Applies to | Error or outcome |
| --- | --- | --- | --- |
| Imports | 32 | Workflow | `PREP_LIMIT_EXCEEDED` |
| Steps that directly use one step | 5 | Step | `PREP_LIMIT_EXCEEDED` |
| Generated calendar rows | 10,000 | Date range | `PREP_LIMIT_EXCEEDED` |
| Transformation steps | 50 | Workflow | `INVALID_PREP_PIPELINE` |
| Nested prepared datasets | 16 | Chain of inputs | `PREP_LIMIT_EXCEEDED` |
| Steps including nested inputs | 500 | Combined workflow | `PREP_LIMIT_EXCEEDED` |
| Preview rows | 500 (default 100) | Request | `PREP_LIMIT_EXCEEDED` for a larger request |
| Join check sample | 10,000 rows | Each side of the join | Larger inputs are marked as sampled |
| Join check time | 10 seconds | Whole check | `PREP_EXECUTION_FAILED` |
| Saved prepared datasets | 100 per owner, 1,000 total | Local server | `PREP_LIMIT_EXCEEDED` |
| Input table rows | 10,000 | Table | `INPUT_TABLE_ROW_LIMIT_EXCEEDED` |
| Input table columns | 32 | Table | `INPUT_TABLE_COLUMN_LIMIT_EXCEEDED` |
| Input table text | 10,000 characters | Cell | `INPUT_TABLE_TEXT_TOO_LONG` |

## Queries and results

Hosted operators set the following limits. Ask your operator for your workspace values. A busy server can queue requests before refusing them. For a query that uses too much memory or returns too much data, filter earlier or select fewer columns.

| Limit | Scope | Error |
| --- | --- | --- |
| Running and queued requests, memory or cache space | Workspace | `TENANT_BUDGET_EXCEEDED` |
| Running and queued requests, memory, cache space and slots reserved for refreshes | Server | `NODE_ADMISSION_REFUSED` |
| Time waiting to run | Queued request | `QUEUE_WAIT_EXCEEDED` |
| Execution time or process memory | Running request | `EXECUTION_CANCELLED` |
| Source rows across all inputs, working memory and result bytes | Operation | `TENANT_BUDGET_EXCEEDED` |
| Prepared rows, combined text length per row and table size | Dataset | `BLAZE_DATASET_TOO_LARGE` |
| Requested source rows | Preview or output request | `SOURCE_LIMIT_INVALID` |
| Source rows needed for a complete export | Source in a workspace export | `WORKSPACE_EXPORT_TOO_LARGE` |

If a request cannot start, `WORK_ADMISSION_REQUIRED` means the server has no capacity reserved for that request. `EXECUTOR_PRESSURE_INVALID` means the server could not measure row usage. Contact the operator if either persists.

### Self-hosted queries

| Limit | Maximum | Applies to | Error or outcome |
| --- | --- | --- | --- |
| Query timeout | 30 seconds by default | Signed-in self-hosted query | `EXECUTION_CANCELLED` |
| Administrator timeout setting | 1 to 120 seconds by default | Workspace, subject to the operator maximum | `QUERY_TIMEOUT_INVALID` below minimum, `QUERY_TIMEOUT_EXCEEDS_MAXIMUM` above maximum |
| Blaze rows | 100,000 by default | Dataset | `BLAZE_DATASET_TOO_LARGE` |
| Blaze text | 16,384 characters by default | All values in one row combined | `BLAZE_DATASET_TOO_LARGE` |
| Blaze size | 16 MiB by default | Dataset | `BLAZE_DATASET_TOO_LARGE` |
| Blaze cache | 64 MiB by default | Local cache | Older snapshots can be evicted (`BLAZE_EVICTED`) |
| Stored table file | Dataset size limit plus 1 MiB | Encoded file | `STORED_ARTIFACT_TOO_LARGE` |

Operators can change the defaults. The live query cache defaults to 100 entries and 32 MiB total. It skips results over 8 MiB and removes older entries to make space. The query still returns its result.

### Connectors

Connector settings can lower the row and byte limits and the S3 and RDS timeouts. For MySQL and Redshift, an oversized string in the final result can appear as `[cell too large]`. If OpenSight needs the full value for a calculation, the query fails with `EXECUTION_ERROR`.

| Limit | Maximum | Applies to | Error or outcome |
| --- | --- | --- | --- |
| MySQL or Redshift rows | 100,000 | Query | `EXECUTION_ERROR` |
| MySQL or Redshift data | 64 MiB | Query, before conversion | `EXECUTION_ERROR` |
| MySQL or Redshift cell | 16 KiB | Value, before conversion | `EXECUTION_ERROR` |
| MySQL or Redshift time | 10 seconds | Query | `EXECUTION_ERROR` |
| Athena results | 100,000 rows and 1,000 pages | Query | `EXECUTION_ERROR` |
| Athena result data | 64 MiB | Query, measured as UTF-8 text before conversion | `EXECUTION_ERROR` |
| Athena data scanned | Set by the operator in the Athena workgroup | Query | `EXECUTION_ERROR` above the limit, `INVALID_CONNECTOR_CONFIG` if no limit is set |
| Athena time | 60 seconds by default | Query | `EXECUTION_ERROR` |
| S3 listing | 1,000 objects and 10 pages | One bucket or prefix | `S3_LIST_LIMIT_EXCEEDED` |
| S3 time | 30 seconds | Listing or file download | `S3_TIMEOUT` |
| RDS and Aurora discovery | 1,000 instances and clusters combined, 20 pages per list | One search across both lists | `RDS_LIMIT_EXCEEDED` |
| RDS and Aurora discovery time | 30 seconds | Whole search | `RDS_TIMEOUT` |

### Hosted capacity and retries

| Limit | Maximum | Applies to | Error |
| --- | --- | --- | --- |
| Active direct uploads | 2 per user, 8 per workspace | Reserved or accepted serverless uploads | `UPLOAD_ADMISSION_REFUSED` |
| Pending operations | 8 per user, 32 per workspace | Serverless requests waiting to be submitted | `DISPATCH_ADMISSION_REFUSED` |
| Serverless execution attempts | 5 | Each background task | `DISPATCH_RETRY_EXHAUSTED` on automatic recovery, `DISPATCH_REPLAY_DENIED` on manual replay |
| Cached dataset description | Smaller of 1 MiB and one eighth of working memory | Serverless dataset | `MANIFEST_LIMIT_EXCEEDED` |
| Result description | 1 MiB | List of parts for one serverless result | `RESULT_METADATA_TOO_LARGE` |
| Saved v1 retries per workspace | 250 entries and 16 MiB by default | Workspace | `IDEMPOTENCY_CAPACITY_EXCEEDED` |
| Saved v1 retries overall | 1,000 entries and 64 MiB by default | Server or deployment | `IDEMPOTENCY_CAPACITY_EXCEEDED` |
| Saved AI answers for retries | 250 entries and 16 MiB by default | Workspace | `IDEMPOTENCY_CAPACITY_EXCEEDED` |

The operator can change retry capacity. Completed v1 requests keep their retry records for 10 minutes and AI answers for one hour. On a v1 capacity refusal, wait 60 seconds before retrying with the same key.

For cached datasets, wait for a refresh to finish if you see `BLAZE_BUSY` or `BLAZE_REFRESH_IN_PROGRESS`. Refresh again if you see `BLAZE_NOT_READY`, `BLAZE_INVALIDATED` or `BLAZE_REFRESH_FAILED`.

## API payloads and exports

| Limit | Maximum | Applies to | Error |
| --- | --- | --- | --- |
| v1 list page | 1,000 items (default 100) | Request | `INVALID_PAGINATION` |
| Audit history page | 200 items (default 50) | v1 request | `INVALID_PAGINATION` |
| Hosted JSON body | 1 MiB by default | Request, unless the endpoint specifies another limit | `HOSTED_REQUEST_INVALID` |
| Access request body | 16 KiB | Request | `ACCESS_REQUEST_TOO_LARGE` |
| Serverless request | 1 MiB body, 2 MiB including headers and encoding | Request | `CONTROL_PAYLOAD_TOO_LARGE` |
| Serverless response | 1.5 MiB including headers, 2 MiB after encoding | Response | `RESPONSE_TOO_LARGE` |
| MCP tool result | 1 MiB | Inline result, also subject to the encoded response limit | `MCP_RESULT_TOO_LARGE` |
| Dashboard export | 16 MiB | Combined visual results and, separately, the finished file | `DASHBOARD_EXPORT_TOO_LARGE` |
| Excel export rows | 100,000 data rows | Dashboard worksheet | `DASHBOARD_EXPORT_ROW_LIMIT` |
| Excel export columns | 16,384 | Dashboard worksheet | `DASHBOARD_EXPORT_TOO_LARGE` |
| Excel export text | 32,767 characters | Worksheet cell | `DASHBOARD_EXPORT_TOO_LARGE` |

Serverless downloads can split large query results into parts of up to 1 MiB each. MCP requires the result in a single response. Narrow the query if it is too large.

## Notebooks

| Limit | Maximum | Applies to | Error or outcome |
| --- | --- | --- | --- |
| Concurrent runs | 1 | Notebook server | `NOTEBOOK_BUSY` |
| Saved notebooks | 1,000 | Notebook server | `NOTEBOOK_STORE_CORRUPT` if saving another notebook would exceed the limit |
| Cells | 100 | Notebook | `NOTEBOOK_LIMIT_EXCEEDED` |
| Parameters | 200 | Notebook | `NOTEBOOK_LIMIT_EXCEEDED` |
| Dataset references | 100 | SQL cell | `NOTEBOOK_LIMIT_EXCEEDED` |
| SQL or Markdown text | 10,000 characters | Cell | `NOTEBOOK_INVALID_TEXT` on save, `NOTEBOOK_SQL_INVALID` for oversized SQL at execution |
| SQL statements | 1 | SQL cell | `NOTEBOOK_SQL_SINGLE_STATEMENT_REQUIRED` for multiple statements, `NOTEBOOK_SQL_READ_ONLY_REQUIRED` for writes |
| SQL complexity | 20,000 parsed elements | Statement | `NOTEBOOK_SQL_COMPLEXITY_LIMIT` |
| SQL nesting depth | 100 | Statement | `NOTEBOOK_SQL_COMPLEXITY_LIMIT` |
| SQL execution time | 10 seconds | Cell | `NOTEBOOK_SQL_TIMEOUT` |
| SQL row limit | 1 to 100,000 | Cell, capped by the Blaze row limit | `NOTEBOOK_SQL_LIMIT_INVALID` for an invalid setting. Extra rows are marked as truncated. |
| SQL result columns | 256 | Result, with unique names up to 128 characters | `NOTEBOOK_SQL_RESULT_COLUMNS_INVALID` |
| SQL result text | 16,384 characters | Value | `NOTEBOOK_SQL_RESULT_TOO_LARGE` |
| SQL result size | 8 MiB | Combined JSON rows per cell | `NOTEBOOK_SQL_RESULT_TOO_LARGE` |
| Saved result data | 8 MiB by default | Run | `NOTEBOOK_RESULT_BUDGET_EXCEEDED` on the cell that would exceed it |
| Run history | 20 runs | Notebook | Oldest runs drop out first |
| Saved snapshots | 100 | Notebook | `NOTEBOOK_SNAPSHOT_LIMIT_EXCEEDED` |
| Runs and snapshots | 64 MiB by default | Notebook | `NOTEBOOK_SNAPSHOT_LIMIT_EXCEEDED` when saving a snapshot |
| All runs and snapshots | 256 MiB by default | Notebook server | `NOTEBOOK_SNAPSHOT_LIMIT_EXCEEDED` when saving a snapshot |

The operator can change the three saved-data size limits. New runs can displace older runs to fit. If snapshots leave too little space, the new run can finish without being saved.

## Embedded views and scheduled email

| Limit | Maximum | Applies to | Error or outcome |
| --- | --- | --- | --- |
| Embedded session length | 15 to 600 minutes (default 600) | Session, also subject to the workspace maximum | `EMBED_SESSION_LIMIT_EXCEEDED` |
| Bookmarks | 25 | Reader per dashboard or visual | `EMBED_BOOKMARK_LIMIT_EXCEEDED` |
| Saved selections | 64 KiB | Bookmark | `EMBED_BOOKMARK_STATE_TOO_LARGE` |
| Automatic delivery attempts | 10 | Delivery before a manual restart | The scheduled run reports `JOB_DELIVERY_EXHAUSTED` when retries run out |
| Manual restarts | 2 | Delivery | `DELIVERY_RETRY_BUDGET_EXHAUSTED` |
| Total attempts including restarts | 30 | Delivery | `DELIVERY_RETRY_BUDGET_EXHAUSTED` on further retries |
