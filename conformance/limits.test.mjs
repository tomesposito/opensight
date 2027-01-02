import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import * as ts from 'typescript/ast';
import { API } from 'typescript/sync';
import { ZIP_LIMITS } from '@opensight/bundle-parser';
import { PREP_MAX_CONSUMERS, PREP_MAX_IMPORT_INPUTS, PREP_MAX_SPINE_ROWS } from '@opensight/bundle-parser/prep';
import { MAX_UPLOAD_BYTES } from '../packages/query-engine/dist/upload.js';
import { PREP_JOIN_EXECUTION_MS, PREP_JOIN_SAMPLE_LIMIT } from '../packages/query-engine/dist/prep-join-diagnostics.js';
import { NOTEBOOK_EXECUTION_MS, NOTEBOOK_RESULT_BYTES } from '../packages/query-engine/dist/notebook-sql.js';
import { resolveResultLimits } from '../packages/query-engine/dist/result-budget.js';
import { budgetError } from '../packages/api/dist/budgets.js';
import { BILLING_TIERS, DAY_MS, waitlistBillingConfig } from '../packages/api/dist/hosted-billing.js';
import { MONTHLY_EMAILS } from '../packages/api/dist/hosted-mail.js';
import { EGRESS_RESERVATION_BYTES, EGRESS_RESERVATION_TTL_MS } from '../packages/api/dist/hosted-usage.js';
import { signupConfig } from '../packages/api/dist/hosted-signup.js';
import { accessRequestRate } from '../packages/api/dist/access-requests.js';
import { RETRY_TTL_MS, retryLimits, v1RateLimit } from '../packages/api/dist/retry-store.js';
import { BlazeTable, blazeLimits } from '../packages/api/dist/blaze.js';
import { localBudgetConfig } from '../packages/api/dist/local-table-download.js';
import { storedCapacity } from '../packages/api/dist/stored-tables.js';
import { NOTEBOOK_MAX_CELLS, NOTEBOOK_TEXT_LIMIT, NOTEBOOK_RUN_RETENTION, NOTEBOOK_SNAPSHOT_LIMIT, notebookResultLimits } from '../packages/api/dist/notebooks.js';
import { MAX_INPUT_ROWS, MAX_INPUT_COLUMNS, MAX_INPUT_TEXT_CHARS } from '../packages/api/dist/input-tables.js';
import { DASHBOARD_XLSX_MAX_DATA_ROWS } from '../packages/api/dist/dashboard-export.js';
import { resultChunkBytes } from '../packages/api/dist/result-objects.js';
import { applicationEnvelopeBytes, controlBodyBytes } from '../packages/api/dist/runtime-ingress.js';
import { mcpResultBytes } from '../packages/api/dist/mcp/results.js';
import { MAX_DELIVERY_ATTEMPTS, MAX_DELIVERY_RETRY_SEQUENCES, MAX_DELIVERY_TOTAL_ATTEMPTS } from '../packages/api/dist/digest-delivery.js';
import { renderMarkdown } from '../site/build-docs.mjs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const api = name => read(`packages/api/src/${name}.ts`);
const { html } = renderMarkdown(read('docs/limits.md'), 'docs/limits.md');
const published = new Set([...html.matchAll(/<code>([^<]+)<\/code>/g)].map(m => m[1]));

// Check the actual table cells after rendering. A value elsewhere on the page,
// a hidden code sample or a duplicate row must not satisfy a missing limit.
function rowsOf(table) {
  return [...table.matchAll(/<tr>(.*?)<\/tr>/gs)].map(row =>
    [...row[1].matchAll(/<t[hd]\b[^>]*>(.*?)<\/t[hd]>/gs)].map(cell => cell[1].replace(/<[^>]*>/g, '').trim()));
}
const rows = rowsOf(html);
function row(label) {
  const matches = rows.filter(r => r[0] === label);
  assert.equal(matches.length, 1, `Expected one limits row for ${label}`);
  return matches[0];
}
const number = n => n.toLocaleString('en-US');
const mib = bytes => `${bytes / 1048576} MiB`;
const seconds = ms => `${ms / 1000} seconds`;
function check(label, value, code) {
  const cells = row(label);
  assert.equal(cells[1], typeof value === 'number' ? number(value) : value, label);
  if (code) assert.equal(cells.at(-1), code, `${label} error`);
}

