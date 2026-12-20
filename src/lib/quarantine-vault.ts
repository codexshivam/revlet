import {createCipheriv,createDecipheriv,randomBytes,randomUUID} from 'node:crypto';
import {getStorage} from 'firebase-admin/storage';
import {encryptToken,decryptToken} from '@/lib/security/encryption';
import {prepareCryptoSecrets} from '@/lib/security/secret-loader';
import type {InspectedMessage} from './mail-inspection';
import {validDocumentId} from './migrations/access';

export function seal(message:InspectedMessage,id:string) {
  const key=randomBytes(32);
  const iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key,iv);
  cipher.setAAD(Buffer.from(message.orgId+'/'+id));
  const content=Buffer.concat([iv,cipher.update(JSON.stringify(message)),cipher.final(),cipher.getAuthTag()]);
  const wrapped=encryptToken(key.toString('base64'));
  wrapped.masked='protected';
  return {content,wrapped};
}
export function unseal(orgId:string,id:string,wrapped:ReturnType<typeof encryptToken>,content:Buffer):InspectedMessage {
  const key=Buffer.from(decryptToken(wrapped),'base64');
  const cipher=createDecipheriv('aes-256-gcm',key,content.subarray(0,12));
  cipher.setAAD(Buffer.from(orgId+'/'+id));
  cipher.setAuthTag(content.subarray(-16));
  const message=JSON.parse(Buffer.concat([cipher.update(content.subarray(12,-16)),cipher.final()]).toString());
  if (message.orgId!==orgId) throw Error('Invalid quarantine tenant');
  return message;
}
function file(orgId:string,id:string) {
  if(!validDocumentId(orgId)||!validDocumentId(id))throw Error('Invalid archive');
  const bucket=process.env.FIREBASE_STORAGE_BUCKET||process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET;
  if (!bucket)throw Error('No protected storage configured');
  return getStorage().bucket(bucket).file('mail-quarantine/'+orgId+'/'+id+'.enc');
}
export async function protect(message:InspectedMessage) {
  await prepareCryptoSecrets();
  const id=randomUUID();
  const {content,wrapped}=seal(message,id);
  await file(message.orgId,id).save(content,{resumable:false,validation:'crc32c',
    contentType:'application/octet-stream',preconditionOpts:{ifGenerationMatch:0}});
  return {id,wrapped};
}
export async function openOriginal(orgId:string,vault:Awaited<ReturnType<typeof protect>>) {
  await prepareCryptoSecrets();
  const [data]=await file(orgId,vault.id).download();
  return unseal(orgId,vault.id,vault.wrapped,data);
}
