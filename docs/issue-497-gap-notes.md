# Native SVG formatting review (#497)

The local Chromium embed rendered the same three synthetic visuals with
Apache ECharts and [Native SVG](tenant-renderer.md). The comparison checks
data, colors and text. Plot margins, marker shapes, legend positions and
tooltip placement differ.

![ECharts and Native SVG showing conditional bars, May order details and horizontal revenue bars with dollar ticks](images/native-formatting.png)

- Both renderers showed 27, 46, 35 and 16 orders. East turned green at 46
  and South turned red at 16. West and North kept the teal series color.
- Both tooltips showed May, 32 orders and an average order value of $83.25.
  Hiding the month field removed the repeated line and kept the title.
  Native pointer and arrow-key navigation showed the same text. Escape
  dismissed the tooltip.
- Both horizontal axes showed six ticks from $0.00 to $5,000.00 in $1,000.00
  steps at a viewport width of 1,300 pixels. The first native capture lost
  the $4,800.00 data label at the right edge. Moving it inside the bar kept
  it visible at both 1,300 and 390 pixels without moving the ticks.

An additional two-panel forecast check found that the ECharts formatter
looked up a global row for a future period in West and showed an April
value from East. With the forecast series mapped to their own panels,
both renderers showed 55 for West and 255 for East in June. Neither
showed a detailed tooltip for August, which has no actual row.

The captures had no page errors, external requests or horizontal page
overflow. The rebuilt static demo still defaults to ECharts. At tolerance
16, the region-weighted differences from the QuickSight references were
41.2% for the classic editor, 33.9% for the new-look editor and 45.2% for
Ask O, unchanged at this precision from #496. These scores cover only the
default demo.
