import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { analyticsJs, analyticsTag, buildDocs, canonicalUrl, description, docsPath, escapeHtml, manifest, renderDocs, renderMarkdown, repoRoot, rewriteLink } from './build-docs.mjs';

test('docs headings, paragraphs and inline formatting preserve text and make unique anchors', () => {
  const result = renderMarkdown('# Hello & `world`\n\nA **bold** and *italic*\nparagraph with __strong__ and _emphasis_.\n\n## Repeat\n## Repeat\n## Repeat-1');
  assert.equal(result.title, 'Hello & world');
  assert.equal(result.summary, 'A bold and italic paragraph with strong and emphasis.');
  assert.equal(result.html, '<h1 id="hello--world">Hello &amp; <code>world</code></h1>\n<p>A <strong>bold</strong> and <em>italic</em>\nparagraph with <strong>strong</strong> and <em>emphasis</em>.</p>\n<h2 id="repeat">Repeat</h2>\n<h2 id="repeat-1">Repeat</h2>\n<h2 id="repeat-1-1">Repeat-1</h2>');
  assert.equal(renderMarkdown('ENV_VAR_NAME and \\*literal\\*').html, '<p>ENV_VAR_NAME and *literal*</p>');
  assert.equal(renderMarkdown('## C#\n\n## Closed ###').html, '<h2 id="c">C#</h2>\n<h2 id="closed">Closed</h2>');
});

test('docs lists support nesting, mixed markers, ordered starts and continued paragraphs', () => {
  const markdown = '3. First\n   continued\n   - Child\n     1. Grandchild\n   - Second child\n4. Next\n\nAfter.';
  assert.equal(renderMarkdown(markdown).html, '<ol start="3">\n<li>First\ncontinued\n<ul>\n<li>Child\n<ol>\n<li>Grandchild</li>\n</ol></li>\n<li>Second child</li>\n</ul></li>\n<li>Next</li>\n</ol>\n<p>After.</p>');
  assert.equal(renderMarkdown('- First\n\n  Second paragraph\n\n- Next').html,
    '<ul>\n<li><p>First</p>\n<p>Second paragraph</p></li>\n<li><p>Next</p></li>\n</ul>');
  assert.equal(renderMarkdown('- One\n+ Two\n* Three').html, '<ul>\n<li>One</li>\n<li>Two</li>\n<li>Three</li>\n</ul>');
});

test('docs fenced and inline code are escaped, literal and independent of Markdown', () => {
  const result = renderMarkdown('```html\n<script>"&"</script>\n**literal**\n```\n\nUse `` `x` < y ``.');
  assert.equal(result.html, '<pre><code class="language-html">&lt;script&gt;&quot;&amp;&quot;&lt;/script&gt;\n**literal**\n</code></pre>\n<p>Use <code>`x` &lt; y</code>.</p>');
  assert.match(renderMarkdown('- Example\n  ~~~sh\n  echo ok\n  ~~~').html, /<li>Example\n<pre><code class="language-sh">echo ok\n<\/code><\/pre><\/li>/);
  assert.throws(() => renderMarkdown('```\nunfinished'), /Unclosed/);
});

test('docs tables preserve inline code pipes, escaped pipes, alignment and empty cells', () => {
  const result = renderMarkdown('| Name | Value |\n| :--- | ---: |\n| **Flag** | `a|b` |\n| A\\|B | <x> |\n| Empty | |');
  assert.match(result.html, /<thead><tr><th scope="col" class="align-left">Name<\/th><th scope="col" class="align-right">Value<\/th><\/tr><\/thead>/);
  assert.match(result.html, /<td class="align-left"><strong>Flag<\/strong><\/td><td class="align-right"><code>a\|b<\/code><\/td>/);
  assert.match(result.html, /A\|B<\/td><td class="align-right">&lt;x&gt;<\/td>/);
  assert.match(result.html, /Empty<\/td><td class="align-right"><\/td>/);
  assert.match(renderMarkdown('A | B\n--- | :---:\nx | y').html, /class="align-center">y<\/td>/);
});

