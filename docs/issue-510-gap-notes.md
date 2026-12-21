# Embed shell version pinning (#510)

The hosted API tests checked the version in both fixed and full-app HTML.
The offline demo has no session issuer. Its rebuilt HTML and both editor
screenshots matched the previous build byte for byte. The only difference
in the Ask O capture was the elapsed time for “revenue by region”.

The [reference comparison](parity-measurement.md) measured region-weighted
pixel differences of 41.2% for the classic editor, 33.8% for the new look
and 45.2% for Ask O. Chromium reported no page errors or HTTP requests.
