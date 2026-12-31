# Verified addresses and the workspace picker (#514)

The sign-in card was captured in local Chromium using the hosted SQLite
test fixture and stub mail. Signing in with a second address showed the
primary address and both of the member's active workspaces. Compared with
the #166 picker reference, the list now explains whose workspaces appear.
The card fit at 1280 and 390 pixels without horizontal scrolling.

The rebuilt offline demo has no hosted picker. Its sample dashboard retained
the layout and totals in `docs/images/sample-dashboard.png`. The editor
kept the Data, Visuals and sheet order of `qs-autograph-empty.jpg` and the
existing offline notices and dotted canvas. Visual fidelity was not measured.

## Slice 2 · Link another sign-in

In local Chromium, the hosted SQLite fixture and stub mail exercised the
Account menu and link dialog at 1280 and 390 pixels. Both widths fit the
form without horizontal scrolling. A rejected proof left the current
session open. A successful retry cleared the fields and showed the dated
link again after closing and reopening the dialog.

The control appears only inside the signed-in Account menu. The existing
help screenshots show sign-in, the picker and other screens with the menu
closed. None of those views changed, so no help captures needed replacing.

The rebuilt offline demo offered no link action. Compared with
`docs/images/sample-dashboard.png`, the sales overview retained its
two-column layout and the East revenue and discounted revenue values of
500 and 450. Compared with `qs-autograph-empty.jpg`, the editor kept the
Data, Visuals and sheet order, with the existing offline notices and
dotted canvas. Visual fidelity was not measured.

The refreshed README tour uses the rebuilt demo's synthetic sales data.
It shows the dashboard, a revenue question, data preparation and the
connector gallery. The hosted link dialog stays out of the offline tour.

During verification, a stopped schedule reproduced a failed link because
job history still referenced the local member. A workspace with a single
profile now keeps its membership in place. In a shared workspace, the
surviving profile receives stopped schedules, and previous runs and
deliveries keep their original local IDs. SQLite and local PostgreSQL 16
checks covered both cases. This change affects no screenshot surface.

## Slice 3 · Duplicate sign-ins and recovery

The hosted browser build used a local SQLite fixture with two sign-ins
at one address and stub mail. At 390 and 1280 pixels the duplicate message,
workspace ID field, password replacement and authenticator setup fit without
horizontal scrolling. The duplicate message showed no workspace names.
Providing the workspace ID opened the intended account. After an operator
merge, setup returned to sign-in and a fresh code opened the two-workspace
picker. The ordinary sign-in and picker captures in Help remain current.

The rebuilt offline demo retained the two-column sales layout from
`docs/images/sample-dashboard.png` and the East revenue and discounted
revenue figures of 500 and 450. Compared with `qs-autograph-empty.jpg`,
the editor kept the Data, Visuals and sheet order, the offline notices
and dotted canvas. Visual fidelity was not measured.

The README tour was recaptured with the local Playwright browser and
the current data preparation and data source routes. The dashboard,
question, transformation pipeline and connector gallery are offline
examples. Hosted credential screens stay out of the tour.

## Slice 4 · Registered viewers in two products

Local Chromium displayed the revised sign-in and embedding guides at
390 and 1280 pixels without horizontal scrolling. The existing screenshots
still show the same controls. This slice changes hosted access checks and
help copy only, so the README tour and feature screenshots remain current.

The rebuilt offline demo retained the two-column layout and all five
visuals in `docs/images/sample-dashboard.png`. East revenue was 500 and
discounted revenue was 450. Compared with `qs-autograph-empty.jpg`, the
editor retained the Data, Visuals and sheet order, with the existing
offline notice and dotted canvas. Visual fidelity was not measured.
