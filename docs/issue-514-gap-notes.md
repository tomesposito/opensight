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
