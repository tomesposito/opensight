# Incremental Blaze refresh visual review (#508)

In Chromium, the [local API and synthetic orders](images/blaze.png) showed
three inserts on the first refresh. The watermark matched the latest
`modified_at` value, which was in the second row. The next refresh reported
three unchanged rows. Reopening the dataset restored the settings and report.
The Refresh tab labeled the 15-minute schedule **Incremental refresh**.
Removing it kept the cached rows, key, watermark and change counts.

The execution controls fit on one row at 1440 pixels and wrapped without
horizontal scrolling at 390 pixels. Compared with the QuickSight data prep
reference, the Steps dock and dotted pipeline canvas remain in place.
Expanding Dataset execution uses more space above the canvas. The Refresh
tab keeps the reference's Schedules and History sections. OpenSight shows
the last successful change below the history table. Earlier runs, durations
and skipped rows remain unavailable.

In the rebuilt static demo, refresh stayed disabled and the incremental
settings were absent. The [README tour](images/opensight-tour.gif) uses
the offline dashboard, Ask O, date spine editor and connector picker.
Neither the local nor offline browser check reported page errors.

At a per-channel tolerance of 16, the parity harness measured region-weighted
differences of 41.2% for the classic editor, 33.9% for the new-look editor
reference and 45.2% for Ask O. These comparisons cover the existing demo
fixtures only. They do not measure the local Blaze controls.
