# Forecasting on line and area charts — issue #235

A line or area chart whose category field is a date dimension can carry a forecast:
a dashed continuation of each series, a shaded prediction interval, and a
thin divider at the last actual period. The configuration lives on the chart
(QuickSight `ForecastConfigurations` shape on import/export) and is edited in
the Properties panel's **Forecast** section, which appears only for line and
area charts with a date dimension. Periods forward (default 3), periods back —
which renders the model's fitted values over the trailing periods so a reader
can judge the fit — prediction interval (80/90/95%, default 95%), and
seasonality (Auto / None / Custom period) are the controls.

## Method

The forecast is classical statistics, not machine learning, and the product
says so: a "statistical forecast (exponential smoothing)". Per series, the
pure module `packages/web/src/forecast.ts` fits an exponential-smoothing
(ETS) candidate family — level-only, Holt trend, damped trend, and
Holt-Winters seasonal variants when a season length applies — by a bounded
deterministic search minimizing one-step-ahead error, and picks the winner
by corrected AIC. The prediction interval comes from the one-step residual
variance and widens with horizon through the model's state-space
psi-weights, at the configured level. The search's synchronous work is
bounded (issue #262): the seasonal state rotates through a ring buffer
(O(1) per observation), fitted values are retained only for each
candidate's winning grid point, and the grid carries a step budget
(`MAX_FORECAST_GRID_STEPS`, 5,000,000 fits × observations) — series too
long for the full grid step down to deterministic coarser grid tiers,
down to a single-point tier, instead of multiplying unbounded work
across measures and small-multiples panels. The bound is asserted, not
assumed (issue #298): a caller may pass a `ForecastWorkStats` object to
`computeForecast` and read back the tier selected, the filter runs and
steps performed, and the ring-buffer writes (exactly one per seasonal
step), and the tests pin those counts at the budget thresholds — a
regression to the unconditional full grid or the O(season-length)
rotation fails on counts, not on output shape. Auto seasonality proposes the period
from the grain (day → 7, month → 12, quarter → 4, year → none) and admits
seasonal models only with at least two full cycles of history. When every
actual is non-negative the interval's lower edge clamps at 0; imported
QuickSight `LowerBoundary`/`UpperBoundary` values clamp the forecast and its
interval. The computation runs in the web layer's chart compiler, so author
view, dashboards, small multiples, and PDF export all show the same result.

Area charts use the same forecast computation and overlay as line charts,
including one forecast per measure in each small-multiples panel. Actual
series keep their area fill; fitted and future forecast segments are unfilled
dashed lines, joined to the last actual point. Only the prediction-interval
band has a translucent fill. The category axis extends by the selected date
grain for future periods. Area forecasts import and export as
`ForecastConfigurations` on a `LineChartVisual` with `Type: AREA`; disabled
forecasts remain in the draft and are omitted from the exported definition,
just as on line charts.

## Minimums and render-time states

A forecast needs at least 4 data points. With fewer, the chart renders
actuals only with a quiet note under the chart; when a seasonal fit was
requested without two full cycles, a trend forecast still renders and the
note says the seasonal part was skipped. Both states are decided at render
time, so a dashboard whose data later shrinks degrades honestly. A stored
forecast on a chart whose category is not a date dimension is ignored with a
rendering warning and never breaks saving or viewing.

The [Insight visual's Forecast computation](insight-visual.md) also uses
`forecast.ts` to report the final projected value and prediction interval in a
narrative. It requires a date dimension and shows an unavailable sentence for
short histories or a zero forward horizon.

Native and hosted planning (`planVisual` / `planPreparedVisual`) accepts a
line or area chart's `ForecastConfigurations` after validating them against
the same contract as the compiler above; the plan carries the underlying
time-series aggregation and the overlay is computed at render time. The
secured planning path stays fail-closed where rendering only warns: a
forecast configuration on a non-line visual, a malformed configuration, or
a forecast whose chart has no date dimension is rejected with a named
error (#257).

Out of scope: anomaly detection, AI Assistant forecast phrasing, and forecasts on
other chart types.

The static demo has three date buckets, so enabling a forecast there shows
the minimum-history note. This capture shows the area chart's Forecast controls:

![Area chart Forecast controls and minimum-history note](images/forecast-area.png)

See [area parity verification and visual review](parity-forecast-area-gap-notes.md).
