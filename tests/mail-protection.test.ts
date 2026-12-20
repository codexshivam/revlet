import test from 'node:test';
import assert from 'node:assert/strict';
import {rules,evaluateInbound,burstState} from '../src/lib/mail-protection';

test('sender exceptions never override denials or employee and domain warnings',()=>{
  const p=rules.parse({deny:['example.net'],allow:['friend@example.net'],gateways:['192.0.2.1'],
    protectedNames:['Jane Doe'],forwards:[],burst:10,paused:false});
  const check=(from:string,name='')=>evaluateInbound(p,'example.org','source@outside.test',from,name,'192.0.2.1');
  const blocked=check('friend@example.net');
  assert.ok(blocked.blocked && blocked.listed && blocked.gateway);
  assert.equal(check('test@example.org').reason,'Own-domain sender mismatch');
  assert.equal(check('test@examplle.org').reason,'Similar sender domain');
  assert.equal(check('test@outside.test','JANE\u200b DOE').reason,'Protected name mismatch');
  assert.equal(check('test@outside.test').reason,null);
  assert.ok(!rules.safeParse({...p,gateways:['*']}).success);
});
test('account recipient burst limits reset by UTC minute',()=>{
  const first=burstState(null,10000,9,10);
  assert.ok(!burstState(first,20000,1,10).exceeded);
  assert.ok(burstState(first,59000,2,10).exceeded);
  assert.ok(!burstState(first,60000,2,10).exceeded);
  assert.ok(!burstState(first,59000,50,0).exceeded);
});
