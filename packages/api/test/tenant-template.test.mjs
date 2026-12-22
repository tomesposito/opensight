import test from 'node:test';
import assert from 'node:assert/strict';
import { convertDefinition } from '@opensight/bundle-parser';
import { h8Fixture, serveH8 } from './h8-helpers.mjs';
import { upload, endpoints, registration } from './source-helpers.mjs';
import { assetDefinition } from './embed-content-helpers.mjs';
import { budgetConfig } from './budget-helpers.mjs';
import { TenantBudgets } from '../dist/budgets.js';
import { TenantMetadata } from '../dist/metadata.js';
import { HostedProvisioning, operatorOperationId } from '../dist/hosted-provisioning.js';
import { hostedConfig } from '../dist/hosted-config.js';
import { HostedSources } from '../dist/hosted-sources.js';
import { HostedData } from '../dist/hosted-data.js';
import { HostedDataRoutes } from '../dist/hosted-data-routes.js';
import { HostedDashboards } from '../dist/hosted-dashboards.js';
import { StubMailTransport } from '../dist/mail.js';
import { changeDashboard, describeDashboard } from '../dist/dashboard-model.js';

const path = '/api/host/tenants/tenant-one/clone';
const input = { name: 'New', displayName: 'New workspace', administrator: { email: 'new@example.test', name: 'New owner' } };
const rule = { id: 'east', principals: [{ type: 'user', id: 'admin' }], predicate: { column: 'region', operator: 'eq', value: 'east' } };
const grants = [{ principal: { type: 'user', id: 'other' }, role: 'viewer' }];
const dataset = { kind: 'dataset', id: 'sales' };
const policy = { datasetId: 'sales', dataSetArn: 'urn:opensight:dataset', rowLevel: true, rowRules: [rule], protectedColumns: ['private'],
  columnGrants: [{ id: 'restricted', principals: [{ type: 'group', id: 'finance' }], column: 'private', effect: 'allow' }] };

async function template(t) {
  const f = await h8Fixture(t), config = hostedConfig(f.env), mail = new StubMailTransport();
  const metadata = new TenantMetadata(f.db, f.db), sources = new HostedSources(metadata, f.env.OPENSIGHT_AUTH_ENCRYPTION_KEY, endpoints);
  const context = (namespaceId = 'one', userId = 'admin') => metadata.authenticate(null, async () => ({ namespaceId, userId }));
  const query = (sql, values) => f.db.transaction(c => c.query(sql, values));
  const source = await sources.upload(await context(), upload({ rowLevel: true, rowRules: [rule] }));
  const definition = assetDefinition('analysis', 'sales');
  const publish = (name, prior) => changeDashboard(prior, {
    kind: 'publish', create: !prior, dashboardId: 'sales', errors: [], publishedAt: new Date().toISOString(),
    source: { id: 'sales', name, definition: convertDefinition(definition.Definition), datasetBindings: { data: dataset } },
    revisions: { mode: 'pinned', recipes: [], metrics: [] },
  }, 'admin');
  const published = publish('Latest', publish('Earlier'));
  definition.Name = 'Unpublished draft';
  definition.Definition.Options = { ExcludedDataSetArns: [policy.dataSetArn] };
  const shared = { grants, folderId: 'sales', datasets: [dataset] };
  await metadata.batch(await context(), [
    ['group', 'finance', { name: 'Finance', userIds: ['other'] }],
    ['folder', 'sales', { name: 'Sales', grants }],
    ['dataset', 'sales', { sources: [{ kind: 'source', id: source.id, ownerId: 'admin' }],
      definition: { DataSet: { Name: 'Sales', DataSetId: 'sales', Arn: policy.dataSetArn, PhysicalTableMap: {
        sales: { RelationalTable: { DataSourceArn: 'urn:old:source' } } } } } }],
    ['policy', 'sales', policy],
    ['analysis', 'sales', { ...shared, definition }],
    ['dashboard', 'sales', { ...shared, definition: describeDashboard(published), published,
      inputGrants: { 2: [{ principal: grants[0].principal, stamp: 'a'.repeat(64), inputs: [{ sourceId: source.id, columns: ['amount'], predicate: null }] }] } }],
  ].map(([kind, id, body]) => ({ key: { kind, id }, body, expectedVersion: 0 })));
  const snapshot = async tenant => Promise.all(['h1_tenants', 'h1_resources', 'h1_links', 'h1_revisions', 'h1_operations', 'h2_memberships']
    .map(table => query(`SELECT * FROM ${table} WHERE tenant_id = ? ORDER BY rowid`, [tenant])));
  const targets = () => query("SELECT * FROM h1_tenants WHERE tenant_id NOT IN ('tenant-one','tenant-two')");
  return { ...f, config, mail, query, snapshot, targets, context, metadata, source, sources, provisioning: new HostedProvisioning(f.db, config, mail) };
}