// Walk calls rather than comments or text mentioning a provider's 429.
// MetadataError, OAuthError and v1Fail take code first, AIError takes status first.
function errors429(compiler, file, source) {
  const codes = new Set();
  using parsed = compiler.createSourceFile(file, source);
  const tree = parsed.sourceFile;
  const status429 = arg => arg && ts.isNumericLiteral(arg) && Number(arg.text) === 429;
  function recordBudget(code) {
    try { budgetError(code); } catch (error) {
      if (error.status === 429) codes.add(error.code);
    }
  }
  function recordCode(value) {
    if (ts.isStringLiteralLikeNode(value)) codes.add(value.text);
    else if (ts.isConditionalExpression(value)) {
      recordCode(value.whenTrue);
      recordCode(value.whenFalse);
    } else assert.fail(`Check the 429 error code in ${file}: ${value.getText(tree)}`);
  }
  function visit(node) {
    // The cache also passes its saved refresh error to budgetError(e.error).
    if (file === 'hosted-cache.ts' && ts.isStringLiteralLikeNode(node) && node.text.startsWith('BLAZE_')) recordBudget(node.text);
    if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && node.arguments?.length) {
      const [first, second] = node.arguments;
      const code = status429(first) ? second : status429(second) ? first : undefined;
      if (code) recordCode(code);
      // These helpers set the status at runtime. In particular, cancellation is 409.
      const name = node.expression.getText(tree);
      if ((name === 'budgetError' || file === 'budgets.ts' && name === 'reject') && ts.isStringLiteralLikeNode(first)) recordBudget(first.text);
    }
    node.forEachChild(visit);
  }
  visit(tree);
  return codes;
}

test('limits scan distinguishes named 429s from comments, other statuses and provider responses', () => {
  using compiler = new API();
  assert.deepEqual(errors429(compiler, 'example.ts', `
    // throw new MetadataError('COMMENT', 429)
    throw new MetadataError("NEW_LIMIT",
      429, { detail: 1 });
    v1Fail('ROUTE_LIMIT', 429, 'message');
    return new AIError(429, trial ? 'TRIAL_LIMIT' : 'AI_LIMIT', 'message');
    const busy = () => new OAuthError('temporarily_unavailable', 429, true);
    budgetError('WORK_ADMISSION_REQUIRED');
    budgetError('EXECUTION_CANCELLED');
    throw new AIError(502, status === 429 ? 'PROVIDER_BUSY' : 'FAILED', 'message');
  `), new Set(['NEW_LIMIT', 'ROUTE_LIMIT', 'TRIAL_LIMIT', 'AI_LIMIT', 'temporarily_unavailable', 'WORK_ADMISSION_REQUIRED']));
  assert.deepEqual(errors429(compiler, 'example.ts', 'v1Fail(`LITERAL`, 429)'), new Set(['LITERAL']));
  assert.throws(() => errors429(compiler, 'example.ts', 'throw new MetadataError(dynamicCode, 429)'), /Check the 429 error code/);
});

test('limits contract lists every named HTTP 429 in packages/api/src (#513)', t => {
  using compiler = new API();
  const codes = new Set();
  for (const file of readdirSync(new URL('../packages/api/src/', import.meta.url), { recursive: true })) {
    if (!file.endsWith('.ts')) continue;
    const source = read(`packages/api/src/${file}`);
    if (!/429|budgetError/.test(source)) continue;
    for (const code of errors429(compiler, file, source)) codes.add(code);
  }
  assert.ok(codes.size > 0, 'No API 429s found');
  const missing = [...codes].filter(code => !published.has(code)).sort();
  t.diagnostic(`Named HTTP 429 errors: ${codes.size} found, ${missing.length} missing from docs/limits.md`);
  assert.deepEqual(missing, []);
});

// The server accepts operator-supplied tier amounts. The public numbers live
// in the pricing table, checked independently by site/check.mjs. Mail also
// has hard-coded allowances, which must agree with both published tables.
test('hosted quotas match the plan columns, pricing amounts and enforced email limits', () => {
  assert.deepEqual(waitlistBillingConfig({}).tierEntitlements, {}, 'Recheck operator-configured plan allowances');
  const [header, ...pricing] = rowsOf(read('site/pricing/index.html').match(/<table\b.*?<\/table>/s)[0]);
  const tiers = BILLING_TIERS.map(t => t[0].toUpperCase() + t.slice(1));
  assert.deepEqual(header.slice(1).map(h => h.split(' ')[0]), tiers);
  assert.deepEqual(row('Allowance'), ['Allowance', ...tiers, 'Error at the limit']);
  const labels = {
    Users: 'Users', Storage: 'Storage in use', 'API calls': 'API calls per month', Queries: 'Queries per month',
    'Natural-language queries': 'Managed AI Assistant answers per month', Emails: 'Email recipients per month', Egress: 'Data sent per month (egress)',
  };
  assert.deepEqual(pricing.map(([name]) => name).sort(), Object.keys(labels).sort());
  for (const [name, ...amounts] of pricing) {
    const cells = row(labels[name]);
    const expanded = amounts.map(value => value.replace(/^(\d+(?:\.\d+)?)(k|M)$/, (_, n, suffix) => number(Number(n) * (suffix === 'k' ? 1000 : 1_000_000))));
    assert.deepEqual(cells.slice(1, -1), expanded, name);
    if (name === 'Emails') assert.deepEqual(expanded, BILLING_TIERS.map(tier => number(MONTHLY_EMAILS[tier])));
    if (name !== 'Users') assert.equal(cells.at(-1), name === 'Emails' ? 'EMAIL_LIMIT_EXCEEDED' :
      name === 'Natural-language queries' ? 'AI_CREDITS_EXHAUSTED' : 'USAGE_LIMIT_EXCEEDED', name);
  }
  const [trial] = values(api('hosted-mail'), /const limit = trial \? (\d+) :/);
  assert.ok(html.includes(`limit of ${trial} email recipients for the entire trial`));
  const [days] = values(api('hosted-billing'), /provisionedAt \+ (\d+) \* DAY_MS/);
  assert.ok(html.includes(`${days}-day self-service trial`));
  for (const code of ['ENTITLEMENT_UNRESOLVED', 'AI_MANAGED_UNAVAILABLE']) {
    assert.ok(published.has(code) && api('hosted-usage').includes(`new MetadataError('${code}', 503)`), code);
  }
  assert.ok(html.includes(`reserve up to ${EGRESS_RESERVATION_BYTES / 1024} KiB of the remaining allowance for up to ${EGRESS_RESERVATION_TTL_MS / 60000} minutes`));
});

