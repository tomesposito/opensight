# Error reporting UI review (#582)

## Hosted workspace

Chromium ran the production build against a local hosted API fixture with
synthetic data and no GitHub token. The [Account menu](images/report-account-clean.png)
and [preview](../site/assets/help-report-preview.png) appear in the
[reporting guide](help/report-a-problem.md). The preview fit at 1280 and
390 pixels wide. The displayed fields matched the submitted report. The
confirmation said the report was saved without a public filing.

The [admin setting](images/ai-provider-settings.png) persisted across reload.
With automatic reporting off, a missing dashboard still offered the manual
action on its error banner. Cancelling sent nothing. With reporting on,
the same load sent one automatic report without the dashboard ID. The
capture script recorded no external requests or browser errors.

## Rebuilt offline demo

Compared the Data page with `qs-2026/qs-data-landing.jpg`. Both have left
navigation and Datasets, Topics and Data sources tabs above search and a
table with name, owner, modification time and actions. The reference has
a banner and populated rows. The demo opens with an empty catalog,
additional data tabs and the OpenSight navy header. Account has no report
action. The reference has no equivalent reporting workflow to compare.

Regenerated the [README tour](images/opensight-tour.gif) using the local
adaptation of `readme-gif.mjs` with the current data source selector.
Visual fidelity was not measured.
