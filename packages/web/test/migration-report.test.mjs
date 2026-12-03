import test from 'node:test';
import assert from 'node:assert/strict';
import { loadQsBundle, serializeImportReport, projectDefinition, convertDefinition } from '@opensight/bundle-parser';
import { importBundle, importBundleFile, exportBundle, upgradeLegacyReport } from '../build/test/bundle-authoring.js';
import { authorReducer, emptyDraft, parseDraft, serializeDraft } from '../build/test/authoring.js';
import { buildAuthorQuery } from '../build/test/author-query.js';
const fixture = new URL('../../../fixtures/real-bundle-sample/TotalDeathByCountry.sanitized.qs', import.meta.url);
test('the existing file-import path accepts extractor JSON and preserves all members', async () => {
  const source = await loadQsBundle(fixture), bytes = new TextEncoder().encode(JSON.stringify(source));
  const draft = await importBundleFile({ name: 'bundle.json', size: bytes.length, arrayBuffer: async () => bytes.buffer });
  assert.deepEqual(draft.bundle.original, source);
  assert.equal(draft.bundle.report.length, 4);
  assert.deepEqual(exportBundle(draft), source);
});
test('observed sanitized QuickSight export retains originals and reports structural per-asset coverage', async () => {
  const source = await loadQsBundle(fixture), draft = importBundle(source);
  const report = serializeImportReport(draft.bundle.report);
  assert.equal(report.schemaVersion, 1); assert.equal(report.assets.length, source.members.length);
  assert.deepEqual(exportBundle(draft), source);
  for (const a of report.assets) {
    assert.ok(a.coverage.total > 0);
    assert.equal(a.coverage.clean.count + a.coverage.convertedDifferently.count + a.coverage.failedClosed.count, a.coverage.total);
    assert.ok(Math.abs(a.coverage.clean.share + a.coverage.convertedDifferently.share + a.coverage.failedClosed.share - 1) < 1e-10);
    assert.ok(a.findings.every(f => f.kind === `${f.location}:${f.construct}`));
  }
  assert.doesNotMatch(JSON.stringify(report), /arn:|TotalDeath|DataSetArn|columnName/);
  assert.ok(report.assets.some(a => a.coverage.convertedDifferently.count > 0));
  assert.ok(report.assets.some(a => a.findings.some(f => f.code === 'REMAP_REQUIRED')));
});
test('Describe-shaped anomaly and unsupported narrative stay blocked with stable fingerprints', () => {
  const definition = { DataSetIdentifierDeclarations: [{ Identifier: 'foreign', DataSetArn: 'arn:example:dataset/synthetic' }], Sheets: [{ SheetId: 's', Visuals: [{ InsightVisual: { VisualId: 'v', DataSetIdentifier: 'foreign', InsightConfiguration: { Computations: [{ Anomaly: { ComputationId: 'a' } }], CustomNarrative: { Narrative: 'private-narrative' } } } }] }] };
  const resource = { resourceType: 'analysis', analysisId: 'synthetic', name: 'private-title', definition: convertDefinition(definition) };
  const source = { members: [{ path: 'analysis/synthetic.json', resource }] };
  const draft = importBundle(source), report = serializeImportReport(draft.bundle.report);
  const anomaly = report.assets[0].findings.find(f => f.kind === 'visual:anomaly');
  assert.equal(anomaly.outcome, 'failed-closed');
  assert.equal(report.assets[0].findings.find(f => f.kind === 'visual:customNarrative').outcome, 'failed-closed');
  assert.equal(buildAuthorQuery(draft.sheets[0].visuals[0]), null);
  assert.deepEqual(exportBundle(draft), source);
  assert.doesNotMatch(JSON.stringify(report), /private|foreign|arn:/);
  assert.deepEqual(convertDefinition(projectDefinition(resource.definition)), resource.definition);
});
const legacySource = () => ({ members: [{ path: 'analysis/source.json', resource: { resourceType: 'analysis', analysisId: 'source', name: 'Synthetic', definition: {
  dataSetIdentifierDeclarations: [{ identifier: 'data', dataSetArn: 'urn:synthetic:data' }], sheets: [{ sheetId: 's', visuals: [{ insightVisual: { visualId: 'v', insightConfiguration: { computations: [{ anomaly: { computationId: 'a' } }] } } }] }] } } }] });
