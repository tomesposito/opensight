# Hosted routing checks (#573, #574)

The generated viewer, gateway adapter and hosted handler returned the
documented 409 responses for an authenticated administrator, with and
without a namespace prefix. The tests also cover missing authentication,
a different namespace, wrong methods, repeated parameters, out-of-range
values and conflicts between the raw and parsed query.

CloudFront ran 22 synthetic routing checks per viewer. The API viewer
used 9,474 bytes with the configured host and origin. Compute utilization
peaked at 38% on these checks and 55% on 12 additional large browser
header cases. The marketing viewer used 9,148 bytes with the packaged
404 page and peaked at 8%. All three temporary functions were removed
without serving live traffic.

For GET and HEAD, the alias redirected slashless pricing and limits pages
directly to their final URLs. Reserved paths returned empty 404s on both
hosts. These results describe the candidate functions. Production still
needs the signed site and application release.

The local discovery journey passed all 17 checks, including keyboard and
phone interactions. At 1440 × 1000, the rebuilt offline demo differed from
the previous release capture only at the AI Assistant button, where #556
changed the label from O to AI. The dashboard and navigation were unchanged.
This routing change adds no new editor controls or README capture changes.