test('docs blockquotes and horizontal rules keep their block structure', () => {
  assert.equal(renderMarkdown('> A **note**.\n>\n> - One\n> - Two\n\n---\n\nAfter').html,
    '<blockquote>\n<p>A <strong>note</strong>.</p>\n<ul>\n<li>One</li>\n<li>Two</li>\n</ul>\n</blockquote>\n<hr>\n<p>After</p>');
  for (const rule of ['***', '* * *', '___']) assert.equal(renderMarkdown(rule).html, '<hr>');
});

test('docs links rewrite manifest and repository targets while preserving anchors and HTTP URLs', () => {
  const cases = [
    ['embed-sessions.md#issuance-contracts', '/docs/embedding-sessions/#issuance-contracts'],
    ['./permissions.md', '/docs/permissions/'],
    ['../docs/connector-gallery.md', '/docs/connectors/'],
    ['../README.md#run-it', 'https://github.com/tomesposito/opensight/blob/master/README.md#run-it'],
    ['security-namespaces.md#row-policies', 'https://github.com/tomesposito/opensight/blob/master/docs/security-namespaces.md#row-policies'],
    ['../packages/api/src/server.ts', 'https://github.com/tomesposito/opensight/blob/master/packages/api/src/server.ts'],
    ['/docs/first-run.md', '/docs/getting-started/'],
    ['/pricing/', '/pricing/'],
    ['/alternatives/quicksight/', '/alternatives/quicksight/'],
    ['#configuration', '#configuration'],
    ['https://example.com/a_(b)?x=1&y=2#part', 'https://example.com/a_(b)?x=1&y=2#part'],
    ['http://127.0.0.1:5173', 'http://127.0.0.1:5173'],
  ];
  for (const [href, expected] of cases) assert.equal(rewriteLink(href, 'docs/embedding-config.md'), expected);
  assert.equal(renderMarkdown('[**Next**](embed-sessions.md#data-and-authoring-authorization)').html,
    '<p><a href="/docs/embedding-sessions/#data-and-authoring-authorization"><strong>Next</strong></a></p>');
  assert.match(renderMarkdown('[External](https://example.com/a_(b)?x=1&y=2)').html, /href="https:\/\/example.com\/a_\(b\)\?x=1&amp;y=2"/);
});

