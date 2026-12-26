# AI Assistant benchmarks (#520)

[Benchmarks](ask-o-benchmarks.md) use the hosted API. The static demo has
no new controls. Headless Chromium opened the rebuilt single-file demo
from disk with HTTP blocked. The three captures produced no page errors
or HTTP requests.

The [reference comparison](parity-measurement.md) measured region-weighted
pixel differences of 41.2% for the classic editor, 33.8% for the new look
and 45.2% for the AI Assistant answering “revenue by region”. All three
matched the [previous measurements](issue-518-gap-notes.md) to one decimal
place. These measurements cover the three views only.
