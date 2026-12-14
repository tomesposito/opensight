# Issue #465 — monthly query metering

The [billing guide](billing.md#query-metering-465) defines the hosted query
unit. Both runtimes now spend the last unit on an ordinary query at
23:59:59.999 UTC in the middle of the month. The regression tests check
recovery after midnight, rejection of a new operation, the operator's total
and a fresh allowance at the next UTC month boundary.

## Static demo and site comparison

The rebuilt static demo and the previous build produced byte-identical
captures of both editor views and Ask O. Region-weighted pixel differences
against the QuickSight references were 41.2% for the classic editor, 33.8%
for the new look and 44.2% for Ask O. No new visual gap appeared.

The pricing, signup and terms pages showed the new query and trial wording
without page-level horizontal overflow at 390 and 1280 pixels.
