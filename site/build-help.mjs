// Build from a closed inventory. No workspace content is read by this renderer.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { helpTasks, helpImages, helpPages } from '../ops/serverless/frontend-policy.mjs';
import { topics } from './help-topics.mjs';

const url = name => new URL(name, import.meta.url);
const read = name => readFileSync(url(name), 'utf8');
const escape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const href = slug => '/help/' + (slug ? slug + '/' : '');
const date = iso => new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(iso));
const groups = ['New', 'Improved', 'Fixed'];
const digest = data => createHash('sha256').update(data).digest('hex');
const failure = message => { throw Error('Help Center — ' + message); };
function plain(text) {
  if (typeof text !== 'string' || !text.trim() || /[<>\x00-\x1f]|#\d+|\b(?:backlog|roadmap|sprint)\b/i.test(text)) failure('invalid copy');
  return escape(text);
}
function inline(text) {
  return plain(text).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/\x60([^\x60]+)\x60/g, '<code>$1</code>')
    .replace(/\[([^\[\]]+)\]\(([^)]+)\)/g, (_, label, path) => {
      if (!['/', '/#request-access', '/signup/', '/demo/', '/pricing/', '/docs/', '/docs/connectors/',
        '/docs/embedding/#interactive-embed-sandbox-491', '/docs/getting-started/#run-locally',
        'https://app.getopensight.org/', ...helpTasks.map(href)].includes(path)) failure('unapproved link');
      return '<a href="' + path + '" target="_blank" rel="noopener noreferrer">' + label + ' ↗</a>';
    });
}

export function parseGuide(slug, source) {
  const [start, header, content, ...extra] = source.split(/^---$/m);
  if (!helpTasks.includes(slug) || start || extra.length || !content) failure(slug + ' source');
  const meta = JSON.parse(header);
  const keys = 'title summary audience mode prerequisites keywords revision related visibility recovery'.split(' ');
  if (Object.keys(meta).length !== keys.length || meta.visibility !== 'public') failure(slug + ' visibility or metadata');
  for (const key of keys.filter(k => k !== 'related')) plain(meta[key]);
  const { related, revision } = meta;
  if (!/^[a-z0-9-]+$/.test(revision) || !meta.title.endsWith('?') || !Array.isArray(related)
    || ![2, 3].includes(related.length) || new Set(related).size !== related.length
    || related.some(id => id === slug || !helpTasks.includes(id))) failure(slug + ' revision, title or related guides');
  const sections = content.trim().split(/^## /m);
  if (sections.shift() || sections.length < 2) failure(slug + ' steps');
  const steps = sections.map(section => {
    const [heading, text, image, ...other] = section.trim().split('\n');
    plain(heading);
    inline(text);
    const capture = image?.match(/^!\[([^\]]+)\]\(([a-z-]+)\.png\)$/);
    if (other.length || (image && !capture)) failure(slug + ' invalid Markdown');
    if (!capture) return { heading, text };
    const [, alt, id] = capture;
    if (!helpImages.includes(id) || plain(alt).length < 12) failure(slug + ' invalid capture');
    return { heading, text, alt, id };
  });
  if (!steps.some(step => step.id)) failure(slug + ' missing screenshot');
  return { ...meta, slug, steps };
}

// A behavior revision is first bound to one verified deployment, never to the build clock.
export function validateHistory(history) {
  const dates = new Map(), receipts = new Set();
  let previous = '';
  for (const item of history) {
    const { source, completed, receipt, changes, revisions } = item;
    if (!Array.isArray(changes) || !changes.length) failure('deployment record');
    for (const change of changes) {
      const { group, text, task } = change;
      if (!groups.includes(group) || (task !== undefined && !helpTasks.includes(task))
        || Object.keys(change).some(k => !['group', 'text', 'task'].includes(k))) failure('release item');
      inline(text);
    }
    // Draft copy has no deployment identity and cannot date a guide.
    if (item.pending === true) {
      if (Object.keys(item).length !== 2) failure('pending release');
      continue;
    }
    if (Object.keys(item).length !== 5 || !/^[0-9a-f]{40}$/.test(source) || !/^[0-9a-f]{64}$/.test(receipt)
      || receipts.has(receipt) || new Date(completed).toISOString() !== completed || completed <= previous
      || !Array.isArray(revisions)) failure('deployment record');
    receipts.add(receipt);
    previous = completed;
    for (const key of revisions) {
      const [slug, rev, ...rest] = key.split('@');
      if (rest.length || !helpTasks.includes(slug) || !rev || !/^[a-z0-9-]+$/.test(rev) || dates.has(key)) failure('duplicate or unknown revision');
      dates.set(key, completed);
    }
  }
  return dates;
}

