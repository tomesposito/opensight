import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
// Only this ES5 transform needs the TypeScript 5 compiler API. Revisit when the TS7 API stabilizes.
import ts from 'typescript5';
import { transformSync } from 'esbuild';
const sourcePath = new URL('../../packages/api/src/runtime-ingress.ts', import.meta.url);
const outputPaths = ['./edge-viewer.js', './modules/edge/edge-viewer.js'].map(path => new URL(path, import.meta.url));
/** Compile the actual SR1 viewer/path checks; do not maintain a second route list. */
export async function edgeSource() {
  const source = await readFile(sourcePath, 'utf8'), file = ts.createSourceFile('ingress.ts', source, ts.ScriptTarget.Latest, true);
  const functions = ['invalid', 'denied', 'restrictedRouteMethods', 'checkWatchField', 'checkQuery', 'publicPath', 'validMetricDataset', 'headers', 'validateViewerRequest'];
  const variables = ['record', 'singleton', 'forgedPrincipalHeaders'];
  const selected = [];
  for (const statement of file.statements) {
    if (ts.isFunctionDeclaration(statement) && functions.includes(statement.name?.text)) {
      let text = statement.getText(file).replace(/^export /, '');
      // Fuse CloudFront header unwrapping with the shared grammar check. Avoid
      // allocating and walking a second header map within the edge CPU budget.
      if (statement.name.text === 'headers') {
        const loop = statement.body.statements.find(node => ts.isForOfStatement(node) && node.expression.getText(file) === 'Object.entries(record(raw))');
        if (!loop || !ts.isBlock(loop.statement)) throw Error('EDGE_SOURCE_CHANGED');
        text = text.replace(loop.getText(file), `for (const key of Object.keys(record(raw))) {
          const field = record((raw as Record<string, unknown>)[key]);
          if (field.multiValue !== undefined) invalid();
          const value = field.value;
          ${loop.statement.statements.map(node => node.getText(file)).join('\n')}
        }`);
        // The viewer rejects *every* ingress-prefixed header. Its stricter
        // check subsumes the gateway-only allowlist and saves a second pass.
        const gateway = statement.body.statements.find(node => ts.isForOfStatement(node) && node.expression.getText(file) === 'Object.keys(result)');
        if (!gateway || !gateway.getText(file).includes("startsWith('x-opensight-ingress-')")) throw Error('EDGE_SOURCE_CHANGED');
        text = text.replace(gateway.getText(file), '');
      }
      if (statement.name.text === 'validateViewerRequest') {
        const loop = statement.body.statements[1];
        if (!ts.isForOfStatement(loop) || loop.expression.getText(file) !== 'Object.entries(record(request.headers))') throw Error('EDGE_SOURCE_CHANGED');
        text = text.replace(statement.body.statements[0].getText(file), 'const request = record(raw);')
          .replace(loop.getText(file), '').replace('headers(values)', 'headers(request.headers)');
        // Unsupported paths must not spend the CloudFront regex budget scanning
        // large browser headers first. All edge denials remain the same 403.
        if (!text.includes('const path = publicPath(request.uri);')) throw Error('EDGE_SOURCE_CHANGED');
        text = text.replace('const path = publicPath(request.uri);', '')
          .replace('const request = record(raw);', 'const request = record(raw); const path = publicPath(request.uri);');
      }
      selected.push(text);
    }
    if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) {
      const name = declaration.name.getText(file);
      if (!variables.includes(name)) continue;
      if (name === 'singleton') {
        if (!ts.isNewExpression(declaration.initializer) || declaration.initializer.expression.getText(file) !== 'Set' || declaration.initializer.arguments?.length !== 1) throw Error('EDGE_SOURCE_CHANGED');
        const entries = declaration.initializer.arguments[0];
        if (!ts.isArrayLiteralExpression(entries) || entries.elements.some(e => !ts.isStringLiteral(e))) throw Error('EDGE_SOURCE_CHANGED');
        selected.push(`const singleton = {${entries.elements.map(e => `${JSON.stringify(e.text)}:1`).join(',')}};`);
      } else selected.push(`const ${declaration.getText(file)};`);
    }
  }
  if (selected.length !== functions.length + variables.length) throw Error('EDGE_SOURCE_CHANGED');
  const v1 = ts.createSourceFile('v1-route-contract.ts', await readFile(new URL('../../packages/api/src/v1-route-contract.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const contract = v1.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === 'serverlessV1Methods');
  if (!contract) throw Error('EDGE_SOURCE_CHANGED');
  // CloudFront has a very small CPU budget. Fold this shared grammar's constant
  // regex templates at build time instead of compiling them on every request.
  const identifier = contract.body.statements[0];
  if (!ts.isVariableStatement(identifier) || identifier.declarationList.declarations.length !== 1) throw Error('EDGE_SOURCE_CHANGED');
  const declaration = identifier.declarationList.declarations[0];
  if (declaration.name.getText(v1) !== 'id' || !ts.isStringLiteral(declaration.initializer)) throw Error('EDGE_SOURCE_CHANGED');
  let grammar = contract.getText(v1).replace(/^export /, '').replace(identifier.getText(v1), '');
  let folded = 0;
  const visit = node => {
    if (ts.isNewExpression(node) && node.expression.getText(v1) === 'RegExp') {
      const template = node.arguments?.[0];
      if (node.arguments.length !== 1 || !template || !ts.isTemplateExpression(template)
        || template.templateSpans.some(span => span.expression.getText(v1) !== 'id')) throw Error('EDGE_SOURCE_CHANGED');
      const pattern = template.head.text + template.templateSpans.map(span => declaration.initializer.text + span.literal.text).join('');
      if (!pattern.startsWith('^/api/v1/')) throw Error('EDGE_SOURCE_CHANGED');
      grammar = grammar.replace(node.getText(v1), '/' + pattern.replaceAll('/', '\\/') + '/'); folded++;
    }
    if (ts.isStringLiteral(node) && node.text.startsWith('/') && !node.text.startsWith('/api/v1/')) {
      // The literal delimiter in path.split('/') is not a route. A regex
      // separator can exhaust CloudFront's instruction budget on long IDs.
      const call = node.parent;
      if (node.text !== '/' || !ts.isCallExpression(call) || call.expression.getText(v1) !== 'path.split'
        || call.arguments.length !== 1 || call.arguments[0] !== node) throw Error('EDGE_SOURCE_CHANGED');
    }
    ts.forEachChild(node, visit);
  };
  visit(contract);
  if (!folded || grammar.includes('new RegExp')) throw Error('EDGE_SOURCE_CHANGED');
  // Dispatch by the first literal path component. Derive each bucket from the
  // folded contract, retaining the original order within every bucket.
  const foldedFile = ts.createSourceFile('folded.ts', grammar, ts.ScriptTarget.Latest, true);
  const foldedFunction = foldedFile.statements[0], buckets = new Map();
  function firstComponents(pattern) {
    if (!pattern.startsWith('^/api/v1/')) throw Error('EDGE_SOURCE_CHANGED');
    const tail = pattern.slice(9);
    if (!tail.startsWith('(?:')) {
      const m = /^([a-z-]+)(?:\/|\$)/.exec(tail);
      if (!m) throw Error('EDGE_SOURCE_CHANGED');
      return [m[1]];
    }
    let depth = 1, start = 3; const parts = [];
    for (let i = start; i < tail.length; i++) {
      if (tail[i] === '\\') { i++; continue; }
      if (tail[i] === '(') depth++;
      if (tail[i] === ')') depth--;
      if (depth === 0 || depth === 1 && tail[i] === '|') {
        const m = /^([a-z-]+)(?:\/|$)/.exec(tail.slice(start, i));
        if (!m) throw Error('EDGE_SOURCE_CHANGED');
        parts.push(m[1]); start = i + 1;
        if (depth === 0) return parts;
      }
    }
    throw Error('EDGE_SOURCE_CHANGED');
  }
  const ordered = [];
  for (const statement of foldedFunction.body.statements) {
    if (ts.isReturnStatement(statement) && statement.expression?.getText(foldedFile) === 'undefined') continue;
    if (!ts.isIfStatement(statement) || statement.elseStatement) throw Error('EDGE_SOURCE_CHANGED');
    const families = new Set();
    const inspect = node => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
        inspect(node.left); inspect(node.right); return;
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
        && node.left.getText(foldedFile) === 'path' && ts.isStringLiteral(node.right)) {
        const m = /^\/api\/v1\/([a-z-]+)(?:\/|$)/.exec(node.right.text);
        if (!m) throw Error('EDGE_SOURCE_CHANGED');
        families.add(m[1]); return;
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === 'test' && ts.isRegularExpressionLiteral(node.expression.expression)
        && node.arguments.length === 1 && node.arguments[0].getText(foldedFile) === 'path') {
        const literal = node.expression.expression.getText(foldedFile);
        if (!literal.endsWith('/')) throw Error('EDGE_SOURCE_CHANGED');
        for (const family of firstComponents(literal.slice(1, -1).replaceAll('\\/', '/'))) families.add(family);
        return;
      }
      throw Error('EDGE_SOURCE_CHANGED');
    };
    inspect(statement.expression);
    if (!families.size) throw Error('EDGE_SOURCE_CHANGED');
    const text = statement.getText(foldedFile);
    ordered.push({ text, families });
    for (const family of families) {
      if (!buckets.has(family)) buckets.set(family, []);
      buckets.get(family).push(text);
    }
  }
  // Statements spanning several families would otherwise be duplicated into
  // every bucket they touch. Hoist them above the switch instead (one copy).
  // This is semantics-preserving only while each multi-family statement is
  // path-disjoint from the family statements of its families — true today
  // (exact paths, and the shares pattern whose suffix no family statement
  // matches) and guarded by the edge-viewer tests, which run the generated
  // handler against the shared grammar. The 10 KB CloudFront code budget
  // (#462) no longer fits the duplicated form.
  const hoisted = ordered.filter(({ families }) => families.size > 1);
  for (const { text, families } of hoisted) for (const family of families) {
    const bucket = buckets.get(family);
    bucket.splice(bucket.indexOf(text), 1);
    if (!bucket.length) buckets.delete(family);
  }
  grammar = `function serverlessV1Methods(path) {
    if (path.indexOf('/api/v1/') !== 0) return undefined;
    ${hoisted.map(({ text }) => text).join('\n')}
    switch (path.slice(8).split('/')[0]) {
      ${[...buckets].map(([family, statements]) => `case ${JSON.stringify(family)}: ${statements.join('\n')} return;`).join('\n')}
    }
  }`;
  const mcp = await readFile(new URL('../../packages/api/src/mcp/paths.ts', import.meta.url), 'utf8');
  const mcpFile = ts.createSourceFile('mcp-paths.ts', mcp, ts.ScriptTarget.Latest, true);
  const mcpPath = mcpFile.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === 'isMcpPublicPath');
  if (!mcpPath) throw Error('EDGE_SOURCE_CHANGED');
  selected.unshift(mcpPath.getText(mcpFile).replace(/^export /, ''), grammar);
  const adapted = selected.join('\n').replaceAll('singleton.has(name)', '(singleton[name] === 1)').replaceAll('Object.hasOwn(', 'Object.prototype.hasOwnProperty.call(')
    .replaceAll('new URL(origin).host', '__OPENSIGHT_HOST__');
  // Runtime 2.0 provides native Buffer.byteLength. URI encoding plus regex
  // replacement exhausted live edge CPU for ordinary browser header sets.
  const wrapper = `function MetadataError(code, status) { this.code = code; this.status = status; }
function handler(event) {
  try {
    const request = event.request;
    // D-32: the managed policy also supplies this metadata before the function.
    // It has no identity authority in viewer-function mode, including when forged.
    delete request.headers['cloudfront-viewer-address'];
    // Every API behavior enforces HTTPS before forwarding to the origin.
    validateViewerRequest({ headers: request.headers, uri: request.uri, method: request.method, querystring: request.querystring, protocol: 'https' }, __OPENSIGHT_ORIGIN__);
    if (!event.viewer || typeof event.viewer.ip !== 'string' || !/^[a-fA-F0-9:.]{3,45}$/.test(event.viewer.ip)) denied();
    request.headers['x-opensight-ingress-peer'] = { value: event.viewer.ip };
    return request;
  } catch (_) {
    return { statusCode: 403, statusDescription: 'Forbidden', headers: { 'cache-control': { value: 'no-store' } } };
  }
}`;
  // Shorten private identifiers through the parser, never inside strings,
  // regexes or property names. Keep the tested public function entry points.
  const names = [...functions.filter(name => name !== 'validateViewerRequest'), ...variables, 'isMcpPublicPath', 'MetadataError'];
  const aliases = new Map(names.map((name, i) => [name, '$' + i.toString(36)]));
  const shorten = context => {
    const visit = node => {
      // Match the folded v1 identifier shorthand in the other path checks.
      // In flagless JS regexes \w is exactly ASCII letters, digits and '_'.
      if (ts.isRegularExpressionLiteral(node) && node.text.endsWith('/') && node.text.includes('[A-Za-z0-9_-]')) {
        return ts.factory.createRegularExpressionLiteral(node.text.replaceAll('[A-Za-z0-9_-]', '[\\w-]'));
      }
      if (ts.isShorthandPropertyAssignment(node) && aliases.has(node.name.text)) return ts.factory.createPropertyAssignment(node.name, ts.factory.createIdentifier(aliases.get(node.name.text)));
      if (ts.isIdentifier(node) && aliases.has(node.text)
        && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
        && !(ts.isPropertyAssignment(node.parent) && node.parent.name === node)) return ts.factory.createIdentifier(aliases.get(node.text));
      return ts.visitEachChild(node, visit, context);
    };
    return node => ts.visitNode(node, visit);
  };
  // Preserve the global entry points and literal route grammar. Minify
  // local identifiers and whitespace with the existing pinned ES5 toolchain.
  const js = ts.transpileModule(`${adapted}\n${wrapper}`, { compilerOptions: {
    target: ts.ScriptTarget.ES5, module: ts.ModuleKind.None, removeComments: true,
  }, transformers: { before: [shorten] } }).outputText;
  const output = transformSync(js, { target: 'es5', minifyWhitespace: true, minifyIdentifiers: true, minifySyntax: true }).code;
  if (Buffer.byteLength(output) > 9900 || /\b(?:require|URL|Set)\s*\(|(?:^|\n)\s*(?:import|export)\s|\bexports\.|\bBuffer\.(?!byteLength\()|Object\.hasOwn/.test(output)) throw Error(`EDGE_RUNTIME_UNSUPPORTED (${Buffer.byteLength(output)} bytes)`);
  return '// Generated by build-edge.mjs from the shared ingress boundary. No secrets.\n' + output;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = await edgeSource();
  for (const outputPath of outputPaths) {
    if (process.argv.includes('--check')) { if (await readFile(outputPath, 'utf8') !== code) throw Error('EDGE_GENERATED_FILE_STALE'); }
    else await writeFile(outputPath, code);
  }
  console.log(`CloudFront viewer boundary: ${Buffer.byteLength(code)} bytes.`);
}
