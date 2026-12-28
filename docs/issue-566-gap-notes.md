# Membership reinstatement (#566)

The reinstatement check runs in the hosted API. The rebuilt static demo
matched the previous build byte for byte. Headless Chromium opened it
from disk and recorded no page errors or HTTP requests.

The [reference comparison](parity-measurement.md) measured region-weighted
pixel differences of 41.2% for the classic editor, 33.8% for the new look
and 45.2% for the AI Assistant answering “revenue by region”. All three
matched the [#565 results](issue-565-gap-notes.md) to one decimal place.
