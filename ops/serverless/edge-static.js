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
  if (h.value === 'www.' + MARKETING_HOST) {
    if (/^\/(?:api|embed|marketing|\.well-known)(?:\/|$)/i.test(uri)) return denied;
    return { statusCode: 301, statusDescription: 'Moved Permanently',
      headers: { location: { value: 'https://' + MARKETING_HOST + uri }, 'cache-control': { value: 'no-store' } } };
  }
  if (h.value === MARKETING_HOST) {
    var page = /^\/(demo|pricing|signup|legal\/(?:terms|privacy)|alternatives\/(?:quicksight|tableau|power-bi)|vs\/(?:metabase|superset)|docs(?:\/(?:ask-o-benchmarks|connectors|embedding|embedding-sessions|getting-started|limits|migrating-from-quicksight|open-economics|permissions|query-watch|verified-answers))?)(\/|\/index\.html)?$/.exec(uri);
    if (page && !page[2]) return { statusCode: 308, statusDescription: 'Permanent Redirect',
      headers: { location: { value: uri + '/' }, 'cache-control': { value: 'no-store' } } };
    if (uri === '/' || uri === '/index.html') r.uri = '/marketing/index.html';
    else if (uri === '/robots.txt') r.uri = '/marketing/robots.txt';
    else if (uri === '/sitemap.xml') r.uri = '/marketing/sitemap.xml';
    else if (page) r.uri = '/marketing/' + page[1] + '/index.html';
    else if (uri === '/docs/docs.css' || uri === '/signup/signup.js' || uri === '/demo/app.js' || uri === '/assets/analytics.js') r.uri = '/marketing' + uri;
    else if (/^\/(?:styles\.css|app\.js|assets\/[A-Za-z0-9_-]+\.(?:png|jpg|svg|mp4|webm|gif))$/.test(uri)) r.uri = '/marketing' + uri;
    else {
      if (/^\/(?:marketing|api|embed|assets|\.well-known)(?:\/|$)|^\/(?:manifest\.json|opensight-embed[^/]*)$/i.test(uri)) return denied;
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
