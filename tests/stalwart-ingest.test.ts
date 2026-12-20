import test from 'node:test';
import assert from 'node:assert/strict';
import {accountName,ingestReference,localEvidence,matchesDocument} from '../src/lib/stalwart-ingest';
test('only recent final delivery evidence with visible recipients is searchable',()=>{
  const createdAt=new Date().toISOString();
  const event={createdAt,type:'message-ingest.ham',data:{accountId:1,documentId:32}};
  const ref=ingestReference(event)!;
  assert.equal(ref.accountId,'b');
  assert.equal(accountName(32),'ba');
  assert.ok(matchesDocument(accountName(2**32+32),32));
  for(const type of ['message-ingest.imap-append','message-ingest.jmap-append','message-ingest.duplicate','message-ingest.error'])
    assert.equal(ingestReference({...event,type}),null);
  const address='user@tenant.test';
  const message={id:'ba',receivedAt:createdAt,bcc:[{email:address}],from:[{email:'sender@example.test'}],subject:'private'};
  assert.equal(localEvidence(ref,address,message),null);
  const visible={...message,cc:[{email:address}]};
  assert.equal(localEvidence(ref,address,{...visible,id:'bb'}),null);
  assert.equal(localEvidence(ref,address,{...visible,receivedAt:'2000-01-01'}),null);
  const result=localEvidence(ref,address,visible)!;
  assert.equal(result.status,'Delivered locally');
  assert.doesNotMatch(JSON.stringify(result),/"bcc":|private/);
});
