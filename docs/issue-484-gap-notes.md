# Comparing Ask O results (#484)

Ask for a sum grouped by one non-date field, such as “sum revenue by region”.
**How far ahead?** subtracts the second member’s sum from the first. The
selectors default to the two largest sums in the returned rows. **View rows**
shows the grouped result. A reader with only one member sees a short note.

**Show the gap by month** uses the first date field in the vocabulary and the
answer’s measure and filters. For a Top N answer, the two selected members
stay fixed across months. The dashboard question endpoint rechecks access.
Ask O checks the executed metric version, both member totals and the signed
difference. A missing member, incomplete month or mismatch prompts a fresh
query. **Start over** clears the comparison and refreshes the grouped result
if the breakdown failed. Changing the question, steps, sheet or dashboard
controls clears the previous comparison. Follow-ups stay in memory.

## Verification

The [local hosted check](images/ask-o-managed.png) used the synthetic Orders
data and the test provider. East totaled 44,000 and West totaled 33,670.
The 12 monthly differences added up to +10,330, including −720 in March and
+2,740 in December. The breakdown used no additional AI credit. The
[standard interpreter](images/ask-o-credit-limit.png) also worked at zero
credits. Restricting the grant to East between queries suppressed the gap.
Starting over returned East alone.

The rebuilt offline demo showed East 500 and West 400. The monthly table fit
the Ask O panel at 320, 390 and 1,440 pixels wide. Both editor captures
matched the previous baseline byte for byte. Region-weighted pixel differences
against the QuickSight references were 41.2% for the classic editor, 33.9%
for the new look and 45.2% for Ask O. The follow-up controls now precede the
alternative interpretations. The browser checks recorded no page errors or
external requests.
