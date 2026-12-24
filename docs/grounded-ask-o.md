# How the AI Assistant interprets questions and shows its work (#158)

## Contract and scope

This slice implements [issue #158](https://github.com/tomesposito/opensight/issues/158)
as scoped by the issue-158 build brief: defined-field grounding, metadata
synonyms, and visible, editable interpretation steps in the AI Assistant. The brief's
resolved decisions are the contract for this slice; `SOLUTION_DESIGN.md` is
unchanged. The issue body was read along with the available October 29 comment
(roadmap scheduling); the detailed scoping comment is supplied by the brief.

The brief reports a D-56 citation in that scoping comment. It does not check
out: [D-56](idd/D-56-asset-move-semantics.md) concerns asset move semantics,
not NLQ. There is no NLQ IDD in the repository. This slice proceeds on the
issue and the explicit scope/resolved decisions in the brief, without creating
an IDD or claiming that D-56 authorizes NLQ decisions.

The AI Assistant continues to use its bounded deterministic grammar. Unsupported
questions retain the existing named diagnostics and no interpretation; partial
matches retain `UNRECOGNIZED_WORDS` and name the unmatched terms. Grounding
never invents a field. Existing AI/local modes, alternatives, confidence and
honesty notices remain intact.

## Field vocabulary and grounding

`SchemaField` in `o-interpreter` and web `DataField` gain optional
`synonyms?: readonly string[]`. Declared synonyms are aliases; exact field names
win over aliases and alias matches retain the existing confidence penalty.
The interpreter's hardcoded revenue/sales alias is removed. Instead, the web's
`SALES_FIELDS` revenue field declares `synonyms: ['sales']`. `dataFields()` passes
metadata through from dataset columns; calculated fields have no synonyms
(`undefined`). Existing shortened field-name matching remains available.

Every `Interpretation` has required grounding:

```ts
grounding: {
  fieldsUsed: string[];
  synonymsMatched: { term: string; field: string }[];
  unmatchedTerms: string[];
}
```

`fieldsUsed` contains the measure, dimensions, then filter fields, deduplicated
in that order. Count-rows has a null measure and includes only its dimensions
and filters. `synonymsMatched` identifies matched metadata synonyms and the defined field
chosen by that interpretation, including ambiguous alternatives independently.
`unmatchedTerms` is the interpreter's existing unknown-token list. Interpretations
are constructed only in the existing results loop.

## Steps and description

The interpreter exports a pure `interpretationSteps(interpretation)` derivation
returning discriminated step objects with kinds `aggregation`, `measure`,
`group-by`, `filter`, `top-n`, `granularity`, and `visual`, carrying their current
values. Filters are individually inspectable/removable; grouping carries the
current dimension names. Granularity is present when the interpretation has
date grouping. No interpreter mutation API is added.

`describeInterpretation(...)` derives the existing explanation wording from
interpretation fields. The parser uses it too, retaining byte-identical wording
for unedited questions, including grouping-related chart overrides. The web
regenerates explanation and therefore the prepared visual's title after edits.

## Panel and edits

Below the explanation, show `Grounded in: …`, matched synonyms such as
`‘sales’ → revenue`, and unmatched terms when present. Render compact controls
inside the existing panel: aggregation and visual selects, dimension and filter
chips with remove buttons, Top N edit/clear, and a granularity select only while
a datetime dimension is present. The measure is an inspectable step.

Edits immutably produce an effective interpretation, regenerate its explanation
and current field grounding, and rerun the existing `prepareOVisual` memo and
query/preview flow. Both preview and `ADD TO ANALYSIS` use that prepared result.
Switching alternatives or asking a new question resets edits. No new query
engine, visual path, fonts, or floating UI is introduced.

Constraints:

- Aggregations are SUM, AVG, COUNT, MIN, MAX; a nonnumeric measure or count-rows
  permits only COUNT.
- Visual choices are bar, line, pie, table, kpi.
- Removing the last dimension also clears Top N, as required by the brief.
  The visual type remains the user's selection; a visual that still requires
  grouping reports `O_MISSING_DIMENSION` until the user chooses KPI.
  Granularity is cleared when its final datetime dimension is removed.
- Top N uses the existing integer range 1–10,000. Granularity choices are YEAR,
  QUARTER, MONTH, DAY and require a datetime dimension.
- Invalid edited states fail closed with named errors through the existing
  preparation/preview validation path; never silently discard requested semantics.
  Top N input outside its integer range is reported rather than silently ignored.

Preparation retains `O_UNKNOWN_FIELD` and `O_UNSUPPORTED_CALCULATION`. Because
edits can form combinations the parser does not produce, the same preparation
path also rejects invalid Top N (`O_INVALID_TOP_N`), missing grouping
(`O_MISSING_DIMENSION`) and incompatible aggregations, granularity or visual
groupings (`O_UNSUPPORTED_INTERPRETATION`). Multiple dimensions require a table;
a KPI requires no dimensions. These errors disable adding and replace the
previous preview. Confidence continues to describe the original grammar match
and is labeled accordingly after an edit.

## Non-goals and compatibility

No shared/semantic metric store (#157), writeback (#161), new grammar beyond
metadata matching/grounding, new query engine, or provider/LLM change. The API
generative route still reinterprets provider rewrites with the same interpreter.
It builds schema fields from dataset columns without synonym metadata and
continues to have no synonyms. `suggestCalculation` has separate sales/revenue
templates and is unchanged. No new dependencies or configuration are required.

## Verification

Interpreter tests cover field grounding, metadata synonyms, exact-name
precedence, unknown terms and diagnostics, count-rows, step values, and shared
description after edits. Web tests cover rendered grounding/unknown terms,
metadata propagation, aggregation edits changing executed fixture results,
filter removal, edited add-to-analysis validation, reset behavior and edit
constraints. Run the complete root `npm test`, reporting exact passed/failed/
skipped counts. Rebuild the static demo, compare screenshots with the reference
set, record findings in gap notes, and refresh affected README imagery and tour.
The static demo is not a deployed server; visual fidelity remains unmeasured.

## Dashboard generation and tile revision (#196)

In the analysis author, enable Generative mode to choose **Build a dashboard**.
One prompt produces up to eight questions over the authorized dataset. The
server validates every question against the post-CLS schema after provider I/O.
Duplicate questions are delivered once. Failed and credit-limited questions
remain visible with their diagnostic; no substitute data or question appears.

The proposed sheet occupies the canvas under a **Not saved yet** banner. Keep or
remove tiles, edit their steps locally, or re-ask one tile. A failed re-ask retains
the existing proposal. **Add as new sheet** is the default; **Add to current
sheet** explicitly appends below its existing layout. KPIs pack four across,
charts two across, and tables full width. Commit is one Undo command covering
all tiles, helper calculations and the new sheet. Discard leaves the draft intact.

Managed AI uses one credit per delivered tile at generation, up to eight.
Failed and credit-limited tiles cost zero; a fully failed plan costs zero.
The pre-check requires only one credit and the available balance funds valid
tiles in importance order. Removing tiles or discarding a proposal does not
refund credits. Re-ask and a delivered revision each use one credit. BYO has no
OpenSight credit charge. Provider tokens still count toward managed daily spend,
even when the result fails grammar validation.

## Build around a checked answer (#485)

A successful author answer offers **Build around this answer** — no second
prompt. The reviewed chart becomes the first tile of a staged proposal, reused
exactly as checked (grouping, aggregation, metric revision, filters, visual
choice), and complementary views are derived locally from its edited
interpretation: the same measure as an ungrouped total, a monthly trend over
the dataset's date field, and a breakdown by the first other categorical
field. Views the schema cannot support are omitted with a reason; a filter
that pins a proposed breakdown to one member is flagged before committing,
never silently dropped. Because the proposals are derived locally, the
maximum additional credit cost is 0 and is stated before anything is
committed. The staged sheet reuses the #196 preview, tile edits, discard and
single-Undo commit; discarding leaves the original answer untouched. Readers
never see the action.

Select a stamped AI Assistant tile in Ask mode to **Revise this tile**. A follow-up
produces a live preview, editable steps and a Was/Now description. **Replace**
changes the definition while preserving placement, subtitle, formatting,
palette, reference lines, tooltip settings and actions. Auto titles follow the
revision; custom titles stay. One Undo restores the previous tile exactly.
A stale governed-metric seed fails visibly without changing the tile.

New single-question additions, plan commits and replacements retain the final
edited interpretation and a canonical question in `AuthorVisual.o`. The stamp
survives save, bundle export/import and dataset remaps. Hand-built visuals and
AI Assistant visuals created before stamps existed cannot be revised conversationally:
reverse-mapping their richer definitions would guess at aggregation and filter
intent. The panel explains this and offers ordinary editing or a new question.

These controls are author-only and generative-only. Unconfigured/local
interpreter mode gains no dashboard templates or revision buttons. Published
readers keep single-question answers. Older servers without `/api/o/plan` or
`/api/o/revise` fail closed as not configured. Both routes use the same prompt
bounds, PII guards, authorization rechecks and CLS concealment as single answers;
a denied field and a nonexistent field yield identical failures.
