# Verified answer placeholders (#564)

The API checks [verified answers](verified-answers.md) when people save
and use them. The offline demo uses the built-in interpreter and has no
verified answers. This change leaves the editor and README tour unchanged.

Headless Chromium opened the rebuilt demo from disk with HTTP blocked.
The three captures produced no page errors or HTTP requests. The
[reference comparison](parity-measurement.md) measured region-weighted
pixel differences of 41.2% for the classic editor, 33.8% for the new look
and 45.2% for the AI Assistant answering “revenue by region”. All three
matched the [previous measurements](issue-521-gap-notes.md) to one decimal
place.
