# AI Assistant visual checks (#556)

The rebuilt static demo showed the AI Assistant heading and Close control
on Home and in both Author themes. The panel was 400 px wide at 1440 × 1000
and fit the full width at 390 × 844. The migration guide also fit at 768 px.
The offline panel checks recorded no page errors or external requests.

The reference comparison used the existing regions and a pixel tolerance
of 16. Region-weighted differences were 41.2% for the classic editor,
33.9% for the new look and 45.2% for the question panel. These measurements
include differences in content and layout.

The homepage chapter label wraps onto two lines at 320 px. All six player
controls fit, and the page stayed within the viewport from 320 to 1440 px.
The refreshed tour uses the test provider and synthetic Orders data. The
recording uses the full-height total from the added sheet because the
proposal preview clips the KPI at narrower widths. The dashboard screenshot
uses a wider viewport for the same reason.

The generated embedding, embedded sessions and limits pages all displayed
the new name. See the [inventory](issue-556-kept-occurrences.md) for the
historical references and stable identifiers.
