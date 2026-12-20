# Member activity visual review (#503)

In local Chromium, a workspace administrator invited a reader using the hosted
API, PostgreSQL and stub mail. The Users table showed the administrator’s
activity and **Never** for the reader. After the reader enrolled and signed
in, reopening the page showed both times. The updated README screenshot uses
synthetic accounts and omits the invitation link.

The desktop and mobile checks passed at 1440 and 390 pixels without horizontal
overflow. The first mobile capture split the Administrator label mid-word.
Restricting arbitrary word breaks to the name column kept the role on one line.

The rebuilt offline demo retains the chart layout and values in
`docs/images/sample-dashboard.png`. Compared with the QuickSight
`qs-autograph-empty.jpg` reference, the editor keeps the Data, Visuals and
sheet order. Existing differences include the offline notices and dotted
canvas. Visual fidelity was not measured. The README tour uses the offline
demo, which has no tenant member list.
