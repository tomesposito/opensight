---
{
  "title": "How do I test an embedded dashboard?",
  "summary": "Developers can mount a registered viewer’s dashboard in a local test page and check that it loads.",
  "audience": "Developers",
  "mode": "Local development",
  "prerequisites": "You need a local hosted API with embedding enabled, a dashboard, a permitted test user and a development token. Follow the [sandbox setup](/docs/embedding/#interactive-embed-sandbox-491) to allow the parent origin first. Keep production credentials on your server.",
  "keywords": "embed iframe sandbox developer registered viewer integration sdk dashboard test mount",
  "revision": "v1",
  "related": [
    "shared-dashboard",
    "build",
    "sign-in"
  ],
  "visibility": "public",
  "recovery": "If the frame won’t load, check that the parent and frame use separate origins, that the parent is allowed and that the viewer can read the dashboard. The public demo cannot issue a session."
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
Select **Registered** under **Mode**.

## Choose the dashboard
Enter the published **Dashboard ID**.

## Identify the viewer
Enter the test viewer’s **User ARN**.

## Mount the dashboard
Select **Mount**. Look for **ready** in the event log and check a value the viewer is allowed to see.

## End the test
Select **Destroy** to remove the frame.
