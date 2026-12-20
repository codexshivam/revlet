import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

async function run() {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  assert.match(host||'',/^127\.0\.0\.1:\d+$/);
  const projectId = 'demo-revlet-release';
  const db=getFirestore(initializeApp({projectId}));
  process.env.REVLET_DELIVERY_EVENT_SECRET=randomUUID();
  const {POST}=await import('../src/app/api/mail/v1/delivery-events/route');
  const event={traceId:'q',eventId:'one',channel:'MX',status:'Delivered locally',at:new Date().toISOString(),sender:'sender@outside.test'};
  const post=async (domain:string,extra={})=>(await POST(new Request('https://api.example.test',{
    method:'POST',headers:{Authorization:'Bearer '+process.env.REVLET_DELIVERY_EVENT_SECRET},
    body:JSON.stringify({...event,recipients:['visible@'+domain],...extra})}))).status;
  for(const orgId of ['alpha','beta']){
    const domain=orgId+'.test';
    await db.doc('organizations/'+orgId).set({mailServiceActive:true,domain});
    await db.doc('mailDomainBindings/'+domain).set({orgId});
    assert.equal(await post(domain),204);
    assert.equal(await post(domain),204);
    assert.equal(await post(domain,{orgId:'other'}),400);
    const rows=await db.collection('organizations/'+orgId+'/mailDeliveryEvents').get();
    assert.equal(rows.size,1);
    assert.deepEqual(rows.docs[0].get('recipients'),['visible@'+domain]);
    const res=await fetch('http://'+host+'/v1/projects/'+projectId+'/databases/(default)/documents/'+rows.docs[0].ref.path);
    assert.equal(res.status,403);
  }
  await db.doc('mailDomainBindings/alpha.test').update({orgId:'beta'});
  assert.equal(await post('alpha.test'),409);
  assert.equal(await post('unknown.test'),404);
  const {acceptSecurityEvent}=await import('../src/lib/mail-incidents');
  const actor={orgId:'alpha',actorUid:'one',actorEmail:'one@alpha.test'};
  await db.doc('organizations/alpha/mailUsers/one').set({status:'active',primaryEmail:actor.actorEmail});
  const eventData={...actor,kind:'phishing',messageId:'a1'};
  assert.equal(await acceptSecurityEvent({...eventData,orgId:'beta'}),null);
  await Promise.all([acceptSecurityEvent(eventData),acceptSecurityEvent(eventData)]);
  const incidents=db.collection('organizations/alpha/mailSecurityEvents');
  assert.equal((await incidents.get()).size,1);
  assert.equal((await acceptSecurityEvent({...actor,kind:'login',device:'1234567890123456'}))?.status,'Recorded');
  assert.equal((await acceptSecurityEvent({...actor,kind:'login',device:'1234567890123457'}))?.status,'Open');
  assert.equal((await incidents.get()).size,3);
  if (process.env.FIREBASE_STORAGE_EMULATOR_HOST) {
    const storageHost=process.env.FIREBASE_STORAGE_EMULATOR_HOST;
    assert.match(storageHost,/^127\.0\.0\.1:\d+$/);
    const bucket=projectId+'.appspot.com';
    process.env.FIREBASE_STORAGE_BUCKET=bucket;
    process.env.TOKEN_ENCRYPTION_SECRET=randomUUID();
    const {persistQuarantine}=await import('../src/lib/mail-quarantine');
    const {openOriginal}=await import('../src/lib/quarantine-vault');
    const original={orgId:'alpha',actorUid:'one',senderEmail:actor.actorEmail,subject:'Fixture',
      to:['visible@beta.test'],bcc:['hidden@beta.test'],recipients:['visible@beta.test','hidden@beta.test'],
      bodyText:'private original',bodyHtml:'',attachments:[{name:'fixture.txt',bytes:'YQ==',size:1}]};
    const id=await persistQuarantine({...original,sender:original.senderEmail,original,reason:'DLP',matchedRule:'fixture'});
    const row=await db.doc('organizations/alpha/mailQuarantine/'+id).get();
    assert.equal(row.get('vault.id'),id);
    assert.equal(row.get('releaseBlocked'),false);
    assert.doesNotMatch(JSON.stringify(row.data()),/hidden@|private original|YQ==/);
    assert.deepEqual(await openOriginal('alpha',row.get('vault')),original);
    await assert.rejects(openOriginal('beta',row.get('vault')));
    const object=encodeURIComponent('mail-quarantine/alpha/'+id+'.enc');
    const denied=await fetch('http://'+storageHost+'/v0/b/'+bucket+'/o/'+object+'?alt=media');
    assert.ok([401,403].includes(denied.status));
    console.log('Private quarantine object, tenant separation and archive round trip passed');
  }
  await db.terminate();
  console.log('Two tenants, duplicate delivery, private records, binding conflicts and unknown domains passed');
}
run().catch(e=>{console.error(e);process.exitCode=1});
