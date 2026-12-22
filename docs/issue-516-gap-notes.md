# Tenant templates (#516)

[Template cloning](tenant-template-clone.md) uses the hosted operator API.
The offline demo has no new controls. Its rebuilt single-file artifact
matched the previous build byte for byte. Headless Chromium opened it from
disk without page errors or HTTP requests.

The [reference comparison](parity-measurement.md) measured region-weighted
pixel differences of 41.2% for the classic editor, 33.8% for the new look
and 45.2% for Ask O with “revenue by region”. Each matched the
[previous comparison](issue-515-gap-notes.md) to one decimal place.
