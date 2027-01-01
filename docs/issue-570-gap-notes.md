# Benchmark answer sources

In the hosted test, changing a verified answer from a sum to a maximum
between two identical questions originally gave one match out of two.
With the fix, both questions used the sum and passed. The next run used
the maximum for both questions. Neither run called the AI provider.

Benchmarks require the hosted API. The rebuilt offline demo was identical
to the previous build byte for byte. Chromium opened it from disk with
HTTP blocked and recorded no page errors or HTTP requests.

The [reference comparison](parity-measurement.md) measured region-weighted
pixel differences of 41.2% for the classic editor, 33.8% for the new look
and 45.2% for the AI Assistant answering “revenue by region”. These match
the [previous verified answer checks](issue-564-gap-notes.md) to one
decimal place.
