# Native SVG interaction review (#498)

The local Chromium comparison used the same two-series line chart, synthetic
monthly results and selection callbacks on both builds. Before #498 the
Native SVG choice delegated this interactive chart to Apache ECharts. The
new build drew it with [Native SVG](tenant-renderer.md#interactions-498).

![Before and after selecting April, hiding Orders and brushing from February through May](images/native-interactivity.png)

- Both April clicks selected April. The tooltips showed 46 orders and
  7 returns. The first native capture showed a tooltip covering the legend.
  Moving it below the controls kept both entries visible.
- Hiding Orders dimmed its legend entry and changed the value axis from
  0–50 to 0–7 in both builds. Restoring Orders brought back the original
  scale. Neither legend click sent a selection.
- Both drags sent one inclusive February–May range. ECharts uses a toolbox
  to enable brushing. Native SVG accepts a direct drag when the caller
  enables it and hides the tooltip during the gesture. Escape cleared the
  native brush without selecting the point under the pointer.

In a separate native embed check, clicking the April Returns point in East
sent April and East to the host. A shared pie legend hid and restored
February in both panels without sending a host event. At a chart width
of 360 pixels, arrow navigation skipped hidden February. A reverse drag
in the East panel of a horizontal bar chart selected February through May.

At 220 × 170 pixels the pie had too little room for the category list.
A compact legend now keeps all six entries reachable. Hiding January and
June, restoring June with Enter, then widening the chart and restoring
January sent no selection. On a forecast chart, the fitted April marker
sent no embed event and the actual April point sent one.

The rebuilt static demo still defaults to ECharts. At tolerance 16, the
region-weighted differences from the QuickSight references were 41.2% for
the classic editor, 33.9% for the new-look editor and 45.2% for Ask O,
unchanged at this precision from #497. Those measurements cover only the
default demo. The browser checks recorded no page errors or external
requests.
