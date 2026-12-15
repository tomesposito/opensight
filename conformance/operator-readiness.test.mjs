import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { staticCsp, attachStaticCspFunction } from '../ops/serverless/static-security-policy.mjs';
import { hostedDemo } from '../ops/serverless/package-sites.mjs';
import { forwardingTemplate } from '../ops/serverless/mail-forwarder-template.mjs';
const { forward, settings, rawMessage, MAX_INPUT } = createRequire(import.meta.url)('../ops/serverless/mail-forwarder.cjs');
const env = { MAIL_SUPPORT: 'support@example.org', MAIL_PRIVACY: 'privacy@example.org', MAIL_SENDER: 'support@example.org', MAIL_DESTINATION: 'owner@example.net', MAIL_BUCKET: 'example-mail' };
const event = () => ({ Records: [{ eventSource: 'aws:ses', ses: { mail: { messageId: 'test-message-1', destination: ['privacy@example.org'] }, receipt: { recipients: ['privacy@example.org'], spamVerdict: { status: 'PASS' }, virusVerdict: { status: 'PASS' } } } }] });
function harness() {
  let stored, sends = 0; const body = Buffer.from('From: adversary@example.net\r\nBcc: stolen@example.net\r\nSubject: forged\r\n\r\nHello');
  const io = { size: async () => body.length, read: async () => body, claim: async (_,__,v) => { if(stored)return false;stored=v;return true; }, receipt: async()=>stored,
    send: async (from,to,raw) => { sends++;assert.equal(from,env.MAIL_SENDER);assert.equal(to,env.MAIL_DESTINATION);assert.deepEqual(Buffer.from(/Content-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+)\r\n--/.exec(raw.toString())[1].replace(/\s/g,''),'base64'),body);return 'sent-id'; }, complete:async(_,__,v)=>{stored=v;} };
  return { io, sends:()=>sends, body };
}
test('contact forwarding sends once to its fixed recipient and preserves the original bytes', async()=>{
  const h=harness();assert.deepEqual(await forward(event(),env,h.io),{state:'sent'});assert.deepEqual(await forward(event(),env,h.io),{state:'duplicate'});assert.equal(h.sends(),1);
  const raw=rawMessage(h.body,settings(env),['privacy@example.org']).toString();assert.doesNotMatch(raw,/^Bcc:/m);assert.doesNotMatch(raw,/^Subject: forged/m);assert.match(raw,/Subject: OpenSight inbound contact/);
});
test('contact forwarding rejects other recipients, malformed events and failed verdicts before storage access',async()=>{
  for(const change of [e=>e.Records[0].ses.receipt.recipients.push('other@example.org'),e=>e.Records[0].ses.mail.messageId='../private',e=>e.Records[0].ses.receipt.spamVerdict.status='FAIL',e=>e.Records[0].ses.receipt.virusVerdict.status='FAIL',e=>e.Records.push(e.Records[0])]){
    const e=event();change(e);await assert.rejects(forward(e,env,{size:()=>{throw Error('unexpected storage read');}}),/MAIL_(EVENT_INVALID|ENVELOPE_DENIED|QUARANTINED)/);
  }
  assert.throws(()=>settings({...env,MAIL_DESTINATION:'victim@example.net\r\nBcc: thief@example.net'}),/MAIL_CONFIGURATION_INVALID/);
});
test('contact forwarding rejects a mixed original envelope before any raw read or send',async()=>{
  // receipt.recipients passes the two-alias check, but mail.destination (the
  // full original list) names a third party: the whole original would be
  // forwarded, so the message must be denied before storage access.
  for(const change of [e=>e.Records[0].ses.mail.destination.push('other@example.org'),e=>e.Records[0].ses.mail.destination=['other@example.org'],e=>delete e.Records[0].ses.mail.destination,e=>e.Records[0].ses.mail.destination=[]]){
    const e=event();change(e);let reads=0,sends=0;
    await assert.rejects(forward(e,env,{size:async()=>{reads++;},read:async()=>{reads++;},send:async()=>{sends++;}}),/MAIL_ENVELOPE_DENIED/);
    assert.equal(reads,0);assert.equal(sends,0);
  }
  // A destination naming both configured aliases (and nothing else) forwards.
  const both=event();both.Records[0].ses.mail.destination=['support@example.org','privacy@example.org'];
  const h=harness();assert.deepEqual(await forward(both,env,h.io),{state:'sent'});assert.equal(h.sends(),1);
});
test('contact size is bounded before download and detects changed objects',async()=>{
  await assert.rejects(forward(event(),env,{size:async()=>MAX_INPUT+1,read:()=>assert.fail('downloaded oversized mail')}),/MAIL_SIZE_LIMIT/);
  const h=harness();h.io.size=async()=>1;await assert.rejects(forward(event(),env,h.io),/MAIL_OBJECT_CHANGED/);assert.equal(h.sends(),0);
});
test('contact ambiguous sends remain claimed and never retry sending',async()=>{
  const h=harness();let calls=0;h.io.send=async()=>{calls++;throw Error('provider may have accepted');};
  await assert.rejects(forward(event(),env,h.io),/MAIL_SEND_RECONCILIATION_REQUIRED/);await assert.rejects(forward(event(),env,h.io),/MAIL_RECONCILIATION_REQUIRED/);assert.equal(calls,1);
});
test('contact concurrent duplicate claims allow only one provider send',async()=>{
  const h=harness();const r=await Promise.allSettled([forward(event(),env,h.io),forward(event(),env,h.io)]);assert.equal(h.sends(),1);assert.ok(r.some(x=>x.status==='fulfilled'&&x.value.state==='sent'));
});
test('forwarding infrastructure scopes receipt authority and retains private mail',()=>{
  const t=forwardingTemplate(),r=t.Resources;assert.equal(t.Parameters.Destination.NoEcho,true);assert.equal(r.Function.Properties.ReservedConcurrentExecutions,1);assert.equal(r.Retry.Properties.MaximumRetryAttempts,0);
  assert.equal(r.MailBucket.DeletionPolicy,'Retain');assert.equal(r.MailBucket.Properties.PublicAccessBlockConfiguration.BlockPublicPolicy,true);
  const policy=r.Role.Properties.Policies[0].PolicyDocument.Statement.find(x=>Array.isArray(x.Action)&&x.Action.includes('ses:SendRawEmail'));assert.deepEqual(policy.Action,['ses:SendEmail','ses:SendRawEmail']);assert.deepEqual(policy.Condition['ForAllValues:StringEquals']['ses:Recipients'],[{Ref:'Destination'}]);
  assert.deepEqual(policy.Resource, [{'Fn::Sub':'arn:${AWS::Partition}:ses:${AWS::Region}:${AWS::AccountId}:identity/${Domain}'},{'Fn::Sub':'arn:${AWS::Partition}:ses:${AWS::Region}:${AWS::AccountId}:identity/${Destination}'}]);
  assert.equal(r.Permission.Properties.Principal,'ses.amazonaws.com');assert.ok(r.Permission.Properties.SourceArn);assert.equal(r.Rule.Properties.Rule.Recipients.length,2);
});
test('static CSP rejects unreviewed origins and permits only exact bounded connect endpoints',()=>{
  const inputs={appOrigin:'https://app.example.org',artifactOrigins:['https://example.s3.us-east-1.amazonaws.com']};const c=staticCsp(inputs);
  assert.equal(c, [
    "default-src 'self'", "script-src 'self' https://us-assets.i.posthog.com", "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:", "font-src 'self' data:", "media-src 'self' blob:", "frame-src 'self'",
    "worker-src 'self' blob:", "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'self'",
    "connect-src 'self' https://app.example.org https://example.s3.us-east-1.amazonaws.com https://us.i.posthog.com",
  ].join('; '));
  assert.doesNotMatch(c, /unsafe-eval|script-src[^;]*unsafe-inline|\*/);
  const maxOrigin = inputs.appOrigin + 'a'.repeat(1783 - c.length);
  assert.equal(staticCsp({ ...inputs, appOrigin: maxOrigin }).length, 1783);
  assert.throws(() => staticCsp({ ...inputs, appOrigin: maxOrigin + 'a' }), /CSP_TOO_LONG/);
  for(const origin of ['http://app.example.org','https://user@app.example.org','https://app.example.org/path','https://*.example.org','https://app.example.org:8443'])assert.throws(()=>staticCsp({...inputs,appOrigin:origin}));
  assert.throws(()=>staticCsp({...inputs,transitionScriptHashes:['sha256-injected; unsafe-inline']}));
});
test('static CSP function preserves all dynamic and existing static associations',()=>{
  const arn='arn:aws:cloudfront::000000000000:function/example-csp';
  const d={DefaultCacheBehavior:{TargetOriginId:'frontend',ResponseHeadersPolicyId:'managed',FunctionAssociations:{Quantity:1,Items:[{EventType:'viewer-request',FunctionARN:'request'}]}},CacheBehaviors:{Items:[{PathPattern:'/assets/*',TargetOriginId:'frontend',ResponseHeadersPolicyId:'managed'},{PathPattern:'/api/*',TargetOriginId:'api'},{PathPattern:'/embed/sessions/*',TargetOriginId:'api',FunctionAssociations:{Quantity:1,Items:[{EventType:'viewer-request',FunctionARN:'api'}]}}]}};
  const n=attachStaticCspFunction(d,arn);
  assert.deepEqual(n.CacheBehaviors.Items.slice(1),d.CacheBehaviors.Items.slice(1));
  assert.equal(n.DefaultCacheBehavior.ResponseHeadersPolicyId,'managed');
  assert.deepEqual(n.DefaultCacheBehavior.FunctionAssociations.Items[0],d.DefaultCacheBehavior.FunctionAssociations.Items[0]);
  assert.equal(n.DefaultCacheBehavior.FunctionAssociations.Quantity,2);
  assert.equal(n.CacheBehaviors.Items[0].FunctionAssociations.Items[0].FunctionARN,arn);
  assert.equal(d.DefaultCacheBehavior.FunctionAssociations.Quantity,1);
  assert.deepEqual(attachStaticCspFunction(n,arn),n);
  assert.throws(()=>attachStaticCspFunction(n,arn+'-other'),/CONFLICT/);
  const lambda=structuredClone(d);lambda.DefaultCacheBehavior.LambdaFunctionAssociations={Items:[{EventType:'viewer-response'}]};
  assert.throws(()=>attachStaticCspFunction(lambda,arn),/CONFLICT/);
  assert.throws(()=>attachStaticCspFunction(d,'invalid'),/ARN_INVALID/);
  const bad=structuredClone(d);bad.CacheBehaviors.Items[0].PathPattern='/api/*';assert.throws(()=>attachStaticCspFunction(bad,arn),/SCOPE_INVALID/);
});
test('static response handler adds CSP without changing body, cookies, status or other headers',()=>{
  const policy=staticCsp({appOrigin:'https://app.example.org'});
  const source=readFileSync(new URL('../ops/serverless/edge-static-response.js',import.meta.url),'utf8').replace('__OPENSIGHT_CSP__',JSON.stringify(policy));
  for(const statusCode of [200,206,301,304]) {
    const response={statusCode,statusDescription:'example',body:{encoding:'text',data:'hello'},cookies:{session:{value:'unchanged'}},headers:{'x-test':{value:'kept'},'content-security-policy':{value:'old'}}};
    const original=structuredClone(response),context={event:{response}};
    const result=runInNewContext(source+'; handler(event)',context);assert.equal(result,response);
    assert.equal(result.headers['content-security-policy'].value,policy);
    delete result.headers['content-security-policy'];delete original.headers['content-security-policy'];assert.deepEqual(result,original);
  }
});
test('hosted demo splits its exact executable bytes without permitting extra or external scripts',()=>{
  const source=Buffer.from('<html><script type="module">const x=1;</script><style>body{}</style></html>'),r=hostedDemo(source);
  assert.equal(r.script.toString(),'const x=1;');assert.match(r.html.toString(),/src="\.\/app.js"/);assert.ok(source.includes('const x=1;'));
  for(const html of ['<html></html>','<script src="https://other.example/a.js"></script>','<script type="module">x()</script><script>alert(1)</script>'])assert.throws(()=>hostedDemo(Buffer.from(html)),/DEMO_SCRIPT_INVALID/);
});