test('docs HTML and attribute injection is escaped and active URL schemes are rejected', () => {
  const result = renderMarkdown('# <img src=x onerror="alert(1)">\n\n<script>alert(1)</script> & \'quotes\'\n\n[x](https://example.com/"onclick="x)');
  assert.ok(!result.html.includes('<script>') && !result.html.includes('<img'));
  assert.match(result.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; &#39;quotes&#39;/);
  assert.match(result.html, /href="https:\/\/example.com\/&quot;onclick=&quot;x"/);
  for (const href of ['javascript:alert(1)', 'data:text/html,x', '//example.com/x', '../../outside.md']) {
    assert.throws(() => rewriteLink(href, 'docs/first-run.md'), /Unsupported|escapes repository/);
  }
});

test('docs descriptions use plain first paragraphs and truncate at a word boundary', () => {
  const summary = renderMarkdown('# Title\n\nA [link](first-run.md) and **bold** with `code`.\n\nLater paragraph.').summary;
  assert.equal(summary, 'A link and bold with code.');
  assert.equal(description(summary), summary);
  const long = 'A reasonably long description with several words. '.repeat(6);
  const shortened = description(long);
  assert.ok(shortened.length <= 160 && shortened.endsWith('…'));
  assert.ok(long.startsWith(shortened.slice(0, -1) + ' '));
});

test('docs meta overrides carry the exact approved titles and descriptions (issue #238)', () => {
  const pages = renderDocs();
  const metaOf = path => {
    const page = pages.get(path);
    return {
      title: page.match(/<title>([^<]+)<\/title>/)?.[1],
      description: page.match(/<meta name="description" content="([^"]*)">/)?.[1],
    };
  };
  assert.deepEqual(metaOf('site/docs/index.html'), {
    title: 'Documentation — OpenSight docs',
    description: 'Install and run OpenSight, connect data, configure embedding, and understand permissions and row-level security. Plus getting started and migration guides.',
  });
  assert.deepEqual(metaOf('site/docs/open-economics/index.html'), {
    title: 'Open economics: features never paywalled — OpenSight docs',
    description: 'OpenSight is Apache-2.0. The hosted service charges for running it, not unlocking it: SSO, row-level security and core governance are never paywalled.',
  });
  assert.deepEqual(metaOf('site/docs/permissions/index.html'), {
    title: 'Permissions and row-level security — OpenSight docs',
    description: 'Access to an OpenSight analysis or dashboard and access to its data are separate permissions. Sharing a definition lets someone open the asset, not the data.',
  });
  assert.deepEqual(metaOf('site/docs/migrating-from-quicksight/index.html'), {
    title: 'Moving from QuickSight to OpenSight — OpenSight docs',
    description: 'A QuickSight bundle carries four kinds of thing: analyses, dashboards, datasets and data sources. OpenSight imports the bundle file directly. Here is the move.',
  });
  // The #238 pages no longer carry an auto-truncated excerpt description.
  for (const path of ['site/docs/index.html', 'site/docs/open-economics/index.html',
    'site/docs/permissions/index.html', 'site/docs/migrating-from-quicksight/index.html']) {
    assert.ok(!metaOf(path).description?.endsWith('…'), `${path}: description must not end mid-sentence`);
  }
});

test('docs pages carry the full OG/Twitter social block with the shared image (issue #239)', () => {
  const pages = renderDocs();
  const shareImage = 'https://getopensight.org/assets/og-image.jpg';
  for (const [path, page] of pages) {
    const slug = path === 'site/docs/index.html' ? '' : path.split('/').at(-2);
    const title = page.match(/<title>([^<]+)<\/title>/)?.[1];
    const description = page.match(/<meta name="description" content="([^"]*)">/)?.[1];
    for (const tag of [
      `<meta property="og:title" content="${title}">`,
      `<meta property="og:description" content="${description}">`,
      '<meta property="og:type" content="website">',
      `<meta property="og:url" content="${canonicalUrl(slug)}">`,
      `<meta property="og:image" content="${shareImage}">`,
      '<meta name="twitter:card" content="summary_large_image">',
      `<meta name="twitter:title" content="${title}">`,
      `<meta name="twitter:description" content="${description}">`,
      `<meta name="twitter:image" content="${shareImage}">`,
      '<meta property="og:image:width" content="2400">',
      '<meta property="og:image:height" content="1260">',
      `<meta property="og:image:alt" content="${title}">`,
    ]) assert.ok(page.includes(tag), `${path}: missing social tag: ${tag}`);
  }
});

