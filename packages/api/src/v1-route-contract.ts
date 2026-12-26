/** The tested durable (serverless) v1 slice; identifiers are literal and never URL-decoded.
 * Merged same-prefix patterns decide by segment count, never by suffix word
 * alone: suffix words (publish, assets, versions, query, …) are also valid
 * identifiers, so an id equal to a suffix word must keep the item methods. */
export function serverlessV1Methods(path: string): readonly string[] | undefined {
  const id = '[\\w-]';
  if (path === '/api/v1/workspace/action-history') return ['GET'];
  if (path === '/api/v1/bundle-imports' || path === '/api/v1/ai/ask') return ['POST'];
  if (/^\/api\/v1\/bundle-imports\/[A-Za-z0-9_-]{1,128}\/report$/.test(path)) return ['GET'];
  if (path === '/api/v1/metrics/promote-calc') return ['GET', 'PUT', 'POST'];
  if (path === '/api/v1/prep-templates') return ['GET', 'POST'];
  if (new RegExp(`^/api/v1/prep-templates/${id}{1,512}(?:/(?:publish|datasets|versions|export))?$`).test(path))
    return !path.split('/')[5] ? ['GET', 'PUT'] : /\/(?:publish|datasets)$/.test(path) ? ['POST'] : ['GET'];
  if (new RegExp(`^/api/v1/metric-subscriptions/${id}{1,512}(?:/preview)?$`).test(path))
    return !path.split('/')[5] ? ['DELETE'] : ['GET'];
  if (new RegExp(`^/api/v1/metric-unsubscribe/${id}{1,512}/${id}{1,512}/${id}{1,512}/[a-f0-9]{64}$`).test(path)) return ['GET', 'POST'];
  if (path === '/api/v1/datasets') return ['GET'];
  if (new RegExp(`^/api/v1/datasets/${id}{1,128}(?:/(?:lineage|refresh-status|query|refresh))?$`).test(path))
    return !path.split('/')[5] ? ['GET', 'PUT', 'DELETE'] : /\/(?:query|refresh)$/.test(path) ? ['POST'] : ['GET'];
  if (path === '/api/v1/metric-datasets') return ['GET'];
  if (path === '/api/v1/metrics') return ['GET', 'POST'];
  if (new RegExp(`^/api/v1/metrics/${id}{1,512}(?:/(?:publish|subscriptions|versions|export))?$`).test(path))
    return !path.split('/')[5] ? ['GET', 'PUT'] : /\/publish$/.test(path) ? ['POST']
      : /\/subscriptions$/.test(path) ? ['GET', 'POST'] : ['GET'];
  if (new RegExp(`^/api/v1/datasets/${id}{1,512}/(?:metrics|benchmark-runs)$`).test(path)) return ['GET'];
  if (new RegExp(`^/api/v1/datasets/${id}{1,512}/(?:benchmarks/${id}{1,512}/runs|(?:benchmarks|verified-answers)(?:/${id}{1,512})?)$`).test(path))
    return path.split('/').length === 7 ? ['GET', 'PUT', 'DELETE'] : ['GET', 'POST'];
  if (new RegExp(`^/api/v1/dashboards/${id}{1,512}/versions/[1-9][0-9]*/input-grants/(?:user|group)/${id}{1,512}$`).test(path)) return ['GET', 'PUT', 'DELETE'];
  if (path === '/api/v1/analyses') return ['GET', 'POST'];
  if (new RegExp(`^/api/v1/analyses/${id}{1,512}(?:/publish|/reopen)?$`).test(path))
    // The only suffixes are publish and reopen (#471); reopen alone ends in 'n'.
    return !path.split('/')[5] ? ['GET', 'PUT', 'DELETE'] : path.slice(-1) === 'n' ? ['GET'] : ['POST'];
  if (new RegExp(`^/api/v1/analyses/${id}{1,512}/(?:sheets/${id}{1,512}/layouts|calculated-fields)$`).test(path)) return ['PUT'];
  // The two collection paths have 6 and 8 segments, their item paths 7 and 9;
  // segment parity decides, because an analysis or sheet id can itself be
  // 'visuals' or 'filter-groups'.
  if (new RegExp(`^/api/v1/analyses/${id}{1,512}/(?:sheets/${id}{1,512}/visuals|filter-groups)(?:/${id}{1,512})?$`).test(path))
    return path.split('/').length % 2 === 0 ? ['POST'] : ['PUT', 'DELETE'];
  if (new RegExp(`^/api/v1/(?:analyses|dashboards)/${id}{1,512}/shares/(?:user|group)/${id}{1,512}$`).test(path)) return ['GET', 'PUT', 'DELETE'];
  if (path === '/api/v1/dashboards'
    || new RegExp(`^/api/v1/dashboards/${id}{1,512}(?:/(?:question|exports|versions(?:/[1-9][0-9]*(?:/visuals/${id}{1,512}/query)?)?))?$`).test(path))
    return path.split('/')[9] || (path.split('/')[5] && /\/(?:question|exports)$/.test(path)) ? ['POST']
      : !path.split('/')[4] || (path.split('/')[5] && !path.split('/')[6] && /\/versions$/.test(path)) ? ['GET'] : ['GET', 'DELETE'];
  // Issue #462: folders, sources and asset-catalog routes join the durable
  // slice. Their handlers run on the same durable metadata/asset backends as
  // the authoring slice above (AssetRoutes with the durable receipt store,
  // hosted source discovery/retire), so the hosted MCP surface can serve the
  // full generated tool set instead of silently dropping these 17 tools.
  if (path === '/api/v1/sources') return ['GET'];
  if (new RegExp(`^/api/v1/sources/${id}{1,512}$`).test(path)) return ['GET', 'DELETE'];
  if (path === '/api/v1/folders') return ['GET'];
  if (new RegExp(`^/api/v1/folders/${id}{1,512}(?:/(?:assets|permissions))?$`).test(path))
    return !path.split('/')[5] ? ['GET', 'PUT', 'DELETE'] : /\/assets$/.test(path) ? ['GET'] : ['GET', 'PUT'];
  if (/^\/api\/v1\/(?:assets|assets\/(?:analyses|dashboards|datasets))$/.test(path)) return ['GET'];
  if (path === '/api/v1/assets/search' || new RegExp(`^/api/v1/assets/${id}{1,512}/${id}{1,512}/(?:move|copy)$`).test(path)) return ['POST'];
  return undefined;
}

export function benchmarkPath(path: string) {
  const parts = path.split('/');
  if (parts[5] !== 'benchmarks' && parts[5] !== 'benchmark-runs') return undefined;
  const methods = serverlessV1Methods(path);
  if (!methods || parts[3] !== 'datasets') return undefined;
  return { datasetId: parts[4]!, setId: parts[6], runs: parts[5] === 'benchmark-runs' || parts[7] === 'runs', methods: [...methods] };
}

export function verifiedAnswerPath(path: string) {
  const parts = path.split('/');
  if (parts[3] !== 'datasets' || parts[5] !== 'verified-answers') return undefined;
  const methods = serverlessV1Methods(path);
  return methods && { datasetId: parts[4]!, answerId: parts[6], methods: [...methods] };
}
