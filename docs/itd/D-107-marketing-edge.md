# ITD D-107 — Canonical marketing host and missing pages

✅ Confirmed 2026-12-22. Related issues are #501, #500 and #488.

## CONTEXT

The marketing and application hosts share CloudFront. The viewer function
returns its own empty 404 before contacting the origin. The existing
certificate covers only the two current names. #477 changed both the
analytics initializer and the response policy.

## THE PROBLEM

Visitors using www cannot reach the site. A mistyped public page gives no
way back. The old inline initializer cannot run under the delivered policy.

## OPTIONS CONSIDERED

1. Add a redirect bucket and a distribution-wide custom error response.
2. Extend the existing host check and serve the reviewed error page directly
   from the marketing viewer function.

## REASONING

Option 2 keeps application errors separate and covers requests the viewer
rejects before origin selection. The release must check the generated
function size and that the response matches the signed page. A fixed
destination avoids accepting a redirect host from the request. Only the
public path travels to the canonical site. Query parameters are discarded.
Both hosts use the same classification before any redirect (#574). For a
known directory, add its missing slash in the www redirect itself.

## IMPLICATIONS

- Validate all certificate names before adding the alias. Publish DNS only
  after CloudFront is deployed. Preserve the old certificate for rollback.
- Keep error HTML script-free and uncached. Reserved application and private
  paths retain empty denials. Future edits to the error page need a full build.
- Preserve the approved pageview-only configuration, exact destinations and
  browser checks. Never grant general inline script permission.
- Use the verified release procedure, preserve the previous release and
  record both the public and application sources after promotion.
