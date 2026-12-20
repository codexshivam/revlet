// Fetch one encrypted generation, authenticate manifests and optionally verify
// each blob without persisting plaintext. Run only on an isolated recovery runner.
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {restore} from './restore-blobs.mjs';
const cwd=fileURLToPath(new URL('../../revlet-website/',import.meta.url));
const aws=(args)=>execFileSync('aws',['kms',...args,'--region','ap-south-1','--output','text'],{encoding:'utf8'}).trim();
const key=aws(['describe-key','--key-id','alias/revlet-mail-recovery','--query','KeyMetadata.Arn']);
const read=path=>execFileSync('npx',['--no-install','wrangler','r2','object','get','revlet-mail-backups/mail-recovery/'+path,'--remote','--pipe'],
  {cwd,env:{...process.env,WRANGLER_HIDE_BANNER:'true'},maxBuffer:16*1024*1024,stdio:['ignore','pipe','ignore']});
async function main() {
  const [day,mode]=process.argv.slice(2);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !['sample','full'].includes(mode)) throw Error();
  const daily=JSON.parse(read('daily/'+day+'/complete.json').toString());
  if (daily.day!==day || !daily.runs?.length) throw Error();
  let count=0,size=0;
  for (const entry of mode==='sample'?daily.runs.slice(0,1):daily.runs) {
    if(!/^[a-f0-9-]{36}$/.test(entry.run)) throw Error();
    const result=await restore(name=>read(entry.run+'/'+name),receipt=>{
      if(receipt.run!==entry.run || receipt.keyId!==key || !/^[A-Za-z0-9+/=]+$/.test(receipt.wrapped)) throw Error();
      return Buffer.from(aws(['decrypt','--key-id',key,'--ciphertext-blob',receipt.wrapped,'--cli-binary-format','base64',
        '--encryption-algorithm','RSAES_OAEP_SHA_256','--query','Plaintext']),'base64');
    },async(_entry,blocks)=>{ for await(const block of blocks)block.fill(0); });
    if(result.count!==entry.count || result.size!==entry.total)throw Error();
    count+=result.count;
    size+=result.size;
    console.log('Authenticated objects',count,'bytes',size);
  }
}
main().catch(()=>{console.error('Could not verify the complete selection');process.exitCode=1;});
