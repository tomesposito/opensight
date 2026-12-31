---
{
  "title": "How do I test an embedded dashboard?",
  "summary": "Developers can mount a registered viewer’s dashboard in a local test page and check that it loads.",
  "audience": "Developers",
  "mode": "Local development",
  "prerequisites": "You need a local hosted API with embedding enabled, a dashboard, a permitted test user and a development token. Follow the [sandbox setup](/docs/embedding/#interactive-embed-sandbox-491) to allow the parent origin first. Keep production credentials on your server.",
  "keywords": "embed iframe sandbox developer registered viewer integration sdk dashboard test mount prepared dataset scheduled reports alerts workspace invitation email alias",
  "revision": "v3",
  "related": [
    "shared-dashboard",
    "build",
    "sign-in"
  ],
  "visibility": "public",
  "recovery": "If the frame won’t load, check that the parent and frame use separate origins, that the parent is allowed and that the viewer can read the dashboard. For a prepared dataset, check that the viewer can read every source used to prepare it. The public demo cannot issue a session."
}
---

## Start the development site
Run `npm run dev` in `packages/web` with your local hosted API already running.

## Open the sandbox
Open `/embed-sandbox.html` on the local site. Leave **API base URL** at the page origin.
![Session setup shows the separate API and frame origins, empty token and user fields, Registered mode and Mount.](sandbox.png)

## Set the frame origin
Enter your hosted API origin in **Allowed embed origin**. For the local setup this is `http://127.0.0.1:3000`.

## Use a test token
Enter only a development token in **API token** without the Bearer prefix. Never put a token in the page URL.

## Choose the session type
Select **Registered** under **Mode**. Dashboards built on prepared datasets require a registered viewer. Leave session tags out of these requests.

## Choose the dashboard
Enter the published **Dashboard ID**.

## Identify the viewer
Enter the test viewer’s **User ARN** for this workspace. If two products use the same OpenSight site, invite the viewer to each workspace with their main email address or another address they’ve confirmed. Once they accept, they can use one sign-in. Each workspace gives them its own **User ARN**, name and role.

## Mount the dashboard
Select **Mount**. Look for **ready** in the event log and check a value the viewer is allowed to see. The dashboard opens in the product’s workspace without a workspace picker.

## Compare the result
Open the same dashboard in OpenSight as the test viewer with the same filters. For a prepared dataset, the totals should match. Scheduled reports and alerts also use each recipient’s own access, so two people can see different totals.

## End the test
Select **Destroy** to remove the frame.
