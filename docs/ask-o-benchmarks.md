# Check AI Assistant answers against expected results

Save a set of questions and the rows you expect each answer to contain.
Run the same questions before and after a change to see which answers
improved and which need attention.

## Create a benchmark set

Use the hosted API with an account that can build analyses, use the AI
Assistant and query the dataset. Sets are private to their author in the
workspace. Access to a shared dashboard alone does not grant access to
the underlying dataset. The offline demo and local API cannot run benchmarks.

For a dataset with the ID `sales`, send a `POST` request to
`/api/v1/datasets/sales/benchmarks` with this JSON body.

```json
{
  "name": "Regional totals",
  "questions": [
    {
      "question": "Revenue by region",
      "expectedRows": [
        { "region": "east", "O sum revenue": 40 },
        { "region": "west", "O sum revenue": 20 }
      ],
      "notes": "Checked against the monthly report",
      "orderSignificant": false
    }
  ]
}
```

Replace the example values with independently checked answers. Use the
exact column names in the query result. For example, the sum of a field
named `revenue` can appear as `O sum revenue`. Each row must have the same
columns. Use JSON strings, numbers, booleans or `null` for cells. Use
`[]` when you expect no rows. Notes and the ordering rule are optional.

Keep the returned set `id` and `version`. In the paths below, replace
`{datasetId}` and `{setId}` with your IDs.

## Run the questions

Send `POST /api/v1/datasets/{datasetId}/benchmarks/{setId}/runs` with
an empty JSON object, `{}`. The workspace needs a configured AI provider.
Each question goes through the AI Assistant with your current permissions.

Every question uses the [verified answers](verified-answers.md) as they
were when the run started. If someone edits a verified answer during a
run, the change takes effect on the next run. A matching verified answer
that still works uses no AI credits. Otherwise, the AI provider receives
the question and the fields you can use. Expected rows and notes stay
out of the prompt.

OpenSight runs the first supported interpretation of each question and
compares the returned rows. Normal AI credit, usage and query limits apply.
A valid AI interpretation can use a credit even if the rows differ from
your expectation. Use an `Idempotency-Key` header when retrying a request.
Use a fresh key for each intentional run.

## Read the score

The response shows the number of questions (`total`), the number that
matched (`passed`) and `accuracy`, calculated as `passed` divided by
`total`. For example, three matches out of four give `0.75`, or 75%.

- Each entry in `outcomes` identifies the question and whether it passed.
  A mismatch includes both `expectedRows` and `actualRows`.
- Check `provenance.kind` to see whether the AI Assistant used a verified
  answer (`verified`) or asked the AI provider (`provider`). For a verified
  answer, `provenance.verifiedAnswerId` and `provenance.version` tell you
  exactly which answer and version the run used. Older runs may lack
  these details.
- Column names and duplicate counts must match. Column order never matters.
  Row order matters only when you set `orderSignificant` to `true`.
- Text comparisons ignore surrounding spaces and equivalent Unicode
  spellings. Letter case matters. Decimal formats such as `40`, `"40.00"`
  and `"4e1"` compare equally. Leading zeros in codes such as `"0040"`
  matter. Booleans and `null` stay distinct from text and numbers.
- Two empty results match. An unsupported question or an invalid AI reply
  counts as a failure with an `errorCode`, even if you expected no rows.

## Compare runs and maintain a set

All paths in this table start with `/api/v1/datasets/{datasetId}`.

| Task | Method and path |
| --- | --- |
| List your sets | `GET /benchmarks` |
| Create a set | `POST /benchmarks` |
| Read the questions and expectations | `GET /benchmarks/{setId}` |
| Replace the name and questions | `PUT /benchmarks/{setId}` |
| Run a set | `POST /benchmarks/{setId}/runs` |
| See the history of a set | `GET /benchmarks/{setId}/runs` |
| See runs across the dataset | `GET /benchmark-runs` |
| Delete a set and its history | `DELETE /benchmarks/{setId}` |

History starts with the newest run. Compare `timestamp`, `setVersion` and
`configuration` (AI mode, provider, model and settings version) alongside
the score. For a fair comparison, keep the questions, expected rows and
source data the same while changing one setting at a time. A run uses the
data available when each question executes.

For updates and deletions, send the current version as a quoted
`If-Match` header, for example `"1"`. An update takes the same body as
creation and keeps the earlier runs. If someone changes the set during a
run, `BENCHMARK_VERSION_CONFLICT` means you need to read the latest version
and run it again. Delete the sets before deleting their dataset.

## Limits and access changes

- Use a name of up to 256 characters and 1–50 questions per set. Each
  question and each optional note can contain up to 2,000 characters.
- Allow up to 10,000 rows per answer, 100 columns per row and 512 characters
  per column name. Requests can contain up to 1 MiB of JSON. The combined
  question outcomes can use up to 2 MiB per run.
- Lists return `items` and `nextCursor`. Pages contain up to 20 sets or
  five runs. To request fewer items, use the `Limit` header. Send the
  returned `nextCursor` in the next request’s `Cursor` header until it is
  `null`.
- A permissions failure, a cancelled query or an exceeded limit stops the
  run. OpenSight does not save a partial score. After changes to permissions
  or data access rules, older scores can remain visible with
  `BENCHMARK_ACCESS_CHANGED` in place of the question details. Run the
  set again to check the results under the current rules.
