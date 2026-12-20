import test from 'node:test';
import assert from 'node:assert/strict';
import { adminDb } from '../src/firebase/admin';
import { indexEvent, retentionMs } from '../src/lib/mail-events';
import { projectTrace } from '../src/lib/mail-trace';
import { POST } from '../src/app/api/mail/v1/delivery-events/route';

const sample = {
  traceId:'queue-19', eventId:'attempt-1', at:new Date().toISOString(), sender:'Sender@example.test',
  recipients:['target@example.test'], channel:'MX', status:'Delivered locally', messageId:'mail-1@example.test',
  tls:'TLSv1.3', smtp:'250 2.0.0', scan:'clean', dkim:'pass',
};
test('delivery event terms, expiration, retry deduplication and redaction', () => {
  const {key,data} = indexEvent(sample);
  assert.equal(indexEvent({...sample,at:new Date().toISOString()}).key,key);
  assert.notEqual(indexEvent({...sample,eventId:'attempt-2'}).key,key);
  assert.equal(data.expireAt.getTime(),Date.parse(sample.at)+retentionMs);
  assert.ok(data.terms.includes('sender@example.test'));
  assert.ok(data.terms.includes('delivered locally'));
  for (const extra of [{body:'private'},{bcc:['secret']},{smtp:'250 private'},{at:'2001-01-01T00:00:00Z'}])
    assert.throws(()=>indexEvent({...sample,...extra}));
  const row = projectTrace('events',key,{...data,body:'private'});
  assert.equal(row.id,'queue-19');
  assert.ok(row.evidence?.some(([label,value])=>label==='TLS' && value==='TLSv1.3'));
  assert.doesNotMatch(JSON.stringify(row),/private/);
});

test('ingress accepts only authenticated, scoped single-recipient events', async t => {
  const old = process.env.REVLET_DELIVERY_EVENT_SECRET;
  process.env.REVLET_DELIVERY_EVENT_SECRET='fixture';
  t.after(()=>{if(old===undefined) delete process.env.REVLET_DELIVERY_EVENT_SECRET; else process.env.REVLET_DELIVERY_EVENT_SECRET=old;});
  const writes = new Set<string>();
  const doc = (path:string):any => ({
    collection:(name:string)=>collection(path+'/'+name),
    get:async()=>({ get:(key:string)=>({orgId:'tenant',domain:'example.test',mailServiceActive:true} as any)[key] }),
    create:async()=>{if(writes.has(path)) throw {code:6}; writes.add(path);},
  });
  const collection = (path:string):any => ({doc:(id:string)=>doc(path+'/'+id)});
  t.mock.method(adminDb,'collection',collection);
  const post = (extra:object={}, token='fixture') => POST(new Request('https://example.test',{
    method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify({...sample,...extra})}));
  assert.equal((await post({},'invalid')).status,401);
  assert.equal((await post({orgId:'wrong'})).status,400);
  assert.equal((await post({recipients:['a@example.test','b@second.test']})).status,400);
  assert.equal((await post({recipients:['b@second.test']})).status,409);
  assert.equal((await post()).status,204);
  assert.equal((await post()).status,204);
  assert.equal(writes.size,1);
  assert.match([...writes][0],/^organizations\/tenant\/mailDeliveryEvents\//);
});

import { forwardDeliveryEvent } from '../scripts/forward-delivery-event';
test('spool forwarder waits for explicit acknowledgement and rejects unexpected fields locally', async () => {
  const raw = JSON.stringify(sample);
  let calls = 0;
  const send: typeof fetch = async (_url, init) => {
    assert.equal(init?.redirect,'error');
    assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer fixture');
    calls++;
    return new Response(null,{status:calls === 1 ? 503 : 204});
  };
  await assert.rejects(forwardDeliveryEvent(JSON.stringify({...sample,subject:'private'}),'fixture',send));
  await assert.rejects(forwardDeliveryEvent(raw,'fixture',send));
  await forwardDeliveryEvent(raw,'fixture',send);
  assert.equal(calls,2);
});
