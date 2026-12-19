# Native SVG forecasts and reference lines review (#496)

The local Chromium embed rendered the same synthetic order counts with
Apache ECharts and [Native SVG](tenant-renderer.md). Both charts showed
the six actuals, a dashed fit, a divider at June’s 44 orders and the
July–September forecast with a widening 90% prediction interval.

![ECharts and Native SVG side by side for a monthly forecast and regional reference lines](images/native-forecast-reference.png)

The native tooltip matched the compiler’s text for the fit and all three
future months. July showed 39.47 orders with bounds of 17.11–61.84.
The join showed only the actual value. The reference lines on the bar
chart matched in value, label and color, including the numeric label
for the unnamed line at 20. Native SVG places the labels inside the
plot. Tick spacing, plot margins, markers and legend placement differ.

The first capture hid the final month and a reference line crossed a bar
value on a narrow plot. After reserving space for the last date and
moving bar values clear of the lines, the 1300 and 390 pixel views both
showed September. Pointer and keyboard checks passed with no page errors,
horizontal overflow or external requests.

The rebuilt static demo still defaults to ECharts. At tolerance 16 the
region-weighted differences from the QuickSight references were 41.2%
for the classic editor, 33.9% for the new-look editor and 45.2% for Ask O,
unchanged at this precision from #495. These scores cover the default demo.
