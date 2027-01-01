# Use verified answers in the AI Assistant

Save a question and a query you’ve checked so your team can reuse the
same calculation. A matching question gets a **Verified answer** without
a call to the AI provider or an AI credit charge.

## Save a question for your team

You need access to the dataset and permission to build analyses. Anyone
with access to the dataset can read its verified answers. Sharing a
dashboard alone doesn’t grant permission to manage them.

For example, suppose your team reports sales as the sum of `revenue`
for one region. Check the calculation and field names against your dataset.
To save it for the dataset named `sales`, send
`POST /api/v1/datasets/sales/verified-answers` with this JSON body.

```json
{
  "questionPattern": "How much did we sell in {place}?",
  "vettedQuery": "sum revenue where region is \"{place}\""
}
```

Write the query in the AI Assistant’s question language. In the saved
query, each placeholder must be the whole value inside double quotes.
For example, `"{place}"` stands for the full region name. OpenSight
rejects `"North {place}"` because it includes extra text inside the quotes.

You can also use a fixed question and query without placeholders, such
as “Regional totals” and `sum revenue by region`. Keep the returned `id`
and `version` for later changes.

## Ask a question

Turn on **Generative mode** in the AI Assistant. Ask “How much did we
sell in North West?” The saved query becomes
`sum revenue where region is "North West"`. The answer shows the
**Verified answer** label, its owner and the date it was last checked.
Editing the steps removes the label.

OpenSight checks the query against the fields you can use today. Your
usual row and column permissions still apply when you run it. Verification
covers the query. The data can change between visits.

You can also send `POST /api/v1/ai/ask` with `datasetId` and `question`.
A verified response includes `provenance.kind` set to `verified`, plus
`verifiedAnswerId`, `version`, `owner` and `lastVerifiedAt` inside `provenance`.
The API returns the interpreted question. Run it separately to get rows.

## How matching works

- OpenSight ignores capitalization and extra whitespace. A fixed pattern
  must match the entire question, including punctuation.
- With placeholders, the surrounding text must match in order from start
  to finish. Each placeholder takes a nonempty value. The first matching
  separator ends a value. Values keep their capitalization and repeated
  spaces become one space.
- A value can contain several words, such as `North West`. If it contains
  a double quote (`"`), the pattern doesn’t match and the AI Assistant
  answers the question normally.
- Use the same placeholder names in both texts. A repeated name in the
  question must have the same value each time. The query can reuse a
  value or put values in a different order.
- OpenSight skips older queries that don’t follow the double quote rule.
  You can edit and save them again to use them for verified answers.
- If more than one pattern matches, the earliest one created wins.
  Rechecking or editing an entry keeps its place. Matching is exact or
  template-based only. There’s no fuzzy matching or search by meaning.

If the saved query no longer works, for example after a field is renamed,
the AI Assistant tries normal generation. The same happens if no pattern
matches. Normal AI settings and charges apply. The provider may receive
up to five saved question and query pairs from that dataset as examples.
OpenSight masks common forms of personal information before sending them.
Keep sensitive details out of both texts.

## Review, update or delete an answer

Use the API with the dataset and answer IDs from your workspace.

| Task | Request |
| --- | --- |
| List answers in creation order | `GET /api/v1/datasets/{datasetId}/verified-answers` |
| Read one answer | `GET /api/v1/datasets/{datasetId}/verified-answers/{id}` |
| Recheck or replace an answer | `PUT /api/v1/datasets/{datasetId}/verified-answers/{id}` |
| Remove an answer | `DELETE /api/v1/datasets/{datasetId}/verified-answers/{id}` |

For a list, use the `Limit` header to set the page size. Pass the returned
`nextCursor` in the `Cursor` header for the next page.

For changes and deletions, include the current version in a quoted
`If-Match` header, for example `If-Match: "1"`. To recheck an answer,
review the query and send both texts again with `PUT`. This updates
`lastVerifiedAt` and `updatedAt` and increases the version. The original
creator remains the owner. If the version has changed, read the latest
answer before retrying.

## Limits

- Each dataset can have up to 100 verified answers in its workspace.
  Each text can contain up to 2,000 characters and 20 placeholders.
  Names can contain up to 64 letters (A–Z or a–z), digits or underscores
  and must start with a letter or underscore. Reserve braces for placeholders.
- The hosted API uses the selected dataset. The authenticated local API
  supports the `sales` dataset. The offline demo uses the built-in
  interpreter and has no verified answers.
- These rules apply to individual questions. Calculation suggestions,
  dashboard plans and tile revisions keep their usual behavior.
