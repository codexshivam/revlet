import crypto from 'node:crypto';
import MailComposer from 'nodemailer/lib/mail-composer';
import { getStalwartConfig } from '@/lib/mail-internal';
import { adminDb } from '@/firebase/admin';
import { validDocumentId } from '@/lib/migrations/access';
import { dangerousAttachment } from '@/lib/attachment-safety';

export type HeldFile={name:string;type?:string;size?:number;blobId?:string;cid?:string;disposition?:'inline'|'attachment';content?:Buffer};
export type SourceMessage={orgId:string;actorUid:string;senderEmail:string;subject:string;bodyText:string;bodyHtml:string;
  attachments?:HeldFile[];to?:string[];cc?:string[];bcc?:string[];recipients:string[];rawMime?:string};
export type InspectedMessage=Omit<SourceMessage,'attachments'> & {attachments:Array<Omit<HeldFile,'content'> & {bytes:string}>};
const maximum=24*1024*1024;
export async function scan(bytes:Buffer) {
  const token=process.env.REVLET_SCAN_SECRET?.trim();
  if (!token || bytes.length===0 || bytes.length>maximum) throw Error('Scanner unavailable');
  const origin=new URL(process.env.REVLET_SCAN_ORIGIN || 'https://mx.revlet.me');
  if (origin.protocol!=='https:' || origin.username || origin.password) throw Error('Invalid scan origin');
  const response=await fetch(origin.origin+'/internal/mail-scan',{
    method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/octet-stream'},
    body:new Uint8Array(bytes),redirect:'error',signal:AbortSignal.timeout(15000),cache:'no-store',
  });
  if (!response.ok) throw Error('Scanner unavailable');
  const receipt=await response.json();
  if(receipt.sha256!==crypto.createHash('sha256').update(bytes).digest('hex') ||
      !['clean','blocked'].includes(receipt.verdict)) throw Error('Unverified scan');
  return receipt.verdict==='clean';
}
export function inspectionRequired() {
  return process.env.NODE_ENV==='production' || !!process.env.REVLET_SCAN_SECRET;
}
export async function inspectMessage(input:SourceMessage) {
  const {orgId,actorUid,senderEmail,subject,bodyText,bodyHtml,recipients,to,cc,bcc,rawMime}=input;
  const saved:InspectedMessage={orgId,actorUid,senderEmail,subject,bodyText,bodyHtml,recipients,to,cc,bcc,rawMime,attachments:[]};
  const config=getStalwartConfig();
  let accountId='';
  if (!rawMime && input.attachments?.some(a=>!a.content)) {
    if (!validDocumentId(actorUid) || !config.enabled) throw Error('No mailbox binding');
    const doc=await adminDb.collection('organizations').doc(orgId).collection('mailUsers').doc(actorUid).get();
    accountId=doc.get('stalwartAccountId');
    if (!validDocumentId(accountId) || doc.get('status')!=='active') throw Error('No mailbox binding');
  }
  let total=0;
  for (const file of input.attachments||[]) {
    if (rawMime && !file.content) continue;
    const {name,type,cid,disposition,blobId}=file;
    let data=file.content;
    if (!data) {
      if (!blobId || !/^[a-zA-Z0-9._:-]{1,256}$/.test(blobId) || /^\.{1,2}$/.test(blobId) ||
        !Number.isSafeInteger(file.size) || file.size!<0 || file.size!+total>maximum) throw Error('Missing verified file');
      const res=await fetch(config.baseUrl+'/jmap/download/'+accountId+'/'+encodeURIComponent(blobId)+'/attachment',{
        headers:{Authorization:config.authHeader},redirect:'error',signal:AbortSignal.timeout(10000),cache:'no-store'});
      if (res.status!==200 || (res.headers.has('content-length') && Number(res.headers.get('content-length'))!==file.size)) throw Error('Attachment unavailable');
      data=Buffer.from(await res.arrayBuffer());
      if (file.size!==data.length) throw Error('Attachment changed');
    }
    total+=data.length;
    if(total>maximum) throw Error('Attachment limit');
    saved.attachments.push({name,type,cid,disposition,size:data.length,bytes:data.toString('base64')});
  }
  return {saved,clean:await rescan(saved)};
}

export async function rescan(saved:InspectedMessage) {
  if(saved.attachments.some(dangerousAttachment))return false;
  const bytes=saved.rawMime?Buffer.from(saved.rawMime):await new MailComposer({
    disableFileAccess:true,disableUrlAccess:true,from:saved.senderEmail,subject:saved.subject,
    text:saved.bodyText,html:saved.bodyHtml||undefined,
    attachments:saved.attachments.map(a=>({filename:a.name,contentType:a.type,content:Buffer.from(a.bytes,'base64'),
      contentDisposition:a.disposition,cid:a.cid})),
  }).compile().build();
  if (!saved.rawMime && bytes.length>maximum && saved.attachments.length) {
    if (!await rescan({...saved,attachments:[]})) return false;
    for (const a of saved.attachments) if (a.size && !await scan(Buffer.from(a.bytes,'base64'))) return false;
    return true;
  }
  return scan(bytes);
}

export async function restoreFiles(saved:InspectedMessage,accountId:string) {
  const {baseUrl,authHeader,enabled}=getStalwartConfig();
  if(!enabled || !validDocumentId(accountId))throw Error('Mailbox unavailable');
  const attachments=[];
  for (const a of saved.attachments) {
    const data=Buffer.from(a.bytes,'base64');
    const res=await fetch(baseUrl+'/jmap/upload/'+accountId+'/',{method:'POST',body:new Uint8Array(data),
      headers:{Authorization:authHeader,'Content-Type':'application/octet-stream'},redirect:'error',signal:AbortSignal.timeout(15000)});
    if(!res.ok)throw Error('Could not restore attachment');
    const uploaded=await res.json();
    if(uploaded.accountId!==accountId || !uploaded.blobId || uploaded.size!==data.length || a.size!==data.length)
      throw Error('Attachment upload mismatch');
    attachments.push({blobId:uploaded.blobId,type:a.type||'application/octet-stream',name:a.name,
      disposition:a.disposition||'attachment',...(a.cid?{cid:a.cid}:{})});
  }
  return attachments;
}
