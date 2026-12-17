# Per-embed appearance presets (#490)

An offline Chromium check mounted the same dashboard twice for one registered
reader using the built SDK, the H6 API and a synthetic SQLite fixture. The
first frame kept the tenant's default title, navy palette and notices. The
second requested the `Partner` preset and displayed the Atlas title and logo,
plum palette, compact layout and configured background color. Its favicon
link pointed to the session's selected asset. Refreshing the second mount
preserved the selection. Both frames showed the reader's total of 40.

The static demo has no H6 issuer. Its rebuilt HTML and the three
[reference captures](parity-measurement.md) matched the previous build byte
for byte. Region-weighted pixel differences against the QuickSight references
remained 41.2% for the classic editor, 33.9% for the new look and 45.2% for
Ask O.
