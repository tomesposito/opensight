# Issue #414 gap notes

Shipped: external renderer loading (`packages/web/src/external-renderer.ts`),
per-visual ECharts fallback in the external adapter, and an authoring-only
renderer indicator on visual cards.

Not wired yet, deliberately: no admin UI or API field names a renderer source
(URL/path/integrity) yet — the tenant setting still records only the
`echarts`/`external` preference (#412). Until a deployment supplies a source
through the loader, an external preference renders with ECharts, which is
the specified fallback. Naming the source in the settings surface is a
follow-on slice.

Update (#467): because no source can be named yet, the settings form no
longer offers the external choice to a workspace that has not saved it. A
workspace with a saved external preference still sees it as its current
value, with its attestation, and can switch back to ECharts. The stored
preference, the API contract and the ECharts fallback are unchanged.

Exports, snapshots and scheduled deliveries intentionally keep rendering
with ECharts (D-104 Q7(a)); this is a recorded known difference, not a gap.
