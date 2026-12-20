import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp,readFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshot, recover } from '../scripts/mailbox-recovery.mjs';

test('recover a selected message then the entire mailbox with attachments, original folders and replay protection',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mail-restore-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const archive=join(dir,'snapshot.enc'),key=randomBytes(32);
  const mailboxIds={inbox:true,custom:true};
  const fixture=[Buffer.from('Subject: confidential\r\n\r\noriginal body'),Buffer.from('Content-Disposition: attachment; filename="test.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n'+randomBytes(1024).toString('base64'))];
  const folders=[{id:'inbox',name:'Inbox',role:'inbox'},{id:'custom',name:'Projects',parentId:'inbox'}];
  const rows=fixture.map((bytes,n)=>({id:'id'+n,blobId:String(n),size:bytes.length,mailboxIds,receivedAt:new Date().toISOString(),keywords:{$seen:true}}));
  const blobs:Buffer[]=fixture.slice();
  const api={
    address:'test@example.test',accountId:'one',origin:'https://mail.example.test',
    download:async(id:string)=>blobs[Number(id)],
    upload:async(bytes:Buffer)=>String(blobs.push(bytes)-1),
    async call(name:string,p:any) {
      if(name==='Mailbox/get')return {list:folders.slice(),state:'ok'};
      if(name==='Mailbox/set'){folders.push({...p.create.recovered,id:'custom'});return {created:{recovered:{id:'custom'}}}}
      if(name==='Email/query')return {ids:rows.map(x=>x.id),total:rows.length,position:0,queryState:'1'};
      if(name==='Email/get')return {list:rows.filter(x=>p.ids.includes(x.id)),state:'same'};
      if(name==='Email/import'){
        const id='restored'+rows.length;
        rows.push({...p.emails.restored,id,size:blobs[Number(p.emails.restored.blobId)].length});
        return {created:{restored:{id}}};
      }
      throw Error(name);
    },
  };
  assert.equal((await snapshot(api,archive,key)).count,2);
  assert.equal((await readFile(archive)).includes('confidential'),false);
  rows.length=0;folders.pop();blobs.length=0;
  await assert.rejects(recover(archive,key,{...api,accountId:'two'}));
  await assert.rejects(recover(archive,randomBytes(32),api));
  assert.equal(rows.length,0);
  assert.equal((await recover(archive,key,api,'id1')).imported,1);
  assert.deepEqual(blobs[0],fixture[1]);
  assert.equal((await recover(archive,key,api)).imported,1);
  assert.equal((await recover(archive,key,api)).skipped,2);
  assert.deepEqual(blobs[1],fixture[0]);
  assert.equal(folders.length,2);
  assert.equal(rows.length,2);
});