test('pre-334 legacy report entries are rebuilt from the retained bundle at load, preserving author edits (#402)', () => {
  const draft = importBundle(legacySource());
  draft.title = 'Author edited title';
  draft.sheets[0].visuals[0].title = 'Author edited visual';
  const legacy = JSON.parse(JSON.stringify(draft));
  legacy.bundle.report = legacy.bundle.report.map(({ path, name, messages }) => ({ path, name, messages }));
  const loaded = upgradeLegacyReport(parseDraft(JSON.stringify(legacy)));
  assert.equal(loaded.title, 'Author edited title');
  assert.equal(loaded.sheets[0].visuals[0].title, 'Author edited visual');
  assert.deepEqual(loaded.bundle.report.map(r => r.messages), draft.bundle.report.map(r => r.messages));
  const report = serializeImportReport(loaded.bundle.report);
  assert.equal(report.assets.length, 1);
  assert.ok(report.assets[0].coverage.total > 0);
  assert.ok(report.assets[0].findings.some(f => f.kind === 'visual:anomaly'));
  // The rebuilt report is current shape: loading it again changes nothing,
  // and validation alone never mutates the caller's draft.
  assert.deepEqual(upgradeLegacyReport(parseDraft(JSON.stringify(loaded))).bundle.report, loaded.bundle.report);
  const untouched = JSON.parse(JSON.stringify(legacy));
  parseDraft(JSON.stringify(untouched));
  assert.deepEqual(untouched.bundle.report, legacy.bundle.report);
});
test('the legacy rebuild describes the import, not later edits: a removed visual keeps its import outcome (#402)', () => {
  const resource = serializeDraft(authorReducer(emptyDraft(), { type: 'add', kind: 'bar' }));
  const fresh = importBundle({ members: [{ path: `analysis/${resource.analysisId}.json`, resource }] });
  assert.equal(fresh.bundle.report[0].findings.find(f => f.kind === 'visual:barChartVisual').outcome, 'clean');
  const edited = authorReducer(fresh, { type: 'remove', id: fresh.sheets[0].visuals[0].id });
  const legacy = JSON.parse(JSON.stringify(edited));
  legacy.bundle.report = legacy.bundle.report.map(({ path, name, messages }) => ({ path, name, messages }));
  const loaded = upgradeLegacyReport(parseDraft(JSON.stringify(legacy)));
  assert.equal(loaded.sheets[0].visuals.length, 0, 'the author edit stands');
  assert.deepEqual(loaded.bundle.report, fresh.bundle.report, 'the report still describes the import');
});
test('a malformed current-shape report is rejected at load, not left for the guide render (#402)', () => {
  const clone = () => JSON.parse(JSON.stringify(importBundle(legacySource())));
  const badAsset = clone(); badAsset.bundle.report[0].asset = 'zero';
  assert.throws(() => parseDraft(JSON.stringify(badAsset)), /Invalid or unsupported author draft/);
  const noFindings = clone(); delete noFindings.bundle.report[0].findings;
  assert.throws(() => parseDraft(JSON.stringify(noFindings)), /Invalid or unsupported author draft/);
  const badCoverage = clone(); badCoverage.bundle.report[0].coverage.total = 999;
  assert.throws(() => parseDraft(JSON.stringify(badCoverage)), /Invalid or unsupported author draft/);
  const wrongMember = clone(); wrongMember.bundle.report[0].resourceType = 'dataset';
  assert.throws(() => parseDraft(JSON.stringify(wrongMember)), /Invalid or unsupported author draft/);
  const arrayLocation = clone(); arrayLocation.bundle.report[0].findings[0].location = ['asset'];
  assert.throws(() => parseDraft(JSON.stringify(arrayLocation)), /Invalid or unsupported author draft/);
  const missingCode = clone(); delete missingCode.bundle.report[0].findings[0].code;
  assert.throws(() => parseDraft(JSON.stringify(missingCode)), /Invalid or unsupported author draft/);
  const nullBucket = clone(); nullBucket.bundle.report[0].coverage.clean = null;
  assert.throws(() => parseDraft(JSON.stringify(nullBucket)), /Invalid or unsupported author draft/);
  const unsafeConstruct = clone(); unsafeConstruct.bundle.report[0].findings[0].construct = 'private-value'; unsafeConstruct.bundle.report[0].findings[0].kind = 'asset:private-value';
  assert.throws(() => parseDraft(JSON.stringify(unsafeConstruct)), /Invalid or unsupported author draft/);
});
test('new unsupported configuration constructs receive new kinds without copying keys or values', () => {
  const make = extra => ({ members: [{ path: 'analysis/a.json', resource: { resourceType: 'analysis', analysisId: 'a', name: 'Synthetic', definition: { dataSetIdentifierDeclarations: [], sheets: [{ sheetId: 's', visuals: [{ barChartVisual: { visualId: 'v', chartConfiguration: { ...extra } } }] }] } } }] });
  const before = serializeImportReport(importBundle(make({})).bundle.report);
  const after = serializeImportReport(importBundle(make({ 'private-option-key': { payload: 'private-value' } })).bundle.report, { previous: before });
  const fresh = after.groups.filter(g => g.newKind);
  assert.equal(fresh.length, 1); assert.match(fresh[0].kind, /^visual:unknown-/);
  assert.equal(after.assets[0].findings.find(f => f.kind === fresh[0].kind).outcome, 'failed-closed');
  assert.doesNotMatch(JSON.stringify(after), /private-option-key|private-value|payload/);
});
