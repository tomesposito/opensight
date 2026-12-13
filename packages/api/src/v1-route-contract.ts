/** The tested durable (serverless) v1 slice; identifiers are literal and never URL-decoded. */
export function serverlessV1Methods(path: string): readonly string[] | undefined {
  const id = '[\\w-]';
  if (path === '/api/v1/workspace/action-history') return ['GET'];
  if (path === '/api/v1/bundle-imports' || path === '/api/v1/ai/ask') return ['POST'];
  if (/^\/api\/v1\/bundle-imports\/[A-Za-z0-9_-]{1,128}\/report$/.test(path)) return ['GET'];
  if (path === '/api/v1/metrics/promote-calc') return ['GET', 'PUT', 'POST'];
  if (path === '/api/v1/prep-templates') return ['GET', 'POST'];
  if (new RegExp(`^/api/v1/prep-templates/${id}{1,512}(?:/(?:publish|datasets|versions|export))?$`).test(path))
    return /\/(?:publish|datasets)$/.test(path) ? ['POST'] : /\/(?:versions|export)$/.test(path) ? ['GET'] : ['GET', 'PUT'];
  if (new RegExp(`^/api/v1/metric-subscriptions/${id}{1,512}(?:/preview)?$`).test(path))
    return /\/preview$/.test(path) ? ['GET'] : ['DELETE'];
  if (new RegExp(`^/api/v1/metric-unsubscribe/${id}{1,512}/${id}{1,512}/${id}{1,512}/[a-f0-9]{64}$`).test(path)) return ['GET', 'POST'];
  if (path === '/api/v1/datasets') return ['GET'];
  if (new RegExp(`^/api/v1/datasets/${id}{1,128}(?:/(?:lineage|refresh-status|query|refresh))?$`).test(path))
    return /\/(?:query|refresh)$/.test(path) ? ['POST'] : /\/(?:lineage|refresh-status)$/.test(path) ? ['GET'] : ['GET', 'PUT', 'DELETE'];
  if (path === '/api/v1/metric-datasets') return ['GET'];
  if (path === '/api/v1/metrics') return ['GET', 'POST'];
  if (new RegExp(`^/api/v1/metrics/${id}{1,512}(?:/(?:publish|subscriptions|versions|export))?$`).test(path))
    return /\/publish$/.test(path) ? ['POST'] : /\/subscriptions$/.test(path) ? ['GET', 'POST']
      : /\/(?:versions|export)$/.test(path) ? ['GET'] : ['GET', 'PUT'];
  if (new RegExp(`^/api/v1/datasets/${id}{1,512}/metrics$`).test(path)) return ['GET'];
  if (new RegExp(`^/api/v1/dashboards/${id}{1,512}/versions/[1-9][0-9]*/input-grants/(?:user|group)/${id}{1,512}$`).test(path)) return ['GET', 'PUT', 'DELETE'];
  if (path === '/api/v1/analyses') return ['GET', 'POST'];
  if (new RegExp(`^/api/v1/analyses/${id}{1,512}(?:/publish)?$`).test(path))
    return /\/publish$/.test(path) ? ['POST'] : ['GET', 'PUT', 'DELETE'];
  if (new RegExp(`^/api/v1/analyses/${id}{1,512}/(?:sheets/${id}{1,512}/layouts|calculated-fields)$`).test(path)) return ['PUT'];
  if (new RegExp(`^/api/v1/analyses/${id}{1,512}/(?:sheets/${id}{1,512}/visuals|filter-groups)(?:/${id}{1,512})?$`).test(path))
    return /\/(?:visuals|filter-groups)$/.test(path) ? ['POST'] : ['PUT', 'DELETE'];
  if (new RegExp(`^/api/v1/(?:analyses|dashboards)/${id}{1,512}/shares/(?:user|group)/${id}{1,512}$`).test(path)) return ['GET', 'PUT', 'DELETE'];
  if (path === '/api/v1/dashboards'
    || new RegExp(`^/api/v1/dashboards/${id}{1,512}(?:/(?:question|exports|versions(?:/[1-9][0-9]*(?:/visuals/${id}{1,512}/query)?)?))?$`).test(path))
    return /\/(?:question|exports|query)$/.test(path) ? ['POST']
      : path === '/api/v1/dashboards' || /\/versions$/.test(path) ? ['GET'] : ['GET', 'DELETE'];
  // Issue #462: folders, sources and asset-catalog routes join the durable
  // slice. Their handlers run on the same durable metadata/asset backends as
  // the authoring slice above (AssetRoutes with the durable receipt store,
  // hosted source discovery/retire), so the hosted MCP surface can serve the
  // full generated tool set instead of silently dropping these 17 tools.
  if (new RegExp(`^/api/v1/(?:sources|sources/${id}{1,512})$`).test(path))
    return /\/sources$/.test(path) ? ['GET'] : ['GET', 'DELETE'];
  if (path === '/api/v1/folders') return ['GET'];
  if (new RegExp(`^/api/v1/folders/${id}{1,512}(?:/(?:assets|permissions))?$`).test(path))
    return /\/assets$/.test(path) ? ['GET'] : /\/permissions$/.test(path) ? ['GET', 'PUT'] : ['GET', 'PUT', 'DELETE'];
  if (/^\/api\/v1\/(?:assets|assets\/(?:analyses|dashboards|datasets))$/.test(path)) return ['GET'];
  if (path === '/api/v1/assets/search' || new RegExp(`^/api/v1/assets/${id}{1,512}/${id}{1,512}/(?:move|copy)$`).test(path)) return ['POST'];
  return undefined;
}
