# Native SVG small multiples review (#495)

The local embed used the same synthetic monthly orders and returns for
both renderers. West has tens of orders and East has thousands. Each
[Native SVG](tenant-renderer.md) chart showed West first, then East, with
one legend. Independent scales made both ranges readable. Tick intervals,
plot margins and pie radii differ between renderers.

![ECharts and Native SVG showing horizontal bars, lines and areas for West and East](images/native-facets-bar-line-area.png)

## 100% stacked bars

The ECharts capture has an empty East plot. The compiler supplies both
series for East, including 80% orders and 20% returns in January. The
ECharts layout stacks the second panel above the first panel’s 100% total,
outside the visible range. Native SVG starts a separate stack at zero in
each panel and shows both shares. The ECharts path is unchanged.

![ECharts and Native SVG showing 100% stacked bars, combos and pies for West and East](images/native-facets-percent-combo-pie.png)

## Interaction and demo checks

In Chromium, moving between panels with the arrow keys and hovering
over January in East showed East’s values on all six charts. Escape
dismissed the tooltip. Panel text stayed inside its cell at 1300 and
390 pixels, and the narrow page had no horizontal overflow. No page
errors or external requests were recorded.

The rebuilt static demo still defaults to ECharts. At tolerance 16, the
region-weighted pixel differences from the QuickSight references were
41.2% for the classic editor, 33.9% for the new-look editor and 45.2% for
Ask O, unchanged at this precision from #494. These measurements cover
the default demo only.
