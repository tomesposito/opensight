# Native SVG visual review (#493)

The rebuilt static demo kept ECharts as its default. The classic editor,
new-look editor and Ask O result matched the #487 captures byte for byte.
At tolerance 16, the region-weighted pixel differences from the QuickSight
references remained 41.2%, 33.9% and 45.2%, respectively. These comparisons
cover the default renderer. The README tour was recaptured from the local demo.

In Chromium, a self-hosted administrator saved [Native SVG](tenant-renderer.md)
and reloaded the workspace. The settings page fit a 390-pixel viewport.
The sales dashboard fixture showed native bars, lines and pie slices alongside
the table and ECharts KPI. Resizing changed the SVG width, and the keyboard
tooltip showed East and closed on Escape.

A signed dashboard embed also drew the area and donut variants. A signed
single-visual embed drew the bar chart. The browser checks recorded no page
errors or external requests. Row selection still uses ECharts.
