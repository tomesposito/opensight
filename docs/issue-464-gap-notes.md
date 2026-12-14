# Issue #464 — parallel reads under a monthly egress cap

The [egress meter](usage-metering.md) uses the existing `egressBytes` setting
and reservation table. No schema or configuration change is required.

## Admission and settlement

With 512 KiB available, eight concurrent reads can each reserve 64 KiB. A
ninth request gets 429 until capacity returns. If each response sends 100
bytes, the monthly total increases by 800 bytes and 523,488 bytes remain.
With only 100 bytes available, the first request still reserves all 100.

For a known-size download the server checks the exact size in place of the
request's own claim. The tests cover both the exact remaining allowance
and one byte over, including another live claim that later expires.

A missing row within the 15-minute lifetime means another instance already
finished the claim. After expiry the row may have been reclaimed, so a late
settlement records served bytes. The same instance still deduplicates the
handle. Duplicate settlement across instances after expiry can double-count
bytes, a window accepted because live responses finish well within 15 minutes.

## Static demo comparison

The rebuilt static demo produced byte-identical captures to #463 for both
editor views and Ask O. The region-weighted pixel differences from the
QuickSight references stayed at 41.2% for the classic editor, 33.9% for the
new look and 45.3% for the question view. The browser reported no page errors
or external requests. No new visual gap was observed.