function page(slug, title, description, body) {
  const nav = (key, label) => '<a href="' + href(key) + '"' + (slug === key ? ' aria-current="page"' : '') + '>' + label + '</a>';
  return [
    '<!doctype html><html lang="en"><head>',
    '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="referrer" content="no-referrer"><title>' + plain(title) + ' — OpenSight Help Center</title>',
    '<meta name="description" content="' + plain(description) + '">',
    '<link rel="canonical" href="https://getopensight.org' + href(slug) + '">',
    '<link rel="icon" href="/assets/favicon.svg"><link rel="stylesheet" href="/help/help.css">',
    '<script defer src="/help/help.js"></script></head><body>',
    '<a class="skip" href="#main">Skip to content</a>',
    '<header><div class="wrap nav"><a class="brand" href="/help/"><img width="32" height="32" src="/assets/favicon.svg" alt="">opensight <span>Help Center</span></a>',
    '<nav aria-label="Help">' + nav('', 'Guides') + nav('releases', 'Release notes') + '<a href="/docs/">Docs ↗</a><a href="/demo/">Try the demo ↗</a></nav></div></header>',
    '<main id="main" tabindex="-1">', body, '</main>',
    '<footer><div class="wrap links"><b>OpenSight</b><a href="/help/">Help Center</a><a href="/help/releases/">Release notes</a>',
    '<a href="/legal/terms/">Terms</a><a href="/legal/privacy/">Privacy</a><a href="/">Back to OpenSight ↗</a></div></footer>',
    '<dialog aria-label="Screenshot"><button autofocus>Close ×</button><img alt=""><a target="_blank" rel="noopener noreferrer">Open full size ↗</a></dialog>',
    '</body></html>', '',
  ].join('\n');
}

const task = (text, path, search = '') => '<a class="task" href="' + path + '" data-search="' + escape(search) + '">' + plain(text) + '</a>';
function home(guides) {
  const sections = topics.map(([name, icon, links]) => {
    const list = links.map(entry => {
      if (Array.isArray(entry)) {
        const [title, path, keywords] = entry;
        const [dir, anchor] = path.split('#');
        if (!/^[a-z-]+\/$/.test(dir) || (anchor && !/^[a-z0-9-]+$/.test(anchor))) failure('reference path');
        const doc = read('docs/' + dir + 'index.html');
        if (anchor && !doc.includes('id="' + anchor + '"')) failure(path);
        return task(title, '/docs/' + path, name + ' ' + keywords);
      }
      const g = guides.get(entry);
      return task(g.title, href(entry), [name, g.mode, g.audience, g.keywords, g.summary].join(' '));
    });
    return '<section class="topic"><h3><svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="' + icon + '"/></svg>' +
      plain(name) + '</h3>\n' + list.join('\n') + '</section>';
  });
  return page('', 'How can we help?', 'Find OpenSight guides for getting started, working with data and sharing dashboards.',
    read('help-intro.html') + '<div class="topics" id="topics">\n' + sections.join('\n') +
    '</div><p hidden id="empty">Try a shorter phrase, such as “data” or “dashboard”. <a href="/help/" id="reset">Show all guides</a></p></div>');
}

