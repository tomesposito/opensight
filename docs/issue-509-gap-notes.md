# Dashboard XLSX export verification (#509)

The v1 API tests opened the downloaded workbook with SheetJS. Under the west
filter the single worksheet showed 40, matching the visual query. With both
the west filter and a scale of 3, the two worksheets showed a scaled total
of 60 and a regional amount of 20. Revoking a reader's input grant blocked
replay of the earlier workbook.

The rebuilt offline demo was byte-identical to the previous build. The
export runs on the API and adds no demo controls. In offline Chromium the
two editor captures and the Ask O result for “revenue by region” produced
no page errors or HTTP requests. At a per-channel tolerance of 16 the
parity harness measured region-weighted differences of 41.2% for the classic
editor, 70.5% for the dark editor against the new-look reference and 45.2%
for Ask O. These figures cover only the captured demo states.
