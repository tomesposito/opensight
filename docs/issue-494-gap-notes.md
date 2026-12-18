# Native SVG visual review (#494)

The rebuilt static demo kept ECharts as the default. The classic editor,
new-look editor and Ask O captures matched the #493 screenshots byte for
byte. At tolerance 16, the region-weighted pixel differences from the
QuickSight references remained 41.2%, 33.9% and 45.2% respectively.
These comparisons cover the default demo only.

A separate Chromium check loaded the rebuilt embed locally with synthetic
results for all 14 new [Native SVG chart kinds](tenant-renderer.md).
Each card used the native SVG surface. Right Arrow opened its tooltip and
Escape dismissed it. The 390-pixel viewport had no horizontal overflow.
The check recorded no page errors or external requests.

The first desktop capture showed the gauge stroke clipping at the top
of a wide card and radar points touching side labels. The revised layout
reserves the outer half of the gauge stroke and anchors radar labels away
from the spokes. Both fixes were checked in a second capture.
