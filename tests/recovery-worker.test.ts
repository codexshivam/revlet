import test from 'node:test';
import assert from 'node:assert/strict';
import { capture } from '../infrastructure/mail-recovery/worker.mjs';
import { restore } from '../scripts/restore-blobs.mjs';
test('independent recovery of paginated encrypted blobs, partial captures and tamper refusal',async()=>{
  const keys = await crypto.subtle.generateKey({name:'RSA-OAEP',hash:'SHA-256',modulusLength:3072,publicExponent:new Uint8Array([1,0,1])},true,['wrapKey','unwrapKey','decrypt']);
  const original = [Buffer.from('fixture body'),Buffer.alloc(4200000,123),Buffer.alloc(0)];
  const store = new Map<string,Buffer>();
  const env = {
    PUBLIC_KEY:Buffer.from(await crypto.subtle.exportKey('spki',keys.publicKey)).toString('base64'),
    SOURCE:{
      list:async({cursor='0'})=>({objects:[{key:cursor,size:original[+cursor].length,etag:'v1'}],truncated:+cursor<2,cursor:String(+cursor+1)}),
      get:async(k:string,{range}:any)=>Object.assign(new Response(original[+k].subarray(range.offset,range.offset+range.length)),{etag:'v1'}),
    },
    VAULT:{put:async(k:string,data:Uint8Array)=>{store.set(k,Buffer.from(data));return {size:data.byteLength}}},
  };
  const result = await capture(env);
  const prefix = 'mail-recovery/'+result.run+'/';
  const run = ()=>restore((name:string)=>store.get(prefix+name),async({wrapped}:any)=>
    crypto.subtle.decrypt({name:'RSA-OAEP'},keys.privateKey,Buffer.from(wrapped,'base64')),
    async({key}:any,blocks:AsyncIterable<Buffer>)=>{
      const output:Buffer[]=[];
      for await(const b of blocks) output.push(b);
      assert.deepEqual(Buffer.concat(output),original[+key]);
    });
  assert.equal((await run()).count,3);
  assert.ok(!store.get(prefix+'0')!.includes('fixture body'));
  store.get(prefix+'0')![12]^=1;
  await assert.rejects(run());
  env.SOURCE.get=async()=>{throw Error('source changed')};
  await assert.rejects(capture(env,'failed'));
  assert.equal(store.has('mail-recovery/failed/complete.json'),false);
});

import {tick} from '../infrastructure/mail-recovery/worker.mjs';
test('daily capture resumes from the checkpoint and publishes once',async()=>{
  const keys = await crypto.subtle.generateKey({name:'RSA-OAEP',hash:'SHA-256',modulusLength:2048,publicExponent:new Uint8Array([1,0,1])},true,['wrapKey','unwrapKey']);
  const map = new Map<string,string>();
  let pages = 0;
  const env = {
    PUBLIC_KEY:Buffer.from(await crypto.subtle.exportKey('spki',keys.publicKey)).toString('base64'),
    SOURCE:{list:async({cursor}:any)=>{pages++;return {objects:[{key:cursor||'first',size:0}],truncated:!cursor,cursor:'next'}}},
    VAULT:{
      get:async(k:string)=>map.has(k)?{json:()=>JSON.parse(map.get(k)!)}:null,
      put:async(k:string,data:any)=>{map.set(k,data);return {size:data.byteLength}},
    },
  };
  const at=Date.parse('2026-12-20T21:00:00Z');
  const key='mail-recovery/daily/2026-12-20/complete.json';
  assert.equal((await tick(env,at)).done,false);
  assert.equal(map.has(key),false);
  assert.equal((await tick(env,at)).done,true);
  assert.equal(JSON.parse(map.get(key)!).runs.length,2);
  assert.equal((await tick(env,at)).done,true);
  assert.equal(pages,2);
});
