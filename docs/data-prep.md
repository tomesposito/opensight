# Dataset preparation (issues #9, #11, #14, #17, #18, #58, #278, #279, and #507)

The Preview tab also offers [spreadsheet-style column actions](familiar-surface.md)
for formula columns, filters, and renames (#156), all using the operations below.

The Data preparation view builds a branching transformation pipeline over sources
from the connector registry. Open it from Data sources → Prepare data, the mode
picker, or the analysis editor's Data → Prepare data menu. The persistent left
**Steps** panel groups Input, Column transformations, Combine transformations
Other, and Recipes. The canvas shows resolved left-input paths and one
node per connected or prepared input, with LEFT/RIGHT labels on join connections.
Secondary source nodes sit above their consuming step; earlier-step right inputs
remain selectable links to their existing result. Repeated joins show distinct
source instances. Select a node, then use the bottom **Configure** or
**Preview** tab for that stage. Configure step opens the editor; steps can also
be reordered or removed. Switching tabs retains an unapplied configuration.
Downstream schema errors remain visible.

Join configuration shows left/right table column lists with type icons and
column search, a keyboard-operable Venn picker labeled left/inner/right/full, and
paired key selectors. **Add range condition** lets you compare a left value
with two right bounds, with or without equality keys. Click a column or choose
a dashed “Add a column from left/right table” placeholder to add a key.
A partially filled key blocks Apply. Remove the pair or choose both columns
to continue. Right output columns expands
the existing prefix/explicit-alias controls. Arrow keys and Home/End work in both
the join selector and Configure/Preview tabs. Live rows and saves require an API;
the static demo retains its schema-only preview. Dataset execution controls remain
available in the expandable section above the Steps workspace.

Adding data is a distinct action: **＋ Add data** stages a source (dataset,
connector table, uploaded file, or an earlier step's result) as an input node on
the canvas, visibly flagged until a Join or Append step is configured against it.
Adding the Combine step while an input is staged presets the step's source.
New joins start with no keys; applying a configured step consumes the staged input. Join/append steps whose
own configuration is incomplete — or that an upstream edit broke — carry a red
unconfigured flag on the node with the validation message, so the fail-closed
validation is visible on the canvas, not only in the editor at apply time. Staged
inputs are a UI draft: they are not part of the saved pipeline or the exported
bundle.

## Join suggestions and step SQL (#279)

**Suggested keys** lists whole column-name matches (case-insensitive) whose
prep types match exactly. Similar names, INTEGER/DECIMAL coercions and ambiguous
names are excluded. Each **Use suggested key** button adds only that pair after
confirmation. Existing keys are preserved and already-configured pairs are not
suggested again. These are metadata hints, not evidence of a data relationship.
Keys are never populated automatically, including when a staged source is used.

Every selected transformation and its configuration editor offers **SQL through
this step**. This read-only disclosure shows the exact shared `compilePrep` SQL
for the pipeline prefix ending at that step, including CTEs, quoting, whitespace,
parameter placeholders and the compiler's preview output limit. Bound parameter
values appear separately in order. Unapplied edits update the view; later invalid
draft steps do not hide SQL for an earlier valid prefix. Compiler failures replace
SQL with the compiler's named error. Branch inputs, prepared dataset definitions,
and cached-input schema bindings use the existing canvas compiler context.

The view compiles metadata locally and executes no queries. Canvas source IDs
are compiler table bindings; the API resolves physical table names when executing.
The displayed dialect is the prep compiler's dialect (including DuckDB staging
for supported hosted connectors), not necessarily the upstream connector's SQL.

### Preview-based join diagnostics (#286)

Configured joins show matched output rows, unmatched rows on each side, and a
fan-out warning when a row matches multiple rows on the other side. The editor updates
these diagnostics for unapplied edits and clears stale counts immediately.
Every result is explicitly **preview-based**, never a whole-source count.
The static demo shows an unavailable/schema-only notice and no fabricated counts.

The local and hosted APIs expose the same operation:
`POST /api/datasets/:id/prep/join-diagnostics` with
`{ pipeline, through: "join-step-id" }`. The pipeline may be omitted to use the
saved definition. `through` must name a configured join. Unknown columns,
missing conditions, incompatible types and unauthorized sources keep the existing
named compiler/admission errors. Caller-supplied limits, SQL, source bindings
and security assertions are not accepted.

Sampling uses the shared query-engine constant `PREP_JOIN_SAMPLE_LIMIT = 10000`:

- Each physical input is read with SQL `LIMIT 10001`; the extra row detects
  truncation. A materialized sample CTE is reused within the local query.
  Hosted SQL sources are read with that same bound before staging in the
  contained DuckDB worker. Diagnostics never call the full-table preview loader.
- The probe is excluded before applying the pipeline prefix. Filters,
  aggregates, windows, branches, append and nested direct recipes operate on
  these bounded source samples. Each left/right join input is then capped at
  10,000 rows, again with a probe. Sampling has unspecified source order; it is
  not random or statistically representative and does not sort whole sources.
- Both inputs, staging, in-engine counting and result decoding share **one
  ten-second deadline**. DuckDB interrupt, the remaining PostgreSQL
  `statement_timeout`, and hosted cancellation/worker containment enforce it.
  A timeout returns a named execution error (`PREP_EXECUTION_FAILED` locally,
  or `EXECUTION_CANCELLED` through hosted containment); partial counts never
  escape. Successful results include `timedOut: false`.

Count semantics are independent of the selected inner/left/right/full join:

- The engine evaluates every condition together on the original column values.
  A NULL key, range value or bound prevents a match.
- `matchedRows` counts matching pairs. Outer joins report unmatched rows
  separately in `unmatchedLeft` and `unmatchedRight`.
- Equality joins count matching key groups. For ranges, the engine counts
  matches per sampled row on each side using the same comparisons as the join.
  Identical rows still count separately.
- `maxLeftMultiplicity` is the largest number of left rows matching a single
  right row. `maxRightMultiplicity` is the largest number of right rows matching
  a single left row. Both are zero if no rows match. Either maximum above one
  sets `fanOut` to true. For example, a date inside three overlapping periods
  produces three matches and a warning even if all period boundaries differ.
- Every result includes `basis: "bounded-preview"`, `sampleLimit`,
  `leftRowsSampled`, `rightRowsSampled`, `leftTruncated` and `rightTruncated`.
  A side is truncated if its join input **or any physical leaf feeding it**
  exceeded the bound. A selective filter can therefore produce zero sampled
  rows while retaining `leftTruncated: true`.

Supported paths are local staged uploads and trusted PostgreSQL tables, plus
hosted admitted SQL sources (PostgreSQL, MySQL/MariaDB and manual Redshift).
Existing prep policy denies protected sources, including tenant-predicate
sources, before sampling. Authorization and revision checks are unchanged.
Nested direct prepared recipes use the same bounded compiler.

Inputs whose current readers require a full payload are explicitly unavailable:
local governed input tables, local/hosted nested BLAZE or STORED prepared inputs,
and hosted file/S3 uploads (legacy encrypted payloads or durable artifacts).
These return `UNSUPPORTED_PREP_STEP` before reading payloads/caches. See
[issue #286 bounded-reader evidence](issue-286-gap-notes.md). This supersedes the
[original #279 diagnostics blocker](issue-279-gap-notes.md#item-3--blocked-by-the-preview-architecture)
for supported inputs. Ordinary preview retains its existing 1–500 output limit
and full-source transformation semantics; diagnostics are a separate operation.

## Dataset and bundle model

A dataset resource carries `opensightPrep`:

```json
{
  "version": 1,
  "input": "connected-source-id",
  "steps": [
    { "id": "rename-region", "kind": "rename", "config": { "column": "region", "name": "area" } },
    { "id": "net", "kind": "calculate", "config": { "name": "net_revenue", "expression": "{revenue} * 0.9" } }
  ]
}
```

Primary `input` and a join's `config.source` may also be
`{"dataset":"saved-dataset-id"}`. Joins additionally accept `{"step":"earlier-step-id"}`
to reuse an earlier result in the same pipeline, including a joined result. Their
left side defaults to the preceding stage and can use an explicit `from` reference. Moving/removing a referenced step leaves
an explicit validation error. Existing string references and version-1 bundles
remain valid. Append still accepts `{source}`; optional `duplicates` selects `keep`
(the default) or `dedupe` without changing existing pipelines.

Source IDs are references, never SQL, credentials, URLs, or filesystem paths.
The host resolves them to existing connector bindings. An imported bundle cannot
grant access to a source. Each step has a stable ID and an exact, typed config;
unknown versions, step kinds, properties, and malformed configurations fail with
named errors. Workflow limits are documented in [Workflow limits](#workflow-limits).
Case-ambiguous output names fail.

The bundle parser validates this extension during JSON/ZIP import and export.
The prep UI exports `.qs` bundles, preserving unrelated members and unknown
properties on an imported dataset. Multi-dataset bundles offer a dataset picker.
Bundle metadata does not contain result rows. Source IDs must be rebound to
available sources after transfer to another host or after upload staging expires.
Referenced prepared datasets must be saved on the destination host; importing a
bundle does not save dependencies automatically.

### Step naming

Each step may include an optional top-level `name`, for example
`{"id":"join-products","name":"Product Join","kind":"join","config":{...}}`.
Select **Configure step** and edit **Step name (optional)** to name or rename it.
The canvas uses this name when set and otherwise falls back to the kind's
automatic label, such as **Join** or **Rename columns**. Clearing the field removes
the name and restores that fallback; the stable step ID and configuration stay
unchanged.

A supplied name must contain 1–128 characters, with no control characters or
leading/trailing whitespace. Empty or invalid names in metadata are rejected with
`INVALID_PREP_PIPELINE`; the editor treats a cleared field as an omitted name.
Names are preserved through bundle export/import, and unnamed steps remain
unnamed without an empty-string property being added.

### Branching and output selection

A step's optional top-level `from` names a strictly earlier step in `steps[]`.
Without it, the step reads its preceding array element; the first step reads the
pipeline input and cannot carry `from`. Branches reuse the upstream result;
they do not import another source. Array order must remain topological for both
`from` and join right-side `{step: id}` references. Unknown, self, later, or
first-step references fail with `INVALID_PREP_PIPELINE`.

Each canvas step offers **Add branch**, which appends a Select columns step
keeping that stage's columns and sets its `from` to the chosen step. Configure
that step's **Left input** to select another earlier result or restore the default
predecessor. The transformation catalog continues to append after the last array
step. Left-input connectors form the branching graph; secondary join/append
sources retain their labels. Branches that do not feed the selected output are
allowed and remain independently selectable for draft previews.

Optional pipeline-level `output` names the saved output step. If omitted, the
last array step is the output, including after adding a branch. **Set as output**
pins the selection and moves the explicit **Output** marker. Deleting that step
resets `output` to the new last step, or removes it when no steps remain. Deleting
or moving a referenced step keeps dangling `from` and join references visible;
save and preview fail closed until those references are repaired. Invalid output
IDs fail with `INVALID_PREP_PIPELINE`.

```json
{
  "version": 1,
  "input": "connected-source-id",
  "output": "summary",
  "steps": [
    { "id": "clean", "kind": "select", "config": { "columns": ["region", "revenue"] } },
    { "id": "summary", "kind": "aggregate", "config": { "groupBy": ["region"], "measures": [{ "column": "revenue", "name": "total", "aggregation": "SUM" }] } },
    { "id": "detail", "from": "clean", "kind": "select", "config": { "columns": ["region", "revenue"] } }
  ]
}
```

The compiler validates and compiles every stage, reusing one CTE per step.
Explicit preview `through` wins over `output`; `through: null` previews the input.
Otherwise execution uses `output`, falling back to the last step. Prepared
references also consume the selected output. JSON and `.qs` preserve `from` and
`output`, validate on import, and confer no source access.

## Workflow limits

Limits are chosen deliberately: QuickSight parity where it is cheap, tighter
bounds where a self-hosted engine benefits from them. Violations fail closed
with named errors (`INVALID_PREP_PIPELINE`, `UNSUPPORTED_PREP_STEP`,
`PREP_LIMIT_EXCEEDED`); nothing silently drops.

| Limit | OpenSight | QuickSight | Notes |
| --- | --- | --- | --- |
| Transformation steps per workflow | 50 | 256 | OpenSight's bound keeps compiled queries and previews bounded on self-hosted hardware |
| Import steps (source tables) per workflow | 32 | 32 | Each top-level input, join dataset/table source, and append source counts; step references reuse earlier results and do not count |
| Columns / list entries per step | 256 | 2048 per step, 2000 in final output | Applies to all bounded lists (columns, measures, values, steps lists) |
| Name length | 128 characters | — | Names must be non-blank, trimmed, and free of control characters |
| Generated dates per `dateSpine` step | 10,000 | — | Counts both endpoints when the series lands on the end date |
| Calculated expression length | 10,000 characters | — | Expressions must be non-blank |
| Dataset-as-source nesting depth | 16 levels | 10 levels | Cycle-checked at save/refresh; unavailable or cyclic references fail with named errors |
| Direct downstream consumers per step | 5 | 5 divergent paths | Resolved left inputs plus join right-side step references; a step using the same result on both sides counts once. Exceeding the cap raises `PREP_LIMIT_EXCEEDED` |

The bundle parser enforces step, fan-out, import, list, name, and expression limits at
import time; the API enforces dataset-reference nesting depth and cycle
detection when a pipeline is saved or executed.

## Transformation semantics

All steps compile to ordered SQL relations for DuckDB and Postgres. Every stage
is schema-validated, including stages after an explicitly requested preview.
Column references resolve against each step’s selected left input; calculated columns can use earlier
calculated columns. Filters use the same predicate compiler as Phase 2b. Scalar
expressions use the Phase 2c parser, type system, and per-dialect function library.

| Kind | Config | Semantics |
| --- | --- | --- |
| `changeType` | `column`, `type` | Types: INTEGER, DECIMAL, STRING, DATETIME, BOOLEAN. Numeric conversion, string parsing, and conversion to string are supported; other pairs fail explicitly. Decimal-to-integer truncates toward zero. Text parsing uses `parseInt`, `parseDecimal`, `parseDate`; invalid text becomes null. Boolean text accepts exactly `true`/`false`, otherwise null. Datetimes serialize in UTC. |
| `rename` | `column`, `name` | Rename one column; collisions fail. |
| `select` | `columns` | Keep a nonempty ordered column list. Missing/duplicate names fail. |
| `filter` | `filters` | AND of `{columnName, value, operator?}` or `{columnName, values}`. EQUALS, GREATER_THAN_OR_EQUAL_TO, LESS_THAN_OR_EQUAL_TO; lists support equality only. Values must match the type. Empty lists match nothing; null never matches. Boolean predicates are unsupported. Dates use ISO dates or UTC timestamps. |
| `calculate` | `name`, `expression` | Add a typed row expression. Visual aggregation, level-aware and table calculations are rejected here; their existing visual post-processing is unchanged. |
| `window` | Structured `{name, function, valueColumn?, partitionBy, orderBy, frameBefore?, frameAfter?, buckets?, offset?}` or advanced `{name, expression}` | Adds one typed window column, retaining all input columns. Explicit step-local ordering is required; see below. |
| `aggregate` | `groupBy`, `measures` | Measures are `{column, name, aggregation}`; SUM, AVG, COUNT, MIN, MAX. Empty group list aggregates the full input. COUNT counts nonnull column values. SUM/AVG require numeric input. Empty/all-null input follows SQL aggregate semantics. |
| `dateSpine` | `start`, `end`, `grain`, `column` | Replaces the input with a single DATETIME column of generated dates at midnight UTC. |
| `join` | `source`, `joinType`, `keys` and/or `range`, exactly one of `columns` or `prefix` | Inner, left, right or full join. All conditions must match. All left columns are retained. Outer joins extend unmatched sides with nulls. Right keys remain separate. |
| `append` | `source`, optional `duplicates: "keep" \| "dedupe"` | Absent/keep uses UNION ALL; dedupe uses UNION over all output columns, including nulls. Identical names and types are required in both modes, aligned by name. |
| `pivot` | `groupBy`, `column`, `value`, `aggregation`, `values` | Values are explicit `{value,name}` output definitions with unique typed keys. Conditional aggregation produces a stable schema. Unlisted/null keys contribute no measure; their groups can still appear. No data-dependent column discovery. |
| `unpivot` | `columns`, `nameColumn`, `valueColumn` | Selected columns must share a type. Each input row produces one row per selected column. Names become values, null cells are kept, and unselected columns repeat. |

### Date spines and range joins (#507)

To keep days with no sales, choose **Other → Generate date spine** and use the
result as the left side of a left join. The step creates a calendar table with
one `DATETIME` column. It replaces all input rows and columns, even when the input
is empty. The pipeline still needs an authorized input. Choose a new column name
that differs from all input names, including case variants. A collision raises
`PREP_SCHEMA_MISMATCH`.

Use real `YYYY-MM-DD` dates from year 0001 through 9999. The start must be on
or before the end. The editor defaults to the current UTC month. The first row
is the start date at midnight UTC. Each successive date must be on or before
the end date.

| Grain | Step from the preceding date |
| --- | --- |
| `day` | One calendar day |
| `week` | Seven days, retaining the starting weekday |
| `month` | One calendar month, clamping to the last day of a shorter month. For example, January 31, 2024 advances to February 29 and then March 29. |

Validation and compilation reject more than 10,000 generated rows per spine
with `PREP_LIMIT_EXCEEDED`. The usual preview limit still applies to the rows
shown. To keep one row per day, aggregate multiple matching facts before
joining or group the result by the calendar column.

For example, this pipeline keeps every January date and adds each promotion
active on that date. A day without a promotion has a null `promotion_name`.

```json
{
  "version": 1,
  "input": "promotions",
  "steps": [
    {
      "id": "calendar", "kind": "dateSpine",
      "config": { "start": "2024-01-01", "end": "2024-01-31", "grain": "day", "column": "calendar_day" }
    },
    {
      "id": "active", "kind": "join",
      "config": {
        "source": "promotions", "joinType": "left",
        "range": { "left": "calendar_day", "rightLow": "starts_on", "rightHigh": "ends_on" },
        "columns": [{ "column": "name", "name": "promotion_name" }]
      }
    }
  ]
}
```

A join requires at least one equality key pair `{left, right}` or a `range`.
With a range, `keys` may be omitted or empty. Every key comparison and the
range must hold for the same pair of rows. The left value and both right
bounds must have identical prep types, as must the two columns of each key.
Use **Change data type** first to compare INTEGER with DECIMAL. A NULL value,
bound or key never matches. Reversed bounds match no values.

| `range.inclusive` | Required comparison |
| --- | --- |
| `both` (default) | `rightLow <= left <= rightHigh` |
| `low` | `rightLow <= left < rightHigh` |
| `high` | `rightLow < left <= rightHigh` |
| `neither` | `rightLow < left < rightHigh` |

Overlapping ranges can multiply rows. Check the preview-based fan-out warning
before saving. PostgreSQL needs an equality key for a native full join, so a
range-only full join combines a left join with all unmatched right rows using
`UNION ALL`. Both engines preserve duplicates.

### Window configuration (#278)

**Window (rank, running totals)** adds a column without collapsing its input.
The structured editor has a function, output name, value column when applicable,
**Partition by (restart for each)** and an ordered, reorderable **Order by** list
with per-column `asc`/`desc` direction. Partitions and ordering come exclusively
from the step; preview sorting and upstream grouping never supply either.
Both DuckDB and Postgres compile native window SQL. Window alone does not require
Blaze; upstream materialization requirements still apply.

```json
{
  "id": "running-sales", "kind": "window",
  "config": {
    "name": "running_sales", "function": "runningTotal", "valueColumn": "sales",
    "partitionBy": ["region"],
    "orderBy": [{"column": "date", "direction": "asc"}, {"column": "id", "direction": "asc"}]
  }
}
```

| Function | Value and settings | Result |
| --- | --- | --- |
| `rowNumber`, `rank`, `denseRank` | No value column | INTEGER; rank preserves peer ties, dense rank has no gaps |
| `ntile` | Required positive `buckets`; no value column | INTEGER bucket |
| `runningTotal`, `runningAverage` | Numeric `valueColumn`; ROWS from unbounded preceding through current row | DECIMAL, matching aggregate SUM/AVG casts |
| `movingSum`, `movingAverage` | Numeric `valueColumn`; nonnegative `frameBefore`/`frameAfter`, each defaulting to 0 | DECIMAL; ROWS includes the current row, clipped at partition boundaries |
| `lag`, `lead` | Any typed `valueColumn`; positive `offset`, default 1 | Preserves the input type; missing neighbors yield null |

Numeric inputs are INTEGER or DECIMAL. Counts are integers at most 2,147,483,647,
matching the common dialect argument range. Inapplicable settings are forbidden,
including value columns for ranking/buckets, frames for non-moving functions,
offsets outside lag/lead, and buckets outside ntile. Missing columns, invalid
numeric types, duplicate output names and outputs exceeding 256 columns fail
with named prep errors. SQL aggregate null behavior applies to running/moving
functions. Both dialects use `NULLS LAST` for either direction.

**Ordering rule:** every function requires at least one explicit Order by column.
An empty list (or advanced OVER without ORDER BY) fails before SQL execution with
`PREP_WINDOW_ORDER_REQUIRED` at the config's `orderBy`/`expression` path, including
when previewing an earlier step. For stable row numbers and row-relative results,
authors must include unique tie-breaker columns within each partition. This is
the brief's nonempty-order validation rule: source metadata has no unique-key
contract, so compilation cannot verify uniqueness of actual data. Tied row-number
orders are not proven deterministic; the UI makes the tie-breaker requirement
explicit. Rank/dense rank deliberately retain their configured peer groups.

**Advanced mode** uses exactly `{name, expression}`. The expression carries its
entire OVER clause; no structured fields may accompany it. A dedicated bounded,
non-recursive parser accepts one of:

- `ROW_NUMBER()`, `RANK()`, `DENSE_RANK()`, `NTILE(positive_integer)`.
- `LAG(column[, positive_integer])`, `LEAD(column[, positive_integer])`.
- `SUM(column)`, `AVG(column)` with an explicit supported ROWS frame.

Each call is followed by `OVER ([PARTITION BY column, ...] ORDER BY column
[ASC|DESC], ... [ROWS BETWEEN ...])`. Keywords are case-insensitive, omitted
directions mean ASC, and column references are exact schema names: either bare
ASCII identifiers (`[A-Za-z_][A-Za-z_0-9]*`) or SQL double-quoted identifiers with
embedded quotes doubled. SUM/AVG require either `ROWS BETWEEN UNBOUNDED PRECEDING
AND CURRENT ROW` for a running calculation, or `ROWS BETWEEN n PRECEDING AND m
FOLLOWING` for a moving calculation; CURRENT ROW is also accepted for either
zero bound. Other functions forbid frames. Expressions are limited to 10,000
characters / 4,096 tokens and the same 256-entry lists as structured configs.

For example: `SUM("sales") OVER (PARTITION BY "region" ORDER BY "date", "id"
ROWS BETWEEN 2 PRECEDING AND CURRENT ROW)`. Multiple calls, nesting, arithmetic,
comments, arbitrary SQL, RANGE frames and non-window expressions fail closed
with `UNSUPPORTED_PREP_STEP`; malformed structured settings use
`INVALID_PREP_PIPELINE`, and missing columns/type mismatches use
`PREP_SCHEMA_MISMATCH`. No raw expression text is interpolated into SQL. The
ordinary Calculate expression language is unchanged. Switching editor modes
retains each mode's independent draft.

**Keep first/latest row per group** inserts two steps: rowNumber followed by an
EQUALS 1 filter. Its generated `__keep_row_number` column gains a suffix if needed
to avoid a case-insensitive collision. Configure the window's partition columns
and order (ascending for first, descending for latest, with tie-breakers); the
recipe intentionally starts without order and displays the named error until
configured. The number column remains in the output; a Select step can remove it.

**Deliberate difference from QuickSight — append schema leniency (#19).**
QuickSight's Append aligns columns by name and tolerates differing column
sequences and counts, filling missing columns with nulls and surfacing
informational messages on the Configure tab. OpenSight stays fail-closed
here: append requires identical column names and types (order aligned by
name), and any mismatch fails with `PREP_SCHEMA_MISMATCH`. Silent
null-filling hides data-quality problems, so strict validation is the
deliberate, documented choice; it will be revisited if user feedback asks
for leniency.

Join outputs use either nonempty `columns: [{column,name}]` aliases or a nonempty
`prefix`, which includes **all** right columns (including keys) in source order.
The prefix is literal: `prefix: "region_"` turns `manager` into `region_manager`.
There are no automatic suffixes or omitted columns. Duplicate/case-ambiguous
output names, names over 128 characters, and more than 256 combined columns fail
with `PREP_SCHEMA_MISMATCH`. Explicit aliases let users resolve collisions.
Repeated identical key pairs fail with `INVALID_PREP_PIPELINE`. Key mismatches
identify both names and types; INTEGER and DECIMAL require explicit conversion.
The editor shows these errors before Apply, alongside typed key choices and the
prospective right output names.

Prepared inputs resolve within the same owner and namespace. Direct inputs
expand the current saved definition as complete SQL relations;
preview limits and datetime serialization apply only to the requested output.
Each distinct dependency compiles once. Cycles fail with `INVALID_PREP_PIPELINE`;
more than 16 nested datasets or 500 expanded transformation steps fail with
`PREP_LIMIT_EXCEEDED`. Validation repeats on preview/save, including inside the
serialized metadata write. Deleting a dependency, losing a source, or changing a
dependency's schema cannot silently reuse old rows. The editor's Refresh sources
reloads source and saved-dataset metadata. Blaze inputs use their ready cached
snapshot and report its refresh time; unavailable snapshots never fall back to SQL.

Joins and appends require the same engine and configured connection. Cross-engine
federation is not implemented. Separately materialize PostgreSQL inputs into Blaze
before joining them with file/cached inputs in DuckDB. MySQL prep is explicitly
unsupported; the existing MySQL visual-query connector is unchanged. No prep operation opens an AWS service
or installs extensions. No new external dependency was added.

## Execution and previews

**Materialization contract (#15, implemented by #12): cross-source joins and
advanced prep steps — pivot, unpivot, append, aggregate — on the output path MUST
materialize through Blaze.** Single-source simple pipelines may keep compiling to live SQL. The rule
includes saved dependencies, so wrapping advanced preparation in another dataset
cannot bypass it. Distinct connected sources or cached dataset inputs count as
different sources; reusing one source or an earlier step alone does not. The output
path includes left-input ancestry and join right-step ancestry, recursively through
prepared dataset outputs. Advanced steps on other branches remain bounded draft
previews and do not publish saved output or force its materialization.

Saving a required pipeline, changing its dependencies, or loading older metadata
selects Blaze without executing a refresh. Query/output routes require a ready
snapshot. Selecting DIRECT QUERY fails with `BLAZE_MATERIALIZATION_REQUIRED` and
the execution panel explains why. Save, then **Refresh Blaze** to publish output.
Bounded draft previews below are available for editing; they do not publish a
saved dataset or fulfill the materialization requirement.

Blaze defaults to 100,000 output rows, 16 MiB accounted capacity per dataset,
64 MiB total cache/intake capacity, and 16,384 combined text characters per row.
Environment variables configure the limits. Oversize results fail with
`BLAZE_DATASET_TOO_LARGE`; capacity pressure evicts least-recently-read snapshots,
which report `BLAZE_EVICTED`. These are accounted storage limits, not process RSS
limits. See [Blaze bounds and capacity](blaze.md#bounds-and-capacity) for all
variables, accounting, execution overhead, and the eviction policy.

**Stored execution (computed tables, issue #280).** A dataset may instead use
`STORED` mode: **Publish** runs the pipeline once and writes the output as a
durable Parquet artifact (immutable generations in the tenant's dataset store;
the metadata record — columns, row count, bytes, SHA-256, refresh time, state —
lives with the saved dataset). A stored table survives restarts and is never
Blaze-evicted, and it works everywhere a dataset works: as a visual source, as
a pipeline input (including to other computed tables), and as a declared
notebook input. Reader dashboards keep following share-the-recipe (D-85); the
artifact is not a separate permission path. Before a publish or refresh runs,
the reserved output capacity (the Blaze per-dataset bound plus 1 MiB of Parquet
overhead) is checked against the tenant's storage quota; a publish that would
exceed it stops before running and reports by how much (`USAGE_LIMIT_EXCEEDED`).
**Refresh** re-runs the pipeline and swaps generations atomically — readers see
the old table or the new one, never a partial one. A failed refresh keeps the
last good table serving and records the state `refresh-failed` with the
pipeline's named error and its time. When an input dataset changes, the table
is labeled `stale`; its stored rows keep serving under that label. There is no
automatic or scheduled refresh in v1. Hosted publication stamps the stored-child
generations actually consumed under their read leases (#306). The metadata
transaction checks their definition versions, stored mode and generations before
committing the parent. A competing child refresh rejects publication with
`STORED_GENERATION_CHANGED`; the unpublished artifact is removed, its storage
reservation is released, and an existing parent keeps its last good rows with
`refresh-failed` status. Retry explicitly to consume the newer child generation.
Only stored artifacts actually read contribute generation IDs: execution stops
at a cached input, while the complete graph's definitions and source revisions
remain in the freshness stamp and policy checks.
The Data section's **Tables** surface
lists computed tables and input tables together, marked by kind, with rows,
size, last refreshed, and state; its empty state offers a single
**Create from a dataset** action. A published table offers **Download** of the
full stored table as CSV or XLSX, counted against the tenant's egress quota;
permission to download is permission to view the data (no separate switch),
and when the workspace disables downloads (`OPENSIGHT_DOWNLOADS_ENABLED=false`)
the API refuses with `DOWNLOADS_DISABLED` and the action is absent from the UI.

Previews transform the full source, then return `limit + 1` rows internally.
The API defaults to 100 displayed rows and accepts 1–500. Aggregate results are
never computed from a pre-limited sample. Returned order is unspecified.

Responses contain `columns`, `rows`, `through`, `limit`, `returnedRows`, `truncated`,
`totalRows`, `rowCountLowerBound`, and `dialect`. `totalRows` is exact only when the
bounded query exhausts the output. Otherwise it is null and the lower bound is
`limit + 1`. The UI labels this distinction. This bounds response rows, not source
scan cost; joins/aggregates can inspect all input rows. Each query has a ten-second
execution limit. DuckDB upload sessions also have their existing 256 MiB memory
limit and no external access. Postgres runs in a read-only transaction, UTC, with
a statement timeout and a five-second connection timeout. Driver errors are
redacted into `PREP_EXECUTION_FAILED`. Unsafe-size integer results retain text
precision; nonfinite/unsupported results fail.

The shared compiler is exposed from the query engine's browser entry point for
schema checks. The static demo only configures pipelines against labeled sales
and region sample schemas. It never fabricates preview rows. It disables server saves and shows
“Needs hosted API.” Native demo drafts persist locally; imported bundles remain in
memory until exported. The hosted UI automatically refreshes the selected preview
after a valid applied change and ignores stale asynchronous responses.

## Authenticated HTTP resources

Hosted routes require authentication and the `build` capability. The explicitly
enabled [local file workspace](local-data.md) also exposes these prep resources
to its single shared workspace, with expiring DuckDB uploads and no remote
bindings. In authenticated mode, datasets and upload sources are private to the
verified user and namespace. Reader access,
cross-user/namespace references, and caller-supplied authorization assertions are
rejected. Protected or unresolved sources fail closed with
`PREP_SECURITY_REJECTED`; prep does not strip or bypass dataset security rules.

| Method | Resource | Request / response |
| --- | --- | --- |
| GET | `/api/prep-sources` | Visible connector and owned prepared sources, columns, and availability. Prepared summaries add `ref: {dataset:id}` and `name`; unavailable dependencies add `errorCode`. No physical table or connection details. |
| GET | `/api/prep-datasets` | Owned dataset resources and persistence mode. |
| PUT | `/api/datasets/:id/prep` | `{name,pipeline}`; create (201) or replace (200) after full schema validation. Returns `{resource,persistence}`. |
| GET | `/api/datasets/:id/prep` | `{resource,persistence}`. |
| DELETE | `/api/datasets/:id/prep` | Deletes the owned pipeline metadata; returns `{deleted:true}`. |
| POST | `/api/datasets/:id/prep/preview` | `{pipeline?,through?,limit?}`. Omit pipeline to use the saved version. Omit through for final output; null selects input; a step ID selects that stage. Unsaved draft preview is supported when pipeline is supplied. |

IDs in these dataset routes use letters, digits, underscore, or hyphen, up to 128
characters. Request bodies use the API's existing 1 MiB limit. Unknown fields and
query parameters are rejected. Stores hold at most 100 datasets per owner and
1,000 overall. Common errors include `INVALID_PREP_PIPELINE`,
`UNSUPPORTED_PREP_STEP`, `PREP_SCHEMA_MISMATCH`, `PREP_SOURCE_NOT_FOUND`,
`PREP_NOT_FOUND`, and `PREP_LIMIT_EXCEEDED`; expression errors keep their existing
Phase 2c names and paths. Invalid writes leave the prior resource intact.

## Shared recipe templates (#160)

Choose **Promote recipe** on a saved, unchanged prep pipeline. Enter a template
name and **Save template draft**. This copies the step sequence, configurations,
step names, branches and output selection into a workspace asset. The original
recipe stays unchanged. Templates record the source recipe ID/version, named
owner, creator, and an immutable version/audit entry on propose, edit and publish.
No source credentials, connections or row data are copied.

The workflow uses the same draft → published pattern as governed metrics.
Editors propose from their own saved recipes, whose owner becomes the template
owner. Only that owner or a workspace administrator can publish. Before first
publication, drafts are visible only to the creator and approvers. Readers cannot
use the prep/template authoring surface. **Shared templates** lists visible assets,
labels drafts awaiting approval and names their owner. **Review** exposes every
step configuration, input slot, branch and selected output before publication.
After publication, an owner/admin edit creates a new draft while the last
published version remains available to other editors. The API exposes history
and export to editors of the template. Template definition editing is API-only in
this slice; the UI supports propose, review, publish and reuse.

Choose **Start from** a published template, enter a new dataset name, and bind
every input slot to an available source or prepared dataset owned by the creator.
The root input is `input`; distinct secondary sources use `input-1`, `input-2`,
and so on. Repeated source references share one slot; internal step references
stay internal. These slots contain no original source IDs. Existing step-kind
restrictions still apply (for example append takes a connected-source ID).
The complete copied pipeline is checked using the ordinary prep compiler and
source admission. Unknown fields, missing inputs, incompatible schemas and
inaccessible sources fail closed. No step is silently removed and no field is
automatically renamed. The new dataset is saved with copied, independently
editable steps. Later template edits/publications cannot mutate it; there is no
follow-latest binding. Blaze materialization rules remain unchanged.

| Method and resource | Behavior |
| --- | --- |
| `GET /api/v1/prep-templates` | Visible workspace templates, paged with `Limit`/`Cursor` |
| `POST /api/v1/prep-templates` | `{id,datasetId,name}` proposes from the caller's saved recipe |
| `GET /api/v1/prep-templates/:id` | Visible definition, owner, source provenance and permissions |
| `PUT /api/v1/prep-templates/:id` | `{definition:{name,pipeline}}` appends a draft; pipeline inputs must be slots |
| `POST /api/v1/prep-templates/:id/publish` | `{}` publishes the current draft |
| `GET /api/v1/prep-templates/:id/versions` | Complete definition history, paged |
| `GET /api/v1/prep-templates/:id/export` | Complete history, ownership, provenance and audit |
| `POST /api/v1/prep-templates/:id/datasets` | `{id,name,bindings:{input:sourceId,...}}` creates a new owned dataset from the last published version |

Edit, publish and dataset creation require `If-Match` with the template's current
asset version. Creation never overwrites an existing dataset. Missing bindings
return `TEMPLATE_INPUT_UNBOUND`; schema/source admission failures return
`TEMPLATE_BINDING_FAILED`. An unpublished template returns `TEMPLATE_NOT_PUBLISHED`.
Permission errors use `TEMPLATE_EDIT_FORBIDDEN`/`TEMPLATE_PUBLISH_FORBIDDEN`;
invisible drafts return `TEMPLATE_NOT_FOUND`. Template writes are versioned and
audited; unlike metric writes, these routes do not offer idempotency receipts.
Names are human-confirmed labels; stable template IDs identify assets.

Templates use the existing local asset overlay/security store or hosted metadata
store, including SQLite/Postgres kind-constraint upgrades. No new dependency,
configuration variable, service or network operation is introduced. Source recipe
provenance is historical, so deleting that recipe does not delete the independent
template. The static demo has no template store and explicitly requires a local
or hosted API; it never simulates promotion, approval or dataset creation.

## Host configuration and lifetime

`createApiServer({prepStorePath})` uses the existing atomic JSON store. Omit the
path for ephemeral library use. The CLI reads `OPENSIGHT_PREP_STORE`, defaulting to
`.opensight/prep.json`. One API process owns a store file; writes use restrictive
permissions and atomic rename. The API/UI identifies ephemeral persistence.

Uploads from issue #8 are immediately available through their existing private
DuckDB staging session. The prep API serializes execution with upload ingestion.
Upload tables disappear at restart. Pipeline metadata can survive restart, but
expired references fail explicitly until rebound. Blaze rows also disappear at
restart and must be refreshed; an in-process snapshot remains readable after its
upload source expires, with its original refresh time clearly labeled.

For Postgres, the authenticated host supplies `prepPostgresBindings`, each with
`namespaceId`, `userId`, `source`, and `config: {connectionEnv: 'ENV_VARIABLE_NAME'}`.
`source` has `id`, `connectorId: 'postgresql'`, `table`, optional `schema`, `columns`,
and a trusted `security` classification. These bindings are startup configuration,
not HTTP input. Connection strings come only from the named environment variable.
Combined sources must share that variable. Listing/validating metadata does not
establish a database connection. Library hosts configure authentication using the
existing `security` option; the basic CLI does not invent an authentication service.

Saving a pipeline persists metadata. A Blaze pipeline must be refreshed before
it can be reused as a cached prep input. The local workspace can open saved
prepared output in the analysis field wells and query it live. Hosted analysis publication remains separate integration work.
Imported prepared datasets are never substituted with untransformed local fixture
rows. The UI states this boundary. Preview and export are available as documented;
no deployed-server or measured visual-parity claim is made.

## Verification

Root `npm test` includes malformed model/bundle tests, actual DuckDB/Postgres
(PGlite) execution comparisons for every step kind, upload executor checks,
authenticated HTTP CRUD/persistence/security tests, bundle preservation, and UI
interaction/stale-response tests. Live Postgres remains the pre-existing optional
integration suite, including actual DuckDB-versus-live-Postgres branching
comparisons when `DATABASE_URL` is set (run with `TZ=UTC`). See
`issue-18-gap-notes.md` for branching verification and current counts,
`issue-17-gap-notes.md` for step naming checks, `issue-12-gap-notes.md` for Blaze verification, and
`issue-9-gap-notes.md` for the original prep build verification.

### Blaze execution (issue #12)

Saved datasets now have a host-side DIRECT QUERY/BLAZE switch, manual and interval
refresh, explicit cache status, and bounded output queries. A prepared input in
Blaze mode resolves to its cached rows with refresh-time provenance. Draft step
previews retain source-execution semantics and label cached dependencies. See
[Blaze prepared datasets](blaze.md) for routes, failure behavior and capacity.
