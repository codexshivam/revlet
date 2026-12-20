import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {scan,rescan} from '../src/lib/mail-inspection';
import {seal,unseal} from '../src/lib/quarantine-vault';
import {envelope} from '../src/lib/quarantine-release';

const fixture={orgId:'alpha',actorUid:'alice',senderEmail:'alice@alpha.test',subject:'Fixture',
  bodyText:'private content',bodyHtml:'',attachments:[],to:['bob@beta.test'],bcc:['hidden@alpha.test'],
  recipients:['bob@beta.test','hidden@alpha.test']};

test('scanner requires a valid receipt for the submitted bytes',async t=>{
  process.env.REVLET_SCAN_SECRET=randomBytes(32).toString('hex');
  const data=Buffer.from('fixture');
  const sha256=createHash('sha256').update(data).digest('hex');
  let response=Response.json({sha256,verdict:'clean'});
  t.mock.method(globalThis,'fetch',async()=>response);
  assert.equal(await scan(data),true);
  response=Response.json({sha256,verdict:'blocked'});
  assert.equal(await scan(data),false);
  response=Response.json({sha256,verdict:'clean'});
  await assert.rejects(scan(Buffer.from('different')),/Unverified/);
  response=new Response(null,{status:503});
  await assert.rejects(scan(data),/unavailable/);
  assert.equal(await rescan({...fixture,attachments:[{name:'bad.exe',bytes:'YQ=='}]}),false);
});
test('vault binds the organization, record and original bytes',()=>{
  process.env.TOKEN_ENCRYPTION_SECRET=randomBytes(32).toString('hex');
  const {content,wrapped}=seal(fixture,'record');
  assert.deepEqual(unseal('alpha','record',wrapped,content),fixture);
  assert.throws(()=>unseal('beta','record',wrapped,content));
  assert.throws(()=>unseal('alpha','another',wrapped,content));
  content[15]^=1;
  assert.throws(()=>unseal('alpha','record',wrapped,content));
});
test('release preserves blind envelope recipients and rejects ambiguous addresses',()=>{
  const result=envelope(fixture);
  assert.deepEqual(result.addresses,fixture.recipients);
  assert.deepEqual(result.to,fixture.to);
  assert.throws(()=>envelope({...fixture,bcc:[]}));
  assert.throws(()=>envelope({...fixture,cc:fixture.bcc}));
});