test('docs current sources render complete HTML5 pages and an index with all titles and summaries', () => {
  const pages = renderDocs();
  assert.equal(pages.size, manifest.length + 1);
  const index = pages.get('site/docs/index.html');
  assert.ok(index.includes('<script src="../assets/analytics.js" async></script>'));
  for (const entry of manifest) {
    const page = pages.get(`site/docs/${entry.slug}/index.html`);
    const doc = renderMarkdown(readFileSync(resolve(repoRoot, entry.source), 'utf8'), entry.source);
    assert.ok(page.startsWith('<!DOCTYPE html>\n<html lang="en">'));
    assert.ok(page.includes(`<link rel="canonical" href="${canonicalUrl(entry.slug)}">`));
    assert.match(page, /<link rel="stylesheet" href="\.\.\/docs.css">/);
    assert.match(page, /<article>[\s\S]*<\/article>/);
    assert.match(page, /<footer class="footer">/);
    // The analytics snippet (issue #442) is the one script a docs page may
    // carry; the rendered article and everything else stays script-free.
    const tag = analyticsTag(docsPath(entry.slug));
    assert.ok(page.includes(tag));
    assert.ok(!/<script\b|<meta[^>]*noindex/i.test(page.replace(tag, '')));
    assert.ok(index.includes(escapeHtml(doc.summary)));
    assert.ok(index.includes(`<h2><a href="/docs/${entry.slug}/">${escapeHtml(doc.title)}</a></h2>`));
    assert.ok(page.includes(`<title>${escapeHtml(entry.metaTitle ?? doc.title)} — OpenSight docs</title>`));
    for (const other of manifest) assert.ok(page.includes(`href="/docs/${other.slug}/"`));
    for (const [, id] of doc.html.matchAll(/href="#([^"]+)"/g)) {
      assert.ok(doc.html.includes(`id="${id}"`), `${entry.source} links to missing section #${id}`);
    }
  }
  assert.match(index, /href="docs.css"/);
  // Actual sources contain multiline inline-code spans as well as numbered setup steps.
  assert.match(pages.get('site/docs/getting-started/index.html'), /<ol>/);
  assert.match(pages.get('site/docs/embedding-sessions/index.html'), /<table>/);
});

test('#517 embedded session history keeps developer event names out of the help article', () => {
  const page = renderDocs().get('site/docs/embedding-sessions/index.html');
  assert.match(page, /workspace’s action history/);
  assert.match(page, /records an expired session/);
  assert.doesNotMatch(page, /embed\.session\.|repo-only/);
  assert.throws(() => renderMarkdown('<!-- repo-only -->\nUnfinished'), /Unclosed repo-only block/);
});