function detail(topic, body, contents) {
  return '<div class="wrap"><div class="crumb"><a href="/help/">Help Center</a> / ' + plain(topic) + '</div>\n' +
    '<div class="inside"><article>' + body + '</article><aside class="aside"><b>On this page</b>' + contents + '</aside></div></div>';
}
function guidePage(g, guides, dates, images) {
  const topic = topics.find(([, , entries]) => entries.includes(g.slug))[0];
  const updated = dates.get(g.slug + '@' + g.revision);
  let first = true;
  const steps = g.steps.map(({ heading, text, id, alt }, i) => {
    let shot = '';
    if (id) {
      const png = images.get(id), path = '/assets/help-' + id + '.png';
      const mark = ['start', 'chart', 'dataset', 'sheet', 'save', 'publish'].includes(id);
      shot = '<a class="shot ' + id + (mark ? ' marked' : '') + '" href="' + path + '" aria-label="Enlarge image. ' + plain(alt) + '">' +
        '<img width="' + png.readUInt32BE(16) + '" height="' + png.readUInt32BE(20) + '" src="' + path + '" alt="' + plain(alt) + '"></a>';
      if (first) shot += '<p class="cap">Select any screenshot for a larger view.</p>';
      first = false;
    }
    return '<li id="step-' + (i + 1) + '"><h2>' + plain(heading) + '</h2><p>' + inline(text) + '</p>' + shot + '</li>';
  });
  const body = [
    '<div class="eyebrow">' + plain(g.mode) + ' · ' + plain(g.audience) + '</div><h1>' + plain(g.title) + '</h1>',
    '<p class="lead">' + plain(g.summary) + '</p>',
    '<p class="meta">Last updated · ' + (updated ? date(updated) : 'Pending release verification') + '</p>',
    '<p class="note">' + inline(g.prerequisites) + '</p>',
    '<ol class="steps">', ...steps, '</ol>',
    '<section class="recovery"><h2>Having trouble?</h2><p>' + inline(g.recovery) + '</p></section>',
    '<section class="related"><h2>Related guides</h2>' + g.related.map(id => task(guides.get(id).title, href(id))).join('') + '</section>',
  ].join('\n');
  const links = g.steps.map(({ heading }, i) => '<a href="#step-' + (i + 1) + '">' + plain(heading) + '</a>').join('');
  return page(g.slug, g.title, g.summary, detail(topic, body, links));
}
function releases(history, guides) {
  const intro = 'See what changed in OpenSight and where to try it.';
  const items = history.filter(item => !item.pending).reverse();
  const sections = items.map(({ changes, completed, receipt }) => {
    const list = groups.map(group => {
      const matches = changes.filter(item => item.group === group);
      if (!matches.length) return '';
      return '<h3 class="change' + (group === 'Fixed' ? ' fix' : '') + '">' + group + '</h3>' +
        matches.map(({ text, task: slug }) => '<p>' + inline(text) + (slug ? ' <a href="' + href(slug) + '">' +
          plain(guides.get(slug).title) + '</a>' : '') + '</p>').join('');
    });
    return '<section class="timeline" id="release-' + receipt.slice(0, 12) + '"><h2>' + date(completed) + '</h2>' + list.join('') + '</section>';
  });
  const links = items.map(({ completed, receipt }) => '<a href="#release-' + receipt.slice(0, 12) + '">' + date(completed) + '</a>').join('');
  return page('releases', 'Release notes', intro, detail('Release notes',
    '<p class="eyebrow">What’s changed</p><h1>Release notes</h1><p class="lead">' + intro + '</p>' + sections.join('\n'), links));
}

export function buildHelp(check = false) {
  function emit(name, content) {
    if (check) {
      if (read(name) !== content) failure(name + ' is stale. Run node site/build-help.mjs');
    } else {
      mkdirSync(new URL('.', url(name)), { recursive: true });
      writeFileSync(url(name), content);
    }
  }
  const guides = new Map(helpTasks.map(id => [id, parseGuide(id, read('../docs/help/' + id + '.md'))]));
  const linked = topics.flatMap(([, , list]) => list.filter(entry => typeof entry === 'string'));
  if (linked.sort().join() !== [...helpTasks].sort().join()) failure('task inventory');
  const reviewed = JSON.parse(read('../docs/help/images.json'));
  const used = new Set([...guides.values()].flatMap(g => g.steps.map(step => step.id).filter(Boolean)));
  const images = new Map(helpImages.map(id => {
    const data = readFileSync(url('assets/help-' + id + '.png'));
    if (!used.has(id) || 'sha256:' + digest(data) !== reviewed[id] || data.readUInt32BE() !== 0x89504e47) failure('unreviewed screenshot ' + id);
    return [id, data];
  }));
  if (Object.keys(reviewed).length !== images.size) failure('capture inventory');
  const history = JSON.parse(read('../docs/help/releases.json'));
  const dates = validateHistory(history);
  emit('help/index.html', home(guides));
  emit('help/releases/index.html', releases(history, guides));
  for (const g of guides.values()) emit(href(g.slug).slice(1) + 'index.html', guidePage(g, guides, dates, images));
  const sitemap = read('sitemap.xml').replace(/  <url>\s*<loc>https:\/\/getopensight\.org\/help\/[^<]*<\/loc>\s*<\/url>\n/g, '');
  const entries = helpPages.map(name => '  <url>\n    <loc>https://getopensight.org/' + name.slice(0, -10) + '</loc>\n  </url>\n');
  emit('sitemap.xml', sitemap.replace('</urlset>', entries.join('') + '</urlset>'));
  const edge = '../ops/serverless/edge-static.js';
  const viewer = read(edge);
  const paths = 'help(?:\\/(?:releases|' + helpTasks.join('|') + '))?';
  if (!viewer.includes('help(?:\\/(?:releases')) failure('viewer route missing');
  const generated = viewer.replace(/help\(\?:\\\/\(\?:releases[a-z|-]*\)\)\?/, paths);
  if (!generated.includes(paths)) failure('viewer route changed');
  emit(edge, generated);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) buildHelp(process.argv.includes('--check'));
