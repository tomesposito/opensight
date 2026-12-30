import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { serving } from './v1-helpers.mjs';
import { authFixture, decode32 } from './hosted-helpers.mjs';
import { totp } from '../dist/auth-crypto.js';
import { identityCollisions } from '../dist/identity-operator.js';

const query = (f, sql, params) => f.db.transaction(c => c.query(sql, params));
const report = '/api/host/identity-collisions';
const operator = f => ({ Authorization: 'Operator ' + f.config.operatorKey.toString('base64url') });
const alias = 'alternate@example.test';
const send = (t, f) => serving(t, f, {}, { clock: f.clock, mailTransport: f.mail });
const mailed = f => f.mail.messages.at(-1).html.match(/#invite=([\w-]+)/)[1];
const response = ({ status, body }) => ({ status, body });

async function collision(t, shared = false) {
  // Legacy store exists before owner migrations run. Only the primary email
  // constraint is missing. Keep the real foreign keys and production DDL.
  const f = await authFixture(t, db => db.transaction(c => c.query(`CREATE TABLE h2_identities (
    subject TEXT PRIMARY KEY, email TEXT NOT NULL, password_hash TEXT, totp_secret TEXT,
    status TEXT NOT NULL, last_step BIGINT NOT NULL DEFAULT -1)`)));
  const email = 'other@example.test', password = randomBytes(24).toString('base64');
  const tenant = await f.provisioning.provision('other', { name: 'Other', displayName: 'Other', administrator: { email, name: 'Second' } });
  const token = mailed(f), { secret } = await f.auth.enroll(token, password, 'peer');
  const code = () => totp(decode32(secret), Math.floor(f.clock() / 30000));
  await f.auth.accept(token, password, code(), 'peer'); f.advance();
  if (shared) {
    await f.provisioning.inviteMember('shared', f.tenant.tenantId, { email, name: 'Second', role: 'author' });
    await f.auth.accept(mailed(f), password, code(), 'peer'); f.advance();
  }
  const [person] = await query(f, 'SELECT subject FROM h2_identities WHERE email = ?', [f.email]);
  const [other] = await query(f, 'UPDATE h2_identities SET email = ? WHERE email = ? RETURNING subject', [f.email, email]);
  await query(f, 'INSERT INTO h2_identity_aliases VALUES (?,?)', [alias, other.subject]);
  return { ...f, survivor: person.subject, other: { ...other, tenant, password, code } };
}

test('#514 only the operator can inventory duplicate primaries, including imports with no workspace', async t => {
  const f = await collision(t, true), request = await send(t, f);
  const { token } = await f.auth.login(alias, f.other.password, f.other.code(), f.other.tenant.tenantId, 'peer');
  await query(f, "INSERT INTO h2_identities (subject,email,status) VALUES ('extra',?,'invited'),('unique','single@example.test','invited')", [f.email.toUpperCase()]);
  const result = await request(report, { headers: operator(f) });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { collisions: [{ email: f.email, identities: [
    { subject: f.survivor, tenantIds: [f.tenant.tenantId] },
    { subject: f.other.subject, tenantIds: [f.tenant.tenantId, f.other.tenant.tenantId].sort() },
    { subject: 'extra', tenantIds: [] },
  ].sort((a, b) => a.subject < b.subject ? -1 : 1) }] });
  assert.deepEqual(await query(f, 'SELECT * FROM h2_identity_merges'), []);
  for (const options of [{}, { token }, { headers: { ...operator(f), Origin: f.config.origin } }]) {
    const denied = response(await request(report, options));
    assert.deepEqual(denied, { status: 403, body: { errorCode: 'OPERATOR_REQUIRED' } });
    assert.deepEqual(denied, response(await request('/api/host/missing', options)));
  }
  assert.equal((await request(report, { method: 'POST', headers: operator(f) })).status, 405);
  await query(f, "UPDATE h2_identities SET email = subject || '@example.test'");
  assert.deepEqual(await identityCollisions(f.db), []);
});