test('#518 the query watch help article explains access, trends and limited history', () => {
  const pages = renderDocs(), page = pages.get('site/docs/query-watch/index.html');
  assert.match(pages.get('site/docs/index.html'), /href="\/docs\/query-watch\/"/);
  assert.match(page, /GET \/api\/admin\/query-watch\?windowHours=168&amp;limit=5/);
  assert.match(page, /workspace administrator/);
  assert.match(page, /average run time between the first and second halves/);
  assert.match(page, /in memory for up to 2,000/);
  assert.match(page, /Restarting the process clears its history/);
  assert.doesNotMatch(page, /\bH4\b|D-106|#518/);
});

test('docs generation is byte-identical on repeat runs and reacts to source edits', t => {
  const root = mkdtempSync(join(tmpdir(), 'opensight-docs-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'site'), { recursive: true });
  mkdirSync(join(root, 'docs'));
  cpSync(resolve(repoRoot, 'site/index.html'), join(root, 'site/index.html'));
  for (const { source } of manifest) cpSync(resolve(repoRoot, source), join(root, source));
  assert.equal(buildDocs(root), manifest.length + 1);
  const initializer = join(root, 'site/assets/analytics.js');
  assert.equal(readFileSync(initializer, 'utf8'), analyticsJs);
  writeFileSync(initializer, 'stale');
  const first = new Map([...renderDocs(root)].map(([path]) => [path, readFileSync(join(root, path), 'utf8')]));
  assert.equal(buildDocs(root), manifest.length + 1);
  assert.equal(readFileSync(initializer, 'utf8'), analyticsJs);
  for (const [path, expected] of first) assert.equal(readFileSync(join(root, path), 'utf8'), expected);
  writeFileSync(join(root, 'docs/permissions.md'), '# Changed title\n\nChanged first paragraph.\n');
  buildDocs(root);
  assert.match(readFileSync(join(root, 'site/docs/permissions/index.html'), 'utf8'), /<title>Changed title — OpenSight docs<\/title>/);
  assert.match(readFileSync(join(root, 'site/docs/index.html'), 'utf8'), /Changed first paragraph/);
});

test('docs committed HTML exactly matches fresh rendering of current sources and site chrome', () => {
  const pages = renderDocs();
  for (const [path, expected] of pages) {
    assert.equal(readFileSync(resolve(repoRoot, path), 'utf8'), expected, `${path} is stale; run node site/build-docs.mjs`);
  }
  const committed = readdirSync(resolve(repoRoot, 'site/docs'), { recursive: true })
    .filter(path => path.endsWith('.html')).map(path => `site/docs/${path}`).sort();
  assert.deepEqual(committed, [...pages.keys()].sort(), 'Remove obsolete generated pages when changing the manifest');
});

test('site integrity checks catch missing docs, sitemap/canonical drift and external assets', t => {
  const root = mkdtempSync(join(tmpdir(), 'opensight-docs-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'site'), { recursive: true });
  mkdirSync(join(root, 'docs'));
  for (const { source } of manifest) cpSync(resolve(repoRoot, source), join(root, source));
  for (const name of ['index.html', '404.html', 'check.mjs', 'build-docs.mjs', 'sitemap.xml', 'robots.txt', 'styles.css', 'app.js']) {
    cpSync(resolve(repoRoot, 'site', name), join(root, 'site', name));
  }
  cpSync(resolve(repoRoot, 'site/docs'), join(root, 'site/docs'), { recursive: true });
  cpSync(resolve(repoRoot, 'site/pricing'), join(root, 'site/pricing'), { recursive: true });
  cpSync(resolve(repoRoot, 'site/alternatives'), join(root, 'site/alternatives'), { recursive: true });
  cpSync(resolve(repoRoot, 'site/vs'), join(root, 'site/vs'), { recursive: true });
  cpSync(resolve(repoRoot, 'site/signup'), join(root, 'site/signup'), { recursive: true });
  cpSync(resolve(repoRoot, 'site/legal'), join(root, 'site/legal'), { recursive: true });
  // The demo shell and builder are checked for noindex and analytics exclusions.
  mkdirSync(join(root, 'packages/web/scripts'), { recursive: true });
  cpSync(resolve(repoRoot, 'packages/web/index.html'), join(root, 'packages/web/index.html'));
  cpSync(resolve(repoRoot, 'packages/web/scripts/build-demo.mjs'),
    join(root, 'packages/web/scripts/build-demo.mjs'));
  for (const name of ['docs/help', 'site/help', 'site/build-help.mjs', 'site/help-intro.html', 'site/help-topics.mjs',
    'ops/serverless/frontend-policy.mjs', 'ops/serverless/edge-static.js']) {
    cpSync(resolve(repoRoot, name), join(root, name), { recursive: true });
  }
  // Only the initializer and digest-checked help images need real bytes.
  mkdirSync(join(root, 'site/assets'));
  for (const name of readdirSync(resolve(repoRoot, 'site/assets')).filter(name => name.startsWith('help-'))) {
    cpSync(resolve(repoRoot, 'site/assets', name), join(root, 'site/assets', name));
  }
  const home = readFileSync(join(root, 'site/index.html'), 'utf8');
  for (const match of home.matchAll(/(?:src|href|poster)="(assets\/[^"?#]+)(?:[?#][^"]*)?"/g)) {
    writeFileSync(join(root, 'site', match[1]), '');
  }
  cpSync(resolve(repoRoot, 'site/assets/analytics.js'), join(root, 'site/assets/analytics.js'));
  const run = () => spawnSync(process.execPath, [join(root, 'site/check.mjs')], { encoding: 'utf8' });
  const baseline = run();
  assert.equal(baseline.status, 0, baseline.stderr);
  const cases = [
    ['help/index.html', text => text + '<script src="/assets/analytics.js"></script>', /analytics forbidden/],
    ['help/sample/index.html', text => text.replace('500 for East', '200 for East'), /is stale/],
    ['index.html', text => text.replace(analyticsTag('/'), ''), /exactly one analytics script tag/],
    ['pricing/index.html', text => text.replace('analytics.js" async', 'analytics.js" defer'), /exactly one analytics script tag/],
    ['legal/terms/index.html', text => text + '<script async src="/assets/analytics.js"></script>', /exactly one analytics script tag/],
    ['vs/superset/index.html', text => text + '<script>' + analyticsJs + '</script>', /inline analytics initializer forbidden/],
    ['assets/analytics.js', text => text.replace('autocapture: false', 'autocapture: true'), /missing config: autocapture: false/],
    ['assets/analytics.js', text => text.replace('advanced_disable_flags: true', 'advanced_disable_flags: false'), /stale assets\/analytics.js/],
    ['assets/analytics.js', text => text + 'phc_duplicate', /exactly one PostHog project token/],
    ['assets/analytics.js', text => text + 'posthog.identify()', /must not identify/],
    ['assets/analytics.js', text => text + 'posthog.capture()', /must not identify/],
    ['404.html', text => text + '<script src="/assets/analytics.js" async></script>', /404: analytics forbidden/],
    ['../packages/web/index.html', text => text + analyticsTag('/demo/'), /demo shell: analytics forbidden/],
    ['docs/permissions/index.html', () => null, /missing docs\/permissions\/index.html/],
    ['sitemap.xml', text => text.replace(/\s*<url>\s*<loc>https:\/\/getopensight.org\/docs\/permissions\/<\/loc>\s*<\/url>/, ''), /missing public entry point: https:\/\/getopensight.org\/docs\/permissions\//],
    ['docs/permissions/index.html', text => text.replace('rel="canonical"', 'rel="alternate"'), /incorrect canonical URL/],
    ['docs/permissions/index.html', text => text.replace('</head>', '<link rel="stylesheet" href="//example.com/style.css"></head>'), /external asset load/],
    ['docs/permissions/index.html', text => text.replace('</head>', '<meta name="robots" content="noindex"></head>'), /docs must be indexable/],
    ['docs/permissions/index.html', text => text.replace('</body>', '<script>alert(1)</script></body>'), /scripts and embedded content/],
    ['docs/docs.css', text => text + '\n@import "https://example.com/font.css";', /asset loads and imports/],
    ['docs/docs.css', text => text + '\nbody { background: url(//example.com/image.png); }', /asset loads and imports/],
    ['docs/permissions/index.html', text => text.replace('Access to an OpenSight', 'Obsolete text about OpenSight'), /stale generated docs/],
    ['docs/limits/index.html', text => text.replace('RATE_LIMIT_EXCEEDED', 'OLD_RATE_ERROR'), /stale generated docs/],
    ['sitemap.xml', text => text.replace(/<url>\s*<loc>https:\/\/getopensight.org\/docs\/limits\/<\/loc>\s*<\/url>/, ''), /missing public entry point: https:\/\/getopensight.org\/docs\/limits\//],
    ['pricing/index.html', text => text.replace('$99 a month, $1,188 a year', '$99 a month'), /missing or altered approved copy/],
    ['alternatives/quicksight/index.html', text => text.replace('no licence saving fixes it', 'no license saving fixes it'), /missing or altered approved copy/],
    ['vs/metabase/index.html', text => text.replace('QuickSight-compatible, Apache-2.0', 'QuickSight-compatible'), /incorrect page title/],
    ['alternatives/tableau/index.html', text => text.replace('costs $0, whether one person uses it', 'costs nothing, whether one person uses it'), /missing or altered approved copy/],
    ['docs/permissions/index.html', text => text.replace('<meta property="og:image"', '<meta property="og:removed"'), /incorrect og:image content/],
    ['docs/permissions/index.html', text => text.replace('<a href="/pricing/">Pricing</a>', '<a href="/docs/">Pricing</a>'), /docs pages must link the pricing page/],
    ['pricing/index.html', text => text.replace('"price": "29"', '"price": "30"'), /offers must be the hosted tiers/],
    ['pricing/index.html', text => text.replace('<a href="/alternatives/quicksight/">QuickSight alternative</a>', '<a href="/alternatives/tableau/">QuickSight alternative</a>'), /pricing: missing onward link/],
  ];
  for (const [name, change, expected] of cases) {
    const path = join(root, 'site', name), before = readFileSync(path, 'utf8');
    const after = change(before);
    if (after === null) rmSync(path);
    else writeFileSync(path, after);
    const result = run();
    assert.equal(result.status, 1, `${name}: ${result.stdout}`);
    assert.match(result.stderr, expected);
    writeFileSync(path, before);
  }
});

test('open economics rule stays published and no published page paywalls core governance (issues #165, #215)', () => {
  const entry = manifest.find(page => page.slug === 'open-economics');
  assert.ok(entry, 'the open-economics rule must stay in the published docs manifest');
  const rule = readFileSync(resolve(repoRoot, entry.source), 'utf8').toLowerCase();
  for (const feature of ['single sign-on', 'row-level security', 'audit log', 'basic embedding']) {
    assert.ok(rule.includes(feature), `the open-economics rule must name ${feature}`);
  }
  assert.ok(rule.includes('never paywalled'), 'the open-economics rule must say never paywalled');

  // Published surfaces: every committed site page (homepage, pricing,
  // alternatives, vs, signup, legal and the generated docs pages) plus every
  // manifest doc source (issue #215: pricing and the other commercial pages
  // were previously outside the scanned set). Decision records under
  // docs/idd/ are history, not published copy.
  const features = 'single sign-on|\\bsso\\b|\\bsaml\\b|row-level security|audit log|embedding';
  const paywall = 'paid tier|paid plan|paid tiers|enterprise tier|enterprise plan|premium tier';
  const gated = new RegExp(`(${features})[^.\\n]{0,80}(${paywall})|(${paywall})[^.\\n]{0,80}(${features})`, 'i');
  const sitePages = readdirSync(resolve(repoRoot, 'site'), { recursive: true })
    .filter(path => path.endsWith('.html')).map(path => resolve(repoRoot, 'site', path));
  const published = [...new Set([resolve(repoRoot, 'site/index.html'), ...sitePages,
    ...manifest.map(page => resolve(repoRoot, page.source))])];
  for (const path of published) {
    assert.ok(!gated.test(readFileSync(path, 'utf8')),
      `${path} must not describe a core governance feature as a paid or enterprise tier feature`);
  }
});

test('#520 benchmark article includes the API example, scoring and access limits', () => {
  const pages = renderDocs(), page = pages.get('site/docs/ask-o-benchmarks/index.html');
  assert.match(pages.get('site/docs/index.html'), /href="\/docs\/ask-o-benchmarks\/"/);
  assert.match(page, /Check AI Assistant answers against expected results/);
  assert.match(page, /POST \/api\/v1\/datasets\/\{datasetId\}\/benchmarks\/\{setId\}\/runs/);
  assert.match(page, /orderSignificant/);
  assert.match(page, /actualRows/);
  assert.match(page, /BENCHMARK_ACCESS_CHANGED/);
  assert.doesNotMatch(page, /#520|D-106|#554/);
});

test('#521 verified answer article explains exact matching, credit use and how to recheck', () => {
  const pages = renderDocs(), page = pages.get('site/docs/verified-answers/index.html');
  assert.match(pages.get('site/docs/index.html'), /href="\/docs\/verified-answers\/"/);
  assert.match(page, /Use verified answers in the AI Assistant/);
  assert.match(page, /POST \/api\/v1\/datasets\/sales\/verified-answers/);
  assert.match(page, /earliest one created wins/);
  assert.match(page, /AI credit charge/);
  assert.match(page, /If-Match/);
  assert.match(page, /lastVerifiedAt/);
  assert.doesNotMatch(page, /#521|#554/);
});
