import { execFileSync } from 'node:child_process';
import { readFile, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { webcrypto } from 'node:crypto';

export async function restore(read,unwrap,write) {
  const receipt = JSON.parse(Buffer.from(await read('complete.json')).toString());
  if (receipt.version !== 1 || !/^[a-f0-9-]{36}$/.test(receipt.run)) throw Error('Invalid receipt');
  const key = await webcrypto.subtle.importKey('raw',await unwrap(receipt),{name:'AES-GCM'},false,['decrypt']);
  async function get(name) {
    const obj = new Uint8Array(await read(name));
    return Buffer.from(await webcrypto.subtle.decrypt({name:'AES-GCM',iv:obj.subarray(0,12),
      additionalData:Buffer.from('mail-recovery/'+receipt.run+'/'+name)},key,obj.subarray(12)));
  }
  const manifest = JSON.parse((await get('manifest')).toString());
  if (manifest.run !== receipt.run || manifest.entries.length !== receipt.count || manifest.total !== receipt.total)
    throw Error('Receipt mismatch');
  let size = 0, next = 0;
  for (const entry of manifest.entries) {
    if (next !== entry.first || !Number.isSafeInteger(entry.end) || entry.end > receipt.parts) throw Error('Invalid range');
    let written = 0;
    async function* blocks() {
      while (next < entry.end) {
        const part = await get(String(next++));
        written += part.length;
        yield part;
      }
    }
    await write(entry, blocks());
    if (written !== entry.size) throw Error('Incomplete object');
    size += written;
  }
  if (size !== receipt.total || next !== receipt.parts) throw Error('Incomplete recovery');
  return {size,count:manifest.entries.length,at:manifest.started};
}

async function main() {
  const [, , source,target,keyId] = process.argv;
  if (!keyId || !source || !target) throw Error('Specify generation directory, new destination and expected KMS key ARN');
  await mkdir(target,{mode:0o700});
  const index = await open(join(target,'index.jsonl'),'wx',0o600);
  try {
    let n = 0;
    const summary = await restore(name=>readFile(join(source,name)),receipt=>{
      if (receipt.keyId !== keyId || !/^[A-Za-z0-9+/=]+$/.test(receipt.wrapped)) throw Error('Unexpected recovery key');
      return Buffer.from(execFileSync('aws',['kms','decrypt','--key-id',keyId,'--region','ap-south-1',
        '--ciphertext-blob',receipt.wrapped,'--cli-binary-format','base64','--encryption-algorithm','RSAES_OAEP_SHA_256',
        '--query','Plaintext','--output','text'],{encoding:'utf8'}).trim(),'base64');
    },async(entry,chunks)=>{
      const file = String(n++);
      const out = await open(join(target,file),'wx',0o600);
      try { for await (const chunk of chunks) await out.writeFile(chunk); }
      finally { await out.close(); }
      await index.writeFile(JSON.stringify({file,key:entry.key,size:entry.size})+'\n');
    });
    console.log(summary);
  } finally { await index.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(()=>{ console.error('Recovery failed. Discard partial output.');process.exitCode=1; });
