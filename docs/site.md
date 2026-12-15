# Marketing site (`site/`)

One-page marketing site for **getopensight.org** (issue #93). Plain static
HTML, CSS and JavaScript. The tour loads first-party assets on the existing
S3 and CloudFront setup. The page's existing analytics and explicit hosted
access submission are separate from the player.

## Page structure

1. The hero pairs a product tour with links to the live demo, hosted
   access and GitHub. The approved product identity is available under
   “About OpenSight and QuickSight compatibility.”
2. QuickSight alternative: the first H2 and comparison paragraph use Tom's
   exact wording approved on 2026-10-20 (#134).
3. The feature cards cover Ask O, governed metrics, data prep, embedding and Blaze.
4. Compatibility (supporting, not the lead): QuickSight-compatible as a proof
   point under the main vision.
5. Open source: Apache-2.0 (the repo's actual license — the issue text said
   "MIT", which was wrong), repo link, star CTA.
6. Getting started: clone/install/run, condensed from the README.
7. Footer: demo, GitHub, docs, discussion links and the October 2026 freshness
   line (#134).

## Discovery and sharing (#134)

`robots.txt` allows all crawlers, explicitly allows `meta-webindexer`, and
points at `https://getopensight.org/sitemap.xml`. The sitemap lists the
marketing page and the generated
[documentation pages](documentation-site.md) under `/docs/` (#185). It no
longer lists `/demo/` or the cross-host `https://app.getopensight.org/`:
both are app shells, not placement pages (#237). The demo artifact itself
serves `<meta name="robots" content="noindex, follow">`, injected by the
demo build (`packages/web/scripts/build-demo.mjs`) into the built file
only — the shared app shell source is unchanged, and the pages that link
to `/demo/` keep working as CTAs. Open Graph and
Twitter large-image cards reuse the page title and existing meta description
and name the absolute URL of `assets/og-image.jpg`. The head also carries a
canonical link to the homepage, the share image's true dimensions
(`og-image.jpg` is 2400x1260 on disk) and alt text, and a
`SoftwareApplication` JSON-LD block (free USD offer, Apache-2.0 license,
GitHub repo as `codeRepository`/`sameAs`) — all guarded by `check.mjs`
(#183). Whether the live share image serves correctly is a deploy/CDN check,
not something the repo can establish.

Run `node site/check.mjs` separately from root `npm test`: CI invokes the
checker, but the root suite does not. Checks are offline; external URL
inspection cannot establish live availability. The demo entry point remains
a deploy-time artifact. Publishing and hosted routing remain operator work.

Page titles and meta descriptions on the audited pages are the exact values
approved in #238, guarded verbatim by `check.mjs`. On the competitor pages
the title tag is search copy and no longer mirrors the H1. The generated
docs pages take theirs from `metaTitle` / `metaDescription` overrides in
`build-docs.mjs` where approved values exist, so their descriptions are
complete sentences rather than auto-truncated first-paragraph excerpts;
pages without an override still derive theirs from the source document.

## Positioning (Tom's direction, 2026-10-12, from issue #93)

Lead with the vision — a **powerful open-source BI tool** — not the
compatibility footnote. Market toward where the product is going: present the
vision confidently, lead with strengths, no caveat-led copy. This is emphasis,
not fabrication: never claim a feature that doesn't exist. Tom used the term
"quicksight compatible" himself for the supporting role, so the marketing site
may name QuickSight there. The repo's standing no-name rule still applies to
the product UI itself.

## Hero video

The silent 28-second loop follows the evaluator, reader and dashboard author
journeys (#93, #452). A sales lead checks the result of an everyday question.
An analyst uses the same orders to review and refine a draft.

| Start | Visitor action | Evidence on screen |
| --- | --- | --- |
| 0s | Ask which region led in revenue | Ask O returns a regional comparison. East leads at $44,000. |
| 6s | Check the answer | View data shows four totals. The grounding names revenue and region. |
| 11s | Request a sales overview | The proposal includes a total, a monthly trend and breakdowns by region and category. |
| 17s | Edit the draft | The author changes the category chart to a pie and adds the sheet. Monthly revenue peaks in December at $14,230. |

The recording uses the local J4 hosted test harness, a temporary PostgreSQL
schema, synthetic orders in USD and the test-only AI provider. It supplies
fixed interpretations to the real hosted routes. OpenSight runs the queries,
renders the charts, applies the edit and adds the sheet. The video labels
the simulation throughout. The edit uses close-ups of the captured controls,
cursor motion and chart reveals. Its timing describes the story and does
not measure provider latency. The offline demo has a different sample and
uses the built-in interpreter. Visitors can try “revenue by region” there.

`site/app.js` starts muted playback only while visible. Reduced motion and
Save-Data start on the still poster. Manual pauses persist across scrolling.
The player retains native controls if scripts are disabled. If neither source
plays, the poster and transcript remain. The downloadable GIF is never used
for automatic playback.

### Reproduce the tour

Use a Linux build with normal worker containment, Node 24+, the prerequisites
for [persona journeys](../packages/web/scripts/persona-journeys/README.md)
and an isolated localhost PostgreSQL database. Use the normal browser
environment variables `OPENSIGHT_CHROMIUM` and `OPENSIGHT_SCREENSHOT_TOOLS`.
For rendering use a Chromium browser with Helvetica Neue or Arial and a
local FFmpeg installation with H.264 and VP9 encoders. Rendering can run
separately with a copy of the shots directory. Run from the repository root.

```sh
npm ci
npm run build --workspace @opensight/api
export OPENSIGHT_TOUR="$PWD/.opensight/tour"
scripts=packages/web/scripts/marketing-tour
node "$scripts/capture.mjs"
node "$scripts/render.mjs" 0 2.9 4.9 6.7 9.8 13.9 16 18 19.6 21.9 23.8 25.2 27
```

Review the stills in `$OPENSIGHT_TOUR/review`. Check crops, pointer targets,
the AI label, chart text and the four totals. Coordinates in `scene.mjs`
refer to CSS pixels in the 3× captures. Adjust the crops when the product
layout or browser font metrics change. After reviewing the edit, encode the
1080p master and the smaller site assets.

```sh
node "$scripts/render.mjs"
sh "$scripts/encode.sh"
cp "$OPENSIGHT_TOUR"/assets/hero.mp4 "$OPENSIGHT_TOUR"/assets/hero.webm site/assets/
cp "$OPENSIGHT_TOUR"/assets/hero-poster.jpg "$OPENSIGHT_TOUR"/assets/opensight-tour.gif site/assets/
node "$scripts/check.mjs"
node site/check.mjs
```

For the separate 1080 × 1920 MP4, run
`node "$scripts/render.mjs" --portrait`. Use the same option with sample
times to review portrait frames. The portrait layout uses the original
captures, with the headline above the action. The homepage serves the
widescreen cut at every size and never downloads the portrait export.

The browser check exercises both formats, keyboard access, pausing,
fullscreen where available, mobile widths, motion settings, data saving,
blocked autoplay, failed media and the no-script fallback. The recording
and rendering tools are offline production tools. Only the four established
media paths enter the site package.

### Visual review notes

At 1440 × 950 the walkthrough and both main calls to action fit above the
fold. At 390 × 844 the video sits below the copy. The header uses one row
and the hosted access link remains in the hero. Checks from 320 to 1440
pixels found no horizontal overflow in Chromium. The rebuilt offline demo
matched the original demo screenshot at 1440 × 1000. The scope ends at the
working draft. Reopening and publishing generated visuals need separate
product verification before a tour can show them.

## `demo/` and the "Try the live demo" CTA

The CTA points at the relative path `demo/`, which is **populated at deploy
time, not committed**: the CI extension (below) builds the single-file offline
demo from source and copies it into the site artifact as `demo/index.html`.
The demo runs fully offline from one file (the same artifact the README tour
uses), so `getopensight.org/demo/` works with no backend.

## CI

`.github/workflows/ci.yml` gains a `site` job on master push: build the web
demo from source, copy `site/` + `demo/index.html` into a `site-dist/`
artifact, and validate the site with `site/check.mjs`. Deployment to
getopensight.org stays Tom's manual step — the workflow never touches
DNS/CloudFront. (Workflow files can't be published through the
public-scope Git Database API; the extension is committed on the branch and
handed to Tom for web-UI application — see the issue #93 thread.)

## Review gate (hard, from the issue)

Screenshots of every section and the hero video are posted in the OpenSight
side chat for Tom's review. Nothing deploys to getopensight.org and no
DNS/CloudFront change happens until he approves. Tom deploys.
