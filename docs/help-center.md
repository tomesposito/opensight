# Help Center and release notes

Use **Help** on the public site or **Account → Help Center** in the
standalone app. The app opens a new tab and sends no referrer, workspace ID,
search term or draft. Administrators can also open **Help with this page**
on **Users and invitations**. See [D-108](idd/D-108-help-center.md) and
[D-109](itd/D-109-help-delivery.md).

## Change a task

1. Update the article and captures in the same change as the workflow.
   Start with [the sample article](help/sample.md). The filename supplies
   the permanent slug. The JSON header records audience, mode, prerequisites,
   a one-sentence result, search terms, recovery, two or three related tasks
   and the behavior revision. Increment the revision when behavior changes.
   Keep the revision for a spelling correction.
2. Write one action under each second-level heading. Use one paragraph
   and an optional image on the next line. The renderer accepts bold text,
   inline code and explicitly permitted links. Keep the steps usable without
   images. Use the words on the screen. Leave out internal plans and issue IDs.
3. Repeat the task with a clean profile, the stated role and synthetic data.
   Keep clean originals, viewport, scenario and source revision in the private
   review archive. Exclude identifiers, credentials, personal details and
   setup codes. Compare the result with the intended release. Add only
   approved public PNGs under `site/assets/help-<id>.png`. Record their
   SHA-256 checksums in [images.json](help/images.json) after inspection.
   Apply highlights to the displayed image in CSS. Leave the original intact.
4. Register new public tasks and images in
   [the frontend inventory](../ops/serverless/frontend-policy.mjs). Add
   each task once to [the topic list](../site/help-topics.mjs). The index,
   articles and release notes use real links. Search filters the rendered
   links in memory. Help pages have no analytics initializer.
5. Run `node site/build-docs.mjs` when the shared footer or reference
   changes. Run `node site/build-help.mjs` for help changes. Review the
   generated HTML, sitemap and edge route diff. Run `node site/check.mjs`,
   the relevant persona journeys and the root test suite.

## Restricted guidance

Keep the content and reviewed captures in the API package. Both servers
check the administrator permission for each `GET /api/admin/help`. The
namespaced form must resolve to the caller’s namespace. Responses use
`Cache-Control: no-store`. The client requests the guide on expansion and
drops it on close or session change. Embedded users have no Help entry.
Test a reader, a different namespace and a signed-out request. Keep restricted
titles, images and search terms out of the public inventory and release notes.

## Verify a deployment

Prepare public changes as **New**, **Improved** or **Fixed**. Include a task
slug when a guide exists. Keep internal-only deployments in the private
operator record. Do not publish planned changes or assign a merge date.
To stage copy with a feature, append an object containing only
`"pending": true` and `"changes": [...]`. The help build validates this copy
and excludes it from public history. After verification, use the reviewed
copy in the new receipt entry. Leave existing entries intact for the
append-only check.

After the operator verifies the deployed revision and normal release checks,
review a JSON object with the same `source`, UTC `completed`, `revisions`
and `changes` fields as an entry in [releases.json](help/releases.json).
For a full release, run the following from the repository root with both
inputs outside the checkout.

```sh
node ops/serverless/help-receipt.mjs "$VERIFIED_CURRENT" "$REVIEWED_PUBLIC_CHANGES"
```

This offline check verifies a matching full-release source, completion time
and article revisions. It cannot attest a deployment. It returns the public
entry with a digest identifying the receipt. Never commit the input receipt.
For an independent site release, verify its own marketing source and completion
record separately. The application receipt cannot date that change.

Append the reviewed entry once. Bind only revisions whose behavior changed.
Rebuild and check the pages. Dates without a verified match remain pending.
For a signed site update, start from the deployed commit. Change only
`docs/help/releases.json`, the existing release notes page and affected
guide pages. CI checks the previous entries, the new entry's source and
the rendered pages. The operator still verifies the live predecessor and
the release receipt before promotion.
For restricted guides update the date on the server after verifying the
corresponding behavior. Keep empty groups and unverified changes off the page.

Promote the reviewed snapshot through signed delivery. Inventory, viewer,
CSP or API changes require a full release. Recheck the deployed sources and
both public hosts, viewer size and compute usage, reserved denials and the
role checks. If verification fails, keep the previous release. Roll back
the matching application, frontend inventory, functions and help snapshot
together.
