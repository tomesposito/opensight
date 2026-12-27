# Stacked bars in small multiples (#565)

Headless Chromium opened the static demo from disk and stacked revenue
and profit by region in separate Hardware and Software panels. Before
the fix, the Software bars started at the Hardware totals of 230 for East
and 420 for West. In the rebuilt demo, both Software bars started at zero
and ended at 335 and 50 respectively. The Hardware totals stayed the same.
The results held for both vertical and horizontal bars.

The [reference comparison](parity-measurement.md) measured region-weighted
pixel differences of 41.2% for the classic editor, 33.8% for the new look
and 45.2% for the AI Assistant answering “revenue by region”. These matched
the [#564 measurements](issue-564-gap-notes.md) to one decimal place. The
captures recorded no page errors or HTTP requests.
