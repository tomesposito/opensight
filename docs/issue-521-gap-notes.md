# Verified answers in the AI Assistant (#521)

The [Verified answer label](verified-answers.md) appears on a checked API
response. The offline demo continues to use its built-in interpreter.
The answer panel test covers the label, owner and date, including their
removal after an edit. Existing README screenshots show answers without
verification, so their appearance is unchanged.

Headless Chromium opened the rebuilt single-file demo from disk with
HTTP blocked. The three captures produced no page errors or HTTP requests.
The [reference comparison](parity-measurement.md) measured region-weighted
pixel differences of 41.2% for the classic editor, 33.8% for the new look
and 45.2% for “revenue by region” in the AI Assistant. All three matched
the [previous comparison](issue-520-gap-notes.md) to one decimal place.

The README tour was recaptured from the rebuilt demo. The capture used the
current Data preparation and Data sources links in place of the old picker.
