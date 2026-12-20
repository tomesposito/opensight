# Date spine and range join visual review (#507)

In the rebuilt offline demo, Chromium opened a regional sales example,
generated daily dates for 2024 and matched each date against the region’s
first and last sale. The [prep screenshot](images/data-prep.png) shows the
calendar as the left input and the earlier aggregate as the right input.
The [README tour](images/opensight-tour.gif) shows the date spine editor.

At 1280 and 390 pixels wide, both forms fit without horizontal page scrolling.
Reversed dates, incomplete bounds and a STRING bound for a DATETIME value
blocked Apply. Switching from neither bound to both updated the generated SQL.
Reopening the applied join retained the range and required no equality keys.
The static demo showed schema-only diagnostics. These checks produced no
page errors or external requests.

Compared with the QuickSight data preparation reference, the Steps dock,
dotted canvas, join picker and paired column lists remain in place. OpenSight
uses more vertical space for navigation and the dataset controls. The optional
range fields appear below the equality keys and stack on narrow screens.
The reference shows an equality join and has no equivalent calendar editor.

The local parity harness measured region-weighted differences of 41.2% for
the classic editor, 33.9% for the new-look editor reference and 45.2% for Ask O
at a per-channel tolerance of 16. These three comparisons cover the existing
editor and question fixtures only.