test('#516 operator clones the latest publication, resolves both copies and resets sharing without copying rows', async t => {
  const f = await template(t);
  const { request, operator } = await serveH8(t, f, { mailTransport: f.mail });
  const before = await f.snapshot('tenant-one');
  const post = { method: 'POST', headers: { ...operator, 'Idempotency-Key': 'once' }, body: input };
  const result = await request(path, post);
  assert.equal(result.status, 201, JSON.stringify(result.body));
  const { namespaceId, tenantId, operationId } = result.body;
  assert.notEqual(tenantId, 'tenant-one');
  assert.notEqual(namespaceId, 'one');
  assert.deepEqual(result.body, { operationId: operatorOperationId('once'), tenantId, namespaceId, action: 'provision', status: 'complete', step: 'active', state: 'active' });
  const [member] = await f.query('SELECT user_id FROM h2_memberships WHERE tenant_id = ?', [tenantId]);
  const owner = member.user_id, ctx = await f.context(namespaceId, owner);
  const one = async kind => {
    const rows = await f.metadata.list(ctx, kind);
    assert.equal(rows.length, 1, kind);
    assert.equal(rows[0].version, 1);
    return rows[0];
  };
  const [user, group, folder, datasetCopy, rules, analysis, dashboard, source] = await Promise.all(
    ['user', 'group', 'folder', 'dataset', 'policy', 'analysis', 'dashboard', 'source'].map(one));
  const ids = [user, group, folder, datasetCopy, rules, analysis, dashboard, source].map(r => r.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.ok(!['sales', 'finance', 'admin', 'other', f.source.id].includes(id));
  assert.deepEqual(group.body, { name: 'Finance', userIds: [] });
  for (const r of [folder, analysis, dashboard]) assert.deepEqual(r.body.grants, [{ principal: { type: 'user', id: owner }, role: 'co-owner' }]);
  assert.equal(dashboard.body.inputGrants, undefined);
  const d = datasetCopy.body.definition.DataSet;
  assert.equal(d.DataSetId, datasetCopy.id);
  assert.equal(d.Arn, `urn:opensight:dataset:${datasetCopy.id}`);
  assert.equal(d.PhysicalTableMap.sales.RelationalTable.DataSourceArn, `urn:opensight:source:${source.id}`);
  assert.equal(rules.body.datasetId, datasetCopy.id);
  assert.equal(rules.body.dataSetArn, d.Arn);
  assert.deepEqual(rules.body.protectedColumns, ['private']);
  assert.deepEqual(rules.body.columnGrants[0].principals, [{ type: 'group', id: group.id }]);
  for (const p of [rules.body, source.body.policy]) {
    assert.equal(p.rowLevel, true);
    assert.notEqual(p.rowRules[0].id, rule.id);
    assert.deepEqual(p.rowRules[0].predicate, rule.predicate);
    assert.deepEqual(p.rowRules[0].principals, [{ type: 'user', id: owner }]);
  }
  assert.deepEqual(datasetCopy.body.sources, [{ kind: 'source', id: source.id, ownerId: owner }]);
  const empty = await f.sources.get(ctx, source.id);
  assert.equal(empty.binding.rowCount, 0);
  assert.deepEqual(await f.sources.payload(ctx, empty), { rows: [] });
  assert.deepEqual(await f.sources.boundedSample(ctx, empty), { rows: [] });
  const ref = { kind: 'dataset', id: datasetCopy.id };
  for (const r of [analysis, dashboard]) {
    assert.equal(r.body.folderId, folder.id);
    assert.deepEqual(r.body.datasets, [ref]);
    assert.equal(r.body.definition.Definition.DataSetIdentifierDeclarations[0].DataSetArn, d.Arn);
  }
  assert.equal(analysis.body.definition.AnalysisId, analysis.id);
  assert.deepEqual(analysis.body.definition.Definition.Options.ExcludedDataSetArns, [d.Arn]);
  assert.equal(dashboard.body.definition.DashboardId, dashboard.id);
  assert.equal(dashboard.body.definition.SourceAnalysisId, analysis.id);
  const data = new HostedData(f.sources, undefined, new TenantBudgets(budgetConfig, c => f.metadata.assertContext(c)));
  const dashboards = new HostedDashboards(new HostedDataRoutes(data), ctx, async () => {});
  const draft = await dashboards.analyses.get(analysis.id);
  assert.equal(draft.name, 'Unpublished draft');
  assert.deepEqual(draft.datasetBindings, { data: ref });
  const record = await dashboards.get(dashboard.id), [version] = record.versions;
  assert.equal(record.versions.length, 1);
  assert.equal(record.latest, 1);
  assert.equal(version.name, 'Latest');
  assert.equal(record.sourceAnalysisId, analysis.id);
  assert.equal(version.sourceAnalysisId, analysis.id);
  assert.equal(version.bindingOwnerId, owner);
  assert.equal(version.publishedBy, owner);
  assert.equal(version.definition.dataSetIdentifierDeclarations[0].dataSetArn, d.Arn);
  assert.deepEqual(version.datasetBindings, { data: ref });
  assert.deepEqual((await dashboards.questionSchema(version)).deniedColumns, ['private']);
  const computed = await dashboards.query(version, version.wireDefinition, 'total');
  assert.deepEqual(computed.rows, [{ amount: null }]);
  assert.deepEqual(await request(path, post), result);
  assert.equal(f.mail.messages.length, 1);
  assert.equal((await f.targets()).length, 1);
  assert.equal((await f.targets())[0].slug, 'new-workspace');
  assert.deepEqual(await f.snapshot('tenant-one'), before);
  assert.equal((await f.query('SELECT COUNT(*) AS n FROM h1_operations WHERE operation_id = ?', [operationId]))[0].n, 1);
  assert.equal((await f.query("SELECT COUNT(*) AS n FROM h8_audit WHERE tenant_id = ? AND action = 'tenant.activated'", [tenantId]))[0].n, 1);
});

test('#516 operator boundary, destination validation, operation conflicts and inactive templates fail closed', async t => {
  const f = await template(t);
  const { request, operator } = await serveH8(t, f, { mailTransport: f.mail });
  const headers = { ...operator, 'Idempotency-Key': 'key' };
  const post = (body = input, h = headers, url = path) => request(url, { method: 'POST', body, headers: h });
  const denied = (result, status, code) => {
    assert.equal(result.status, status, JSON.stringify(result.body));
    assert.equal(result.body.errorCode, code);
  };
  for (const authorization of ['one', 'two', 'Bearer one', 'Operator one']) {
    denied(await post(input, { ...headers, authorization }), 403, 'OPERATOR_REQUIRED');
  }
  denied(await post(input, { ...headers, origin: f.env.OPENSIGHT_PUBLIC_ORIGIN }), 403, 'OPERATOR_REQUIRED');
  denied(await post(input, operator), 400, 'METADATA_INVALID');
  denied(await post({ ...input, tenantId: 'tenant-one' }), 400, 'METADATA_INVALID');
  denied(await post({ ...input, slug: 'Upper case' }), 400, 'METADATA_INVALID');
  denied(await post({ ...input, displayName: ' ' }), 400, 'METADATA_INVALID');
  denied(await post(input, headers, path.replace('tenant-one', 'unknown')), 404, 'TENANT_TEMPLATE_NOT_FOUND');
  await f.query("UPDATE h1_tenants SET state = 'suspended' WHERE tenant_id = 'tenant-two'");
  denied(await post(input, headers, path.replace('tenant-one', 'tenant-two')), 403, 'TENANT_UNAVAILABLE');
  assert.deepEqual(await f.targets(), []);
  assert.equal(f.mail.messages.length, 0);
  const result = await post();
  assert.equal(result.status, 201);
  denied(await post(input, { ...headers, 'Idempotency-Key': 'collision' }), 409, 'TENANT_SLUG_CONFLICT');
  denied(await post({ ...input, slug: 'different' }), 409, 'OPERATION_ID_REUSED');
  denied(await post(input, headers, path.replace('tenant-one', 'tenant-two')), 409, 'OPERATION_ID_REUSED');
  denied(await post(input, headers, '/api/host/tenants'), 409, 'OPERATION_ID_REUSED');
  assert.equal((await f.targets()).length, 1);
  assert.equal(f.mail.messages.length, 1);
});

test('#516 an ID collision during asset insertion rolls back the tenant, invitation and operation and permits clean retry', async t => {
  const f = await template(t);
  const clone = () => f.provisioning.clone('restart', 'tenant-one', input);
  await f.query(`CREATE TRIGGER collide BEFORE INSERT ON h1_resources WHEN NEW.kind = 'folder' BEGIN
    INSERT INTO h1_resources VALUES (NEW.tenant_id, NEW.namespace_id, NEW.kind, NEW.owner_id, NEW.resource_id, NEW.body, NEW.version);
  END`);
  await assert.rejects(clone(), { code: 'METADATA_CONFLICT' });
  assert.deepEqual(await f.targets(), []);
  for (const table of ['h1_operations', 'h2_requests', 'h2_onboarding']) {
    assert.deepEqual(await f.query(`SELECT * FROM ${table} WHERE operation_id = ?`, [operatorOperationId('restart')]), []);
  }
  assert.deepEqual(await f.query('SELECT * FROM h2_invitations'), []);
  assert.equal(f.mail.messages.length, 0);
  await f.query('DROP TRIGGER collide');
  const result = await clone();
  assert.deepEqual(await clone(), result);
  assert.equal((await f.targets()).length, 1);
  assert.equal(f.mail.messages.length, 1);
  for (const kind of ['dataset', 'analysis', 'dashboard', 'policy', 'group', 'folder', 'source']) {
    const rows = await f.query('SELECT resource_id FROM h1_resources WHERE tenant_id = ? AND kind = ?', [result.tenantId, kind]);
    assert.equal(rows.length, 1, kind);
  }
});

test('#516 delivery failure leaves a complete, inactive copy and a restart resumes without reading the template again', async t => {
  const f = await template(t);
  const failed = new HostedProvisioning(f.db, f.config, { configured: true, async send() { throw new Error('mail failed'); } });
  await assert.rejects(failed.clone('resume', 'tenant-one', input), /mail failed/);
  const [target] = await f.targets();
  assert.equal(target.state, 'provisioning');
  const resources = () => f.query('SELECT * FROM h1_resources WHERE tenant_id = ? ORDER BY rowid', [target.tenant_id]);
  const before = await resources();
  assert.equal(before.filter(r => r.kind === 'dashboard').length, 1);
  await f.query("UPDATE h1_tenants SET state = 'suspended' WHERE tenant_id = 'tenant-one'");
  const clone = () => f.provisioning.clone('resume', 'tenant-one', input);
  const result = await clone();
  assert.equal(result.tenantId, target.tenant_id);
  assert.equal(result.step, 'active');
  assert.deepEqual(await clone(), result);
  assert.equal((await f.targets()).length, 1);
  assert.deepEqual(await resources(), before);
  assert.equal(f.mail.messages.length, 1);
});

test('#516 private prepared datasets, unresolved bindings and invalid policies cannot leave partial clones', async t => {
  const f = await template(t);
  const reject = async code => {
    await assert.rejects(f.provisioning.clone('retry', 'tenant-one', input), { code });
    assert.deepEqual(await f.targets(), []);
    assert.equal(f.mail.messages.length, 0);
  };
  const alter = (kind, body) => f.query("UPDATE h1_resources SET body = ? WHERE tenant_id = 'tenant-one' AND kind = ?", [JSON.stringify(body), kind]);
  const analysis = await f.metadata.get(await f.context(), { kind: 'analysis', id: 'sales' });
  await alter('analysis', { ...analysis.body, datasets: [{ kind: 'dataset', id: 'missing' }] });
  await reject('TENANT_TEMPLATE_UNRESOLVED');
  await alter('analysis', { ...analysis.body, folderId: 'missing' });
  await reject('TENANT_TEMPLATE_UNRESOLVED');
  const broken = structuredClone(analysis.body);
  broken.definition.Definition.Options.ExcludedDataSetArns = ['missing'];
  await alter('analysis', broken);
  await reject('TENANT_TEMPLATE_UNRESOLVED');
  await alter('analysis', analysis.body);
  await alter('policy', { ...policy, rowRules: [] });
  await reject('SOURCE_POLICY_REQUIRED');
  await alter('policy', { ...policy, rowRules: [{ ...rule, principals: [{ type: 'user', id: 'other' }] }] });
  await reject('TENANT_TEMPLATE_PRINCIPAL_UNMAPPED');
  await alter('policy', policy);
  await f.metadata.put(await f.context(), { kind: 'prepared-dataset', id: 'recipe', ownerId: 'admin' }, {
    resource: { resourceType: 'dataset', dataSetId: 'recipe', name: 'Private', physicalTableMap: {}, importMode: 'DIRECT_QUERY',
      opensightPrep: { version: 1, input: f.source.id, steps: [] } },
  });
  await reject('TENANT_TEMPLATE_PREPARED_DATASET_PRIVATE');
});

test('#516 multiple datasets sharing a database source resolve to one empty local input without its credentials or endpoint', async t => {
  const f = await template(t);
  const ctx = await f.context('two');
  await f.sources.create(ctx, 'database', registration());
  for (const id of ['a', 'b']) await f.metadata.put(ctx, { kind: 'dataset', id }, {
    definition: { DataSetId: id, Name: id }, sources: [{ kind: 'source', id: 'database', ownerId: 'admin' }],
  });
  const clone = () => f.provisioning.clone('concurrent', 'tenant-two', input);
  const [first, second] = await Promise.all([clone(), clone()]);
  assert.deepEqual(first, second);
  assert.equal(f.mail.messages.length, 1);
  const [target] = await f.targets();
  assert.equal(target.tenant_id, first.tenantId);
  const [user] = await f.query('SELECT user_id FROM h2_memberships WHERE tenant_id = ?', [first.tenantId]);
  const copy = await f.context(first.namespaceId, user.user_id);
  const inputs = await f.metadata.list(copy, 'source');
  assert.equal(inputs.length, 1);
  const [source] = inputs;
  assert.equal(source.body.binding.connectorId, 'file');
  assert.equal(source.body.binding.endpointId, undefined);
  assert.equal(source.body.binding.table, undefined);
  const datasets = await f.metadata.list(copy, 'dataset');
  assert.equal(datasets.length, 2);
  for (const r of datasets) assert.deepEqual(r.body.sources, [{ kind: 'source', id: source.id, ownerId: user.user_id }]);
  assert.deepEqual(await f.sources.payload(copy, await f.sources.get(copy, source.id)), { rows: [] });
});
