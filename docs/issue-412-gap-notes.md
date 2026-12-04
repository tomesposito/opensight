# Issue #412 visual review

The rebuilt static demo and the pre-change demo produced byte-identical PNGs for
the classic editor, new-look editor and Ask O result. The classic editor was
captured after autosave settled in both builds. Against the existing QuickSight
reference set, the region-weighted pixel differences were 41.2%, 34.0% and
45.3% respectively at tolerance 16.

In the authenticated self-hosted settings page, the external preference became
savable after the synthetic administrator checked the license acknowledgement.
Reloading showed the saved choice, actor and UTC time. At 390 pixels wide the
page had no horizontal overflow. The hosted administrator saw the self-hosted
availability note. These browser checks reported zero page errors and zero
external requests.

The README tour was captured from the rebuilt local demo with the current
navigation adaptation of the project storyboard. It contains 30 frames at
960 × 600. The existing admin and analytics screenshots were refreshed from
local synthetic API fixtures.
