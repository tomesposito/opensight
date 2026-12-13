/** The tested hosted-UI slice only; identifiers are literal and never URL-decoded. */
export function serverlessV1Methods(path: string): readonly string[] | undefined {
  const id = '[\\w-]';
  if (path === '/api/v1/workspace/action-history') return ['GET'];
  if (path === '/api/v1/bundle-imports' || path === '/api/v1/ai/ask') return ['POST'];
  if (/^\/api\/v1\/bundle-imports\/[A-Za-z0-9_-]{1,128}\/report$/.test(path)) return ['GET'];
  if (path === '/api/v1/metrics/promote-calc') return ['GET', 'PUT', 'POST'];
  if (path === '/api/v1/prep-templates') return ['GET', 'POST'];
  if (new RegExp(`^/api/v1/prep-templates/${id}{1,512}$`).test(path)) return ['GET', 'PUT'];
  if (new RegExp(`^/api/v1/prep-templates/${id}{1,512}/(?:publish|datasets)$`).test(path)) return ['POST'];
  if (new RegExp(`^/api/v1/prep-templates/${id}{1,512}/(?:versions|export)$`).test(path)) return ['GET'];
  if (new RegExp(`^/api/v1/metrics/${id}{1,512}/subscriptions$`).test(path)) return ['GET', 'POST'];
  if (new RegExp(`^/api/v1/metric-subscriptions/${id}{1,512}/preview$`).test(path)) return ['GET'];
  if (new RegExp(`^/api/v1/metric-subscriptions/${id}{1,512}$`).test(path)) return ['DELETE'];
  if (new RegExp(`^/api/v1/metric-unsubscribe/${id}{1,512}/${id}{1,512}/${id}{1,512}/[a-f0-9]{64}$`).test(path)) return ['GET', 'POST'];
  if (path === '/api/v1/datasets') return ['GET'];
  if (new RegExp(`^/api/v1/datasets/${id}{1,128}$`).test(path)) return ['GET', 'PUT', 'DELETE'];
  if (new RegExp(`^/api/v1/datasets/${id}{1,128}/(?:lineage|refresh-status)$`).test(path)) return ['GET'];
  if (new RegExp(`^/api/v1/datasets/${id}{1,128}/(?:query|refresh)$`).test(path)) return ['POST'];
  if (path === '/api/v1/metric-datasets') return ['GET'];
  if (path === '/api/v1/metrics') return ['GET', 'POST'];
  if (new RegExp(`^/api/v1/metrics/${id}{1,512}$`).test(path)) return ['GET', 'PUT'];
  if (new RegExp(`^/api/v1/metrics/${id}{1,512}/publish$`).test(path)) return ['POST'];
  if (new RegExp(`^/api/v1/(?:metrics/${id}{1,512}/(?:versions|export)|datasets/${id}{1,512}/metrics)$`).test(path)) return ['GET'];
  if (new RegExp(`^/api/v1/dashboards/${id}{1,512}/versions/[1-9][0-9]*/input-grants/(?:user|group)/${id}{1,512}$`).test(path)) return ['GET', 'PUT', 'DELETE'];
  if (path === '/api/v1/analyses') return ['GET', 'POST'];
  if (new RegExp(`^/api/v1/analyses/${id}{1,512}$`).test(path)) return ['GET', 'PUT', 'DELETE'];
  if (new RegExp(`^/api/v1/analyses/${id}{1,512}/publish$`).test(path)) return ['POST'];
  if (new RegExp(`^/api/v1/analyses/${id}{1,512}/sheets/${id}{1,512}/layouts$`).test(path)
    || new RegExp(`^/api/v1/analyses/${id}{1,512}/calculated-fields$`).test(path)) return ['PUT'];
  if (new RegExp(`^/api/v1/analyses/${id}{1,512}/(?:sheets/${id}{1,512}/visuals|filter-groups)$`).test(path)) return ['POST'];
  if (new RegExp(`^/api/v1/analyses/${id}{1,512}/(?:sheets/${id}{1,512}/visuals|filter-groups)/${id}{1,512}$`).test(path)) return ['PUT', 'DELETE'];
  if (new RegExp(`^/api/v1/(?:analyses|dashboards)/${id}{1,512}/shares/(?:user|group)/${id}{1,512}$`).test(path)) return ['GET', 'PUT', 'DELETE'];
  if (path === '/api/v1/dashboards' || new RegExp(`^/api/v1/dashboards/${id}{1,512}/versions$`).test(path)) return ['GET'];
  if (new RegExp(`^/api/v1/dashboards/${id}{1,512}(?:/versions/[1-9][0-9]*)?$`).test(path)) return ['GET', 'DELETE'];
  if (new RegExp(`^/api/v1/dashboards/${id}{1,512}/(?:question|exports|versions/[1-9][0-9]*/visuals/${id}{1,512}/query)$`).test(path)) return ['POST'];
  // Issue #462: folders, sources and asset-catalog routes join the durable
  // slice. Their handlers run on the same durable metadata/asset backends as
  // the authoring slice above (AssetRoutes with the durable receipt store,
  // hosted source discovery/retire), so the hosted MCP surface can serve the
  // full generated tool set instead of silently dropping these 17 tools.
  if (path === '/api/v1/sources') return ['GET'];
  if (new RegExp(`^/api/v1/sources/${id}{1,512}$`).test(path)) return ['GET', 'DELETE'];
  if (path === '/api/v1/folders') return ['GET'];
  if (new RegExp(`^/api/v1/folders/${id}{1,512}$`).test(path)) return ['GET', 'PUT', 'DELETE'];
  if (new RegExp(`^/api/v1/folders/${id}{1,512}/assets$`).test(path)) return ['GET'];
  if (new RegExp(`^/api/v1/folders/${id}{1,512}/permissions$`).test(path)) return ['GET', 'PUT'];
  if (path === '/api/v1/assets' || new RegExp(`^/api/v1/assets/(?:analyses|dashboards|datasets)$`).test(path)) return ['GET'];
  if (path === '/api/v1/assets/search') return ['POST'];
  if (new RegExp(`^/api/v1/assets/${id}{1,512}/${id}{1,512}/(?:move|copy)$`).test(path)) return ['POST'];
  return undefined;
}