// For private limits, read the defining expressions without exporting test-only
// APIs. Only accept integer literals and products, and fail on a changed shape.
function values(source, pattern) {
  const match = source.match(pattern);
  assert.ok(match, `Recheck the defining limit: ${pattern}`);
  return match.slice(1).map(value => {
    assert.match(value, /^\s*[\d_]+(?:\s*\*\s*[\d_]+)*\s*$/);
    return value.split('*').reduce((product, term) => product * Number(term.replaceAll('_', '')), 1);
  });
}

test('request counts, windows and concurrent admissions match the API', () => {
  const rate = (label, count, ms, error, configurable = false) => {
    const time = ms === 3600000 ? 'hour' : ms === 60000 ? 'minute' : `${ms / 60000} minutes`;
    check(label, `${number(count)} per ${time}${configurable ? ' (default)' : ''}`, error);
  };
  const [minute] = values(api('v1-routes'), /windowMs = ([^;]+);/);
  const [durableMinute] = values(api('v1-durable'), /reset = expired \? now \+ ([^:]+):/);
  assert.equal(minute, durableMinute);
  rate('v1 API', v1RateLimit({}), minute, 'RATE_LIMIT_EXCEEDED', true);
  const [accessWindow] = values(api('access-requests'), /window_start <= \?", \[now - ([^\]]+)\]/);
  rate('Access requests', accessRequestRate({}), accessWindow, 'ACCESS_REQUEST_RATE_LIMITED', true);
  const [maxRate] = values(api('retry-store'), /if \(limit > ([\d_]+)\)/);
  assert.deepEqual(values(api('access-requests'), /if \(Number\(raw\) > ([\d_]+)\)/), [maxRate]);
  assert.ok(html.includes(`as high as ${number(maxRate)} requests`));
  const [ideaWindow, ideas] = values(api('ideas'), /window_start <= \?", \[now - ([^\]]+)\][\s\S]*?return Number\(row.attempts\) <= ([^;]+);/);
  rate('Idea submissions', ideas, ideaWindow, 'IDEA_RATE_LIMITED');

  const [reportWindow, reports] = values(api('error-reports'), /window_start <= \?", \[now - ([^\]]+)\][\s\S]*?return Number\(row\?\.attempts\) <= ([^;]+);/);
  rate('Error reports', reports, reportWindow, 'ERROR_REPORT_RATE_LIMITED');

  const signup = api('hosted-signup');
  const [form, slug, ip, email] = values(signup, /limits = \{ form: (\d+), slug: (\d+), 'resend-ip': (\d+), 'resend-email': (\d+) \}/);
  const [hour] = values(signup, /window_start <= \?", \[now - ([^\]]+)\]/);
  rate('Signup forms', form, hour, 'SIGNUP_RATE_LIMITED');
  rate('Workspace address checks', slug, hour, 'SIGNUP_RATE_LIMITED');
  rate('Verification email resends', ip, hour, 'SIGNUP_RATE_LIMITED');
  rate('Resends to one address', email, hour, 'SIGNUP_RATE_LIMITED');
  const [trials] = values(api('hosted-signup-operator'), /Number\(counts.per_ip \?\? 0\) < (\d+);/);
  const hours = DAY_MS / 3600000;
  check('Trial starts from one address', `${trials} per ${hours} hours`);
  check('Trial starts overall', `${signupConfig({}, '', Buffer.alloc(0)).volumeCap} per ${hours} hours (default)`);

  const auth = api('hosted-auth');
  const [window] = values(auth, /window = ([^;]+);/);
  const [peer, principal, target, global] = values(auth, /peer:\$\{peer\}`, (\d+)\], \[`principal:\$\{principal\}`, (\d+)\], \.\.\.\(target \? \[\[`principal:\$\{target\}`, (\d+)\] as const\] : \[\]\), \['global', (\d+)\]/);
  assert.equal(target, principal, 'Linking checks both sign-ins at the same per-principal limit');
  rate('Sign-in and invitation attempts', principal, window, 'AUTH_RATE_LIMITED');
  rate('Attempts to link sign-ins', target, window, 'AUTH_RATE_LIMITED');
  rate('Sign-in and invitation attempts from one address', peer, window, 'AUTH_RATE_LIMITED');
  rate('Sign-in and invitation attempts overall', global, window, 'AUTH_RATE_LIMITED');
  const [busy] = values(api('auth-crypto'), /activeDerivations >= (\d+)\)/);
  check('Password checks or creation', `${busy} at once`, 'AUTH_BUSY');

  const oauth = api('mcp/oauth');
  const [period] = values(oauth, /window_start <= \?', \[now - ([^\]]+)\]/);
  const [tokens, approvals] = values(oauth, /includes\(endpoint\) \? (\d+) : (\d+)\]/);
  const [all, address] = values(oauth, /'unknown:global', (\d+)\], \[`unknown:peer:\$\{peer\}`, (\d+)\]/);
  const [clients] = values(oauth, /FROM h2_mcp_clients'.*? >= ([\d_]+)\)/);
  rate('Registration or requests without a verified identity', address, period, 'temporarily_unavailable');
  rate('Requests without a verified identity overall', all, period, 'temporarily_unavailable');
  rate('Approval screens and authorizations', approvals, period, 'temporarily_unavailable');
  rate('Token exchanges and revocations', tokens, period, 'temporarily_unavailable');
  check('Registered clients', clients, 'temporarily_unavailable');
  const [retry] = values(oauth, /setHeader\('Retry-After', '(\d+)'\)/);
  assert.ok(html.includes(`<code>Retry-After</code> of ${retry} seconds`));

  for (const [file, label, code] of [['durable-uploads', 'Active direct uploads', 'UPLOAD_ADMISSION_REFUSED'],
    ['dispatch', 'Pending operations', 'DISPATCH_ADMISSION_REFUSED']]) {
    const [tenant, user] = values(api(file), /active.length >= (\d+) \|\| active.filter\(.*?\).length >= (\d+)\)/);
    check(label, `${user} per user, ${tenant} per workspace`, code);
  }
});

test('file, workbook and bundle limits match their respective readers', () => {
  const upload = read('packages/query-engine/src/upload.ts');
  const [maxRows, columns] = values(upload, /MAX_ROWS = ([^,]+), MAX_COLUMNS = ([^,]+),/);
  const [member, total, count] = values(upload, /XLSX_MEMBER_BYTES = ([^,]+), XLSX_TOTAL_BYTES = ([^,]+), XLSX_MEMBERS = ([^;]+);/);
  check('Uploaded file', mib(MAX_UPLOAD_BYTES), 'UPLOAD_LIMIT_EXCEEDED');
  assert.deepEqual(values(api('upload-request'), /Number\(r\.byteLength\) > ([^)]+)\)/), [MAX_UPLOAD_BYTES]);
  const [staged] = values(upload, /this\.uploads\.size >= (\d+)/);
  const [sessions] = values(api('connector-routes'), /this\.sessions\.size >= (\d+)/);
  check('Staged files', staged, 'UPLOAD_LIMIT_EXCEEDED');
  check('Upload sessions', sessions, 'UPLOAD_LIMIT_EXCEEDED');
  check('Data rows', maxRows, 'UPLOAD_LIMIT_EXCEEDED');
  check('Columns', columns, 'INVALID_UPLOAD for text or JSON, UPLOAD_LIMIT_EXCEEDED for Excel');
  check('XLSX entries', count, 'UPLOAD_LIMIT_EXCEEDED');
  check('Expanded XLSX entry', mib(member), 'UPLOAD_LIMIT_EXCEEDED');
  check('Expanded XLSX total', mib(total), 'UPLOAD_LIMIT_EXCEEDED');
  check('QuickSight ZIP', mib(ZIP_LIMITS.archiveBytes), 'ValidationError');
  check('Bundle entries', ZIP_LIMITS.members, 'ValidationError');
  check('Expanded bundle entry', mib(ZIP_LIMITS.memberBytes), 'ValidationError');
  check('Expanded bundle total', mib(ZIP_LIMITS.totalBytes), 'ValidationError');
});

test('preparation and input table limits match validation and execution', () => {
  check('Imports', PREP_MAX_IMPORT_INPUTS, 'PREP_LIMIT_EXCEEDED');
  check('Steps that directly use one step', PREP_MAX_CONSUMERS, 'PREP_LIMIT_EXCEEDED');
  check('Generated calendar rows', PREP_MAX_SPINE_ROWS, 'PREP_LIMIT_EXCEEDED');
  const [steps] = values(read('packages/bundle-parser/src/prep.ts'), /steps\.length > (\d+)\) invalid/);
  check('Transformation steps', steps, 'INVALID_PREP_PIPELINE');
  const prep = read('packages/query-engine/src/prep.ts');
  const [depth, expanded] = values(api('hosted-prep'), /depth > (\d+) \|\| \(steps \+= p\.steps\.length\) > (\d+)\)/);
  assert.deepEqual(values(prep, /depth >= (\d+)\) prepFail/), [depth]);
  assert.deepEqual(values(prep, /totalSteps > (\d+)\) prepFail/), [expanded]);
  check('Nested prepared datasets', depth, 'PREP_LIMIT_EXCEEDED');
  check('Steps including nested inputs', expanded, 'PREP_LIMIT_EXCEEDED');
  const [preview, max] = values(prep, /limit = options\.limit \?\? (\d+);[\s\S]*?limit > (\d+)\) prepFail/);
  assert.deepEqual(values(api('hosted-prep'), /limit = raw\.limit \?\? (\d+);[\s\S]*?Number\(limit\) > (\d+)\) sourceError/), [preview, max]);
  check('Preview rows', `${number(max)} (default ${number(preview)})`, 'PREP_LIMIT_EXCEEDED for a larger request');
  const [total, owner] = values(api('prep-routes'), /draft\.datasets\.length >= (\d+) \|\| draft\.datasets\.filter\(.*?\)\.length >= (\d+)\)/);
  check('Saved prepared datasets', `${number(owner)} per owner, ${number(total)} total`, 'PREP_LIMIT_EXCEEDED');
  check('Join check sample', `${number(PREP_JOIN_SAMPLE_LIMIT)} rows`);
  check('Join check time', seconds(PREP_JOIN_EXECUTION_MS), 'PREP_EXECUTION_FAILED');
  check('Input table rows', MAX_INPUT_ROWS, 'INPUT_TABLE_ROW_LIMIT_EXCEEDED');
  check('Input table columns', MAX_INPUT_COLUMNS, 'INPUT_TABLE_COLUMN_LIMIT_EXCEEDED');
  check('Input table text', `${number(MAX_INPUT_TEXT_CHARS)} characters`, 'INPUT_TABLE_TEXT_TOO_LONG');
});

test('Athena, S3 and RDS limits match connector result, discovery and time bounds', () => {
  const athena = read('packages/query-engine/src/athena-executor.ts');
  const [rows, maxRows] = values(athena, /limit\(options\.maxRows \?\? ([\d_]+), ([\d_]+),/);
  const [pages, maxPages] = values(athena, /limit\(options\.maxPages \?\? ([\d_]+), ([\d_]+),/);
  assert.deepEqual([rows, pages], [maxRows, maxPages]);
  const [bytes] = values(athena, /bytes > ([^)]+)\) throw executionError\('Athena result byte limit/);
  const [timeout] = values(athena, /limit\(options\.timeoutMs \?\? ([\d_]+),/);
  check('Athena results', `${number(rows)} rows and ${number(pages)} pages`, 'EXECUTION_ERROR');
  check('Athena result data', mib(bytes), 'EXECUTION_ERROR');
  check('Athena time', `${seconds(timeout)} by default`, 'EXECUTION_ERROR');
  check('Athena data scanned', 'Set by the operator in the Athena workgroup',
    'EXECUTION_ERROR above the limit, INVALID_CONNECTOR_CONFIG if no limit is set');

  function discovery(file) {
    const source = read(`packages/query-engine/src/${file}.ts`);
    const [pages] = values(source, /for \(let page = 0; page < (\d+);/);
    const [count] = values(source, file === 'source-s3'
      ? /result\.length >= ([\d_]+)\) fail\('S3_LIST_LIMIT_EXCEEDED'/
      : /found\.length >= ([\d_]+)\) throw new DiscoveryError\('LIMIT_EXCEEDED'/);
    const [timeout] = values(source, /const timeout = options\.timeoutMs \?\? ([\d_]+);/);
    assert.deepEqual(values(source, /timeout > ([\d_]+)\)/), [timeout]);
    return { pages, count, timeout };
  }
  const s3 = discovery('source-s3'), rds = discovery('database-discovery');
  for (const name of ['rds', 'redshift']) {
    const source = read(`packages/query-engine/src/${name}-discovery.ts`);
    assert.match(source, /from '\.\/database-discovery\.js'/);
    assert.match(source, /return discover<Discovered\w+>\(/);
    assert.equal((source.match(/await list\(/g) ?? []).length, 2);
  }
  check('S3 listing', `${number(s3.count)} objects and ${s3.pages} pages`, 'S3_LIST_LIMIT_EXCEEDED');
  check('S3 time', seconds(s3.timeout), 'S3_TIMEOUT');
  check('RDS and Aurora discovery', `${number(rds.count)} instances and clusters combined, ${rds.pages} pages per list`, 'RDS_LIMIT_EXCEEDED');
  check('RDS and Aurora discovery time', seconds(rds.timeout), 'RDS_TIMEOUT');
});

test('self-hosted query and Blaze limits match the defaults and count text across a whole row', () => {
  const blaze = blazeLimits({});
  const [maximum, minimum] = values(api('query-timeout-config'), /OPENSIGHT_QUERY_TIMEOUT_MAX_MS \?\? '(\d+)'[\s\S]*?value < (\d+)\)/);
  check('Query timeout', `${seconds(localBudgetConfig(blaze).defaults.executionMs)} by default`, 'EXECUTION_CANCELLED');
  check('Administrator timeout setting', `${minimum / 1000} to ${seconds(maximum)} by default`,
    'QUERY_TIMEOUT_INVALID below minimum, QUERY_TIMEOUT_EXCEEDS_MAXIMUM above maximum');
  check('Blaze rows', `${number(blaze.maxRows)} by default`, 'BLAZE_DATASET_TOO_LARGE');
  check('Blaze text', `${number(blaze.cellChars)} characters by default`, 'BLAZE_DATASET_TOO_LARGE');
  assert.equal(row('Blaze text')[2], 'All values in one row combined');
  const table = new BlazeTable(blaze);
  table.start([{ name: 'first', type: 'STRING' }, { name: 'second', type: 'STRING' }]);
  const first = 'a'.repeat(blaze.cellChars - 1);
  table.row([first, 'b']);
  assert.throws(() => table.row([first, 'bc']), { code: 'BLAZE_DATASET_TOO_LARGE' });
  check('Blaze size', `${mib(blaze.datasetBytes)} by default`, 'BLAZE_DATASET_TOO_LARGE');
  check('Blaze cache', `${mib(blaze.maxBytes)} by default`);
  check('Stored table file', `Dataset size limit plus ${mib(storedCapacity(blaze) - blaze.datasetBytes)}`, 'STORED_ARTIFACT_TOO_LARGE');
  const live = read('packages/query-engine/src/live-performance.ts');
  const [entries] = values(live, /opts\.maxEntries === undefined \? ([^:]+) :/);
  const [total] = values(live, /opts\.maxBytes === undefined \? ([^:]+) :/);
  const [entry] = values(live, /opts\.maxEntryBytes === undefined \? ([^:]+) :/);
  assert.ok(html.includes(`live query cache defaults to ${number(entries)} entries and ${mib(total)} total. It skips results over ${mib(entry)}`));
});

test('MySQL and Redshift limits match the result budget and both query timeouts', () => {
  const results = resolveResultLimits({});
  check('MySQL or Redshift rows', results.maxRows, 'EXECUTION_ERROR');
  check('MySQL or Redshift data', mib(results.maxBytes), 'EXECUTION_ERROR');
  check('MySQL or Redshift cell', `${results.maxCellBytes / 1024} KiB`, 'EXECUTION_ERROR');
  const [mysql] = values(read('packages/query-engine/src/mysql-executor.ts'), /timer = setTimeout\(.*?, ([\d_]+)\);/);
  const [redshift] = values(read('packages/query-engine/src/redshift-executor.ts'), /SET statement_timeout TO ([\d_]+)'/);
  assert.equal(mysql, redshift);
  check('MySQL or Redshift time', seconds(mysql), 'EXECUTION_ERROR');
  const marker = read('packages/query-engine/src/result-budget.ts').match(/const cellOverflowIndicator = '([^']+)'/)[1];
  assert.ok(published.has(marker), 'MySQL and Redshift oversized result marker');
});

test('serverless and retry limits match the configured defaults and hard caps', () => {
  const retry = retryLimits({});
  const [cap, divisor] = values(api('manifests'), /Math\.min\(([\d_]+), Math\.floor\(d\.limits\.workingBytes \/ (\d+)\)\)/);
  assert.equal(divisor, 8, 'Recheck the one-eighth working memory limit');
  assert.deepEqual(values(api('artifact-writes'), /Buffer\.byteLength\(document\) > ([^)]+)\) throw new MetadataError\('MANIFEST_LIMIT_EXCEEDED'/), [cap]);
  check('Cached dataset description', `Smaller of ${mib(cap)} and one eighth of working memory`, 'MANIFEST_LIMIT_EXCEEDED');
  check('Result description', mib(resultChunkBytes), 'RESULT_METADATA_TOO_LARGE');
  const [attempts] = values(api('durable-execution'), /Number\(row\?\.attempts \?\? 0\) >= (\d+)/);
  check('Serverless execution attempts', attempts, 'DISPATCH_RETRY_EXHAUSTED on automatic recovery, DISPATCH_REPLAY_DENIED on manual replay');
  check('Serverless request', `${mib(controlBodyBytes)} body, ${mib(applicationEnvelopeBytes)} including headers and encoding`, 'CONTROL_PAYLOAD_TOO_LARGE');
  check('Serverless response', `${mib(Math.floor(applicationEnvelopeBytes * 3 / 4))} including headers, ${mib(applicationEnvelopeBytes)} after encoding`, 'RESPONSE_TOO_LARGE');
  check('MCP tool result', mib(mcpResultBytes), 'MCP_RESULT_TOO_LARGE');
  check('Saved v1 retries per workspace', `${number(retry.tenantEntries)} entries and ${mib(retry.tenantBytes)} by default`, 'IDEMPOTENCY_CAPACITY_EXCEEDED');
  check('Saved v1 retries overall', `${number(retry.entries)} entries and ${mib(retry.bytes)} by default`, 'IDEMPOTENCY_CAPACITY_EXCEEDED');
  const [aiCount, aiBytes] = values(api('hosted-ai-receipts'), /PER_TENANT_MAX_ENTRIES', (\d+)\);\s*this.maxBytes = positive\(env, 'OPENSIGHT_AI_RECEIPT_PER_TENANT_MAX_BYTES', ([^)]+)\)/);
  check('Saved AI answers for retries', `${number(aiCount)} entries and ${mib(aiBytes)} by default`, 'IDEMPOTENCY_CAPACITY_EXCEEDED');
  assert.deepEqual(values(api('hosted-ai-receipts'), /const ttl = ([^,]+), lease/), [3600000]);
  assert.ok(html.includes(`retry records for ${RETRY_TTL_MS / 60000} minutes and AI answers for one hour`));
  const [retryAfter] = values(api('v1-routes'), /'IDEMPOTENCY_CAPACITY_EXCEEDED'\) response.setHeader\('Retry-After', '(\d+)'\)/);
  assert.ok(html.includes(`wait ${retryAfter} seconds before retrying`));
});

test('notebook settings match the SQL engine, run and storage limits', () => {
  const sql = read('packages/query-engine/src/notebook-sql.ts');
  const [notebooks] = values(api('notebooks'), /array\(s\.notebooks, ([\d_]+)\)/);
  check('Saved notebooks', notebooks, 'NOTEBOOK_STORE_CORRUPT if saving another notebook would exceed the limit');
  const [statements] = values(sql, /ast\.statements\.length !== (\d+)\) fail\('NOTEBOOK_SQL_SINGLE_STATEMENT_REQUIRED'/);
  check('SQL statements', statements, 'NOTEBOOK_SQL_SINGLE_STATEMENT_REQUIRED for multiple statements, NOTEBOOK_SQL_READ_ONLY_REQUIRED for writes');
  const [columns, nameLength] = values(sql, /names\.length > (\d+).*?n\.length > (\d+)/);
  check('SQL result columns', columns, 'NOTEBOOK_SQL_RESULT_COLUMNS_INVALID');
  assert.equal(row('SQL result columns')[2], `Result, with unique names up to ${nameLength} characters`);
  const [cellChars] = values(sql, /v\.length > ([\d_]+) \|\| v\.includes/);
  check('SQL result text', `${number(cellChars)} characters`, 'NOTEBOOK_SQL_RESULT_TOO_LARGE');
  const [nodes, depth] = values(sql, /\+\+nodes > ([\d_]+) \|\| depth > ([\d_]+)\)/);
  const [first, exclusive] = values(sql, /maxRows < (\d+) \|\| maxRows >= ([\d_]+)\)/);
  assert.deepEqual(values(api('notebook-routes'), /Math\.min\(([\d_]+), blazeLimits\(\)\.maxRows\)/), [exclusive - 1]);
  assert.deepEqual(values(sql, /sql\.length > ([\d_]+)/), [NOTEBOOK_TEXT_LIMIT]);
  check('SQL complexity', `${number(nodes)} parsed elements`, 'NOTEBOOK_SQL_COMPLEXITY_LIMIT');
  check('SQL nesting depth', depth, 'NOTEBOOK_SQL_COMPLEXITY_LIMIT');
  check('SQL row limit', `${first} to ${number(exclusive - 1)}`);
  check('SQL execution time', seconds(NOTEBOOK_EXECUTION_MS), 'NOTEBOOK_SQL_TIMEOUT');
  check('SQL result size', mib(NOTEBOOK_RESULT_BYTES), 'NOTEBOOK_SQL_RESULT_TOO_LARGE');
  check('Cells', NOTEBOOK_MAX_CELLS, 'NOTEBOOK_LIMIT_EXCEEDED');
  const [parameters] = values(api('notebooks'), /: o\.parameters, (\d+)\)/);
  const [refs] = values(api('notebooks'), /array\(raw, (\d+)\)\.map\(id\)/);
  check('Parameters', parameters, 'NOTEBOOK_LIMIT_EXCEEDED');
  check('Dataset references', refs, 'NOTEBOOK_LIMIT_EXCEEDED');
  check('SQL or Markdown text', `${number(NOTEBOOK_TEXT_LIMIT)} characters`);
  check('Run history', `${NOTEBOOK_RUN_RETENTION} runs`);
  check('Saved snapshots', NOTEBOOK_SNAPSHOT_LIMIT, 'NOTEBOOK_SNAPSHOT_LIMIT_EXCEEDED');
  const saved = notebookResultLimits({});
  check('Saved result data', `${mib(saved.runBytes)} by default`);
  check('Runs and snapshots', `${mib(saved.notebookBytes)} by default`);
  check('All runs and snapshots', `${mib(saved.storeBytes)} by default`);
});

test('API pagination, request bodies and dashboard export sizes match the route limits', () => {
  const [page, maxPage] = values(api('v1-routes'), /DEFAULT_LIMIT = ([\d_]+), MAX_LIMIT = ([\d_]+);/);
  const [audit, maxAudit] = values(api('operator-audit'), /options\.limit \?\? (\d+);\s*if .*?limit > (\d+)\) throw new MetadataError\('INVALID_PAGINATION'/);
  check('v1 list page', `${number(maxPage)} items (default ${page})`, 'INVALID_PAGINATION');
  check('Audit history page', `${number(maxAudit)} items (default ${audit})`, 'INVALID_PAGINATION');
  const [body] = values(api('query'), /const BODY_BYTES = ([^;]+);/);
  const [accessBody] = values(api('hosted-server'), /limitAccessRequests\(.*?\);\s*const raw = await readBody\(request, ([^)]+)\)/);
  check('Hosted JSON body', `${mib(body)} by default`, 'HOSTED_REQUEST_INVALID');
  check('Access request body', `${accessBody / 1024} KiB`, 'ACCESS_REQUEST_TOO_LARGE');
  const dashboard = api('dashboard-export');
  const [bytes] = values(dashboard, /const MAX_EXPORT_BYTES = ([^;]+);/);
  const [columns] = values(dashboard, /row\.length > ([\d_]+)\)/);
  const [chars] = values(dashboard, /text\.length > ([\d_]+)\)/);
  check('Dashboard export', mib(bytes), 'DASHBOARD_EXPORT_TOO_LARGE');
  check('Excel export rows', `${number(DASHBOARD_XLSX_MAX_DATA_ROWS)} data rows`, 'DASHBOARD_EXPORT_ROW_LIMIT');
  check('Excel export columns', columns, 'DASHBOARD_EXPORT_TOO_LARGE');
  check('Excel export text', `${number(chars)} characters`, 'DASHBOARD_EXPORT_TOO_LARGE');
});

test('embedded sessions, bookmarks and delivery retries match the service limits', () => {
  const [minutes, min, max] = values(api('embed-sessions'), /SessionLifetimeInMinutes === undefined \? (\d+) : .*?;\s*if .*?Number\(minutes\) < (\d+) \|\| Number\(minutes\) > (\d+)\)/);
  const [bookmarks] = values(api('embed-bookmarks'), /existing\.length >= (\d+)\)/);
  const [bytes] = values(api('embed-content'), /bytes > ([^)]+)\) embedFailure\('EMBED_BOOKMARK_STATE_TOO_LARGE'/);
  check('Embedded session length', `${min} to ${max} minutes (default ${minutes})`, 'EMBED_SESSION_LIMIT_EXCEEDED');
  check('Bookmarks', bookmarks, 'EMBED_BOOKMARK_LIMIT_EXCEEDED');
  check('Saved selections', `${bytes / 1024} KiB`, 'EMBED_BOOKMARK_STATE_TOO_LARGE');
  check('Automatic delivery attempts', MAX_DELIVERY_ATTEMPTS, 'The scheduled run reports JOB_DELIVERY_EXHAUSTED when retries run out');
  check('Manual restarts', MAX_DELIVERY_RETRY_SEQUENCES);
  check('Total attempts including restarts', MAX_DELIVERY_TOTAL_ATTEMPTS);
});
