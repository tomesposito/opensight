// CloudFront Functions viewer-request. Rewrites also isolate the cache key.
var APP_HOST = __OPENSIGHT_APP_HOST__;
var MARKETING_HOST = __OPENSIGHT_MARKETING_HOST__;
function handler(event) {
  var r = event.request, h = r.headers && r.headers.host;
  var denied = { statusCode: 404, statusDescription: 'Not Found', headers: { 'cache-control': { value: 'no-store' } } };
  if (!h || h.multiValue || (h.value !== APP_HOST && h.value !== MARKETING_HOST && h.value !== 'www.' + MARKETING_HOST)
      || (r.method !== 'GET' && r.method !== 'HEAD')) return denied;
  var uri = r.uri;
  // No decoded separators/dot paths or alternate forms of private prefixes.
  if (typeof uri !== 'string' || !/^\/[A-Za-z0-9_./-]*$/.test(uri) || uri.indexOf('//') !== -1
      || uri.split('/').some(function (p) { return p === '.' || p === '..'; })) return denied;
  if (h.value !== APP_HOST) {
    var page = /^\/(demo|pricing|signup|help(?:\/(?:releases|get-access|signup|first-login|sign-in|sample|connect-data|ask|build|shared-dashboard|embed|plans|manage-workspace|report-a-problem))?|legal\/(?:terms|privacy)|alternatives\/(?:quicksight|tableau|power-bi)|vs\/(?:metabase|superset)|docs(?:\/(?:ask-o-benchmarks|connectors|embedding|embedding-sessions|getting-started|limits|migrating-from-quicksight|open-economics|permissions|query-watch|verified-answers))?)(\/|\/index\.html)?$/.exec(uri);
    var target;
    if (uri === '/' || uri === '/index.html') target = '/index.html';
    else if (page) target = '/' + page[1] + '/index.html';
    else if (/^\/(?:robots\.txt|sitemap\.xml|docs\/docs\.css|help\/help\.(?:css|js)|signup\/signup\.js|demo\/app\.js|assets\/analytics\.js|styles\.css|app\.js|assets\/[A-Za-z0-9_-]+\.(?:png|jpg|svg|mp4|webm|gif))$/.test(uri)) target = uri;
    else if (/^\/(?:marketing|api|embed|assets|\.well-known)(?:\/|$)|^\/(?:manifest\.json|opensight-embed[^/]*)$/i.test(uri)) return denied;
    var alias = h.value !== MARKETING_HOST, slash = page && !page[2];
    if (alias || slash) return { statusCode: alias ? 301 : 308, statusDescription: alias ? 'Moved Permanently' : 'Permanent Redirect',
      headers: { location: { value: (alias ? 'https://' + MARKETING_HOST : '') + uri + (slash ? '/' : '') }, 'cache-control': { value: 'no-store' } } };
    if (target) r.uri = '/marketing' + target;
    else {
      denied.headers['content-type'] = { value: 'text/html; charset=utf-8' };
      denied.headers['x-content-type-options'] = { value: 'nosniff' };
      denied.headers['content-security-policy'] = { value: "default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'" };
      if (r.method === 'GET') denied.body = { encoding: 'text', data: __OPENSIGHT_NOT_FOUND__ };
      return denied;
    }
  } else {
    if (uri === '/') r.uri = '/index.html';
    else if (!/^\/(?:index\.html|opensight-embed(?:-preview|-session)?\.html|assets\/[A-Za-z0-9_.-]+)$/.test(uri)) return denied;
  }
  return r;
}
