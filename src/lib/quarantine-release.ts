import {NextRequest} from 'next/server';
import {POST as reserve, PATCH as update} from '@/app/api/mail/v1/quota/route';
import {loadRuntimeSecret} from '@/lib/security/secret-loader';
import {createSesSubmissionMarker} from '@/lib/ses-submission';
import {adminDb} from '@/firebase/admin';
import {rescan,restoreFiles,type InspectedMessage} from './mail-inspection';
import {validDocumentId} from './migrations/access';
import {openOriginal} from './quarantine-vault';
import {z} from 'zod';

export function envelope(saved:InspectedMessage) {
  const list=z.array(z.string().email().max(320)).max(50);
  const to=list.parse(saved.to||[]),cc=list.parse(saved.cc||[]),bcc=list.parse(saved.bcc||[]);
  const recipientSet=new Set(list.parse(saved.recipients));
  const explicit=new Set([...to,...cc,...bcc]);
  if (!explicit.size || explicit.size!==recipientSet.size || [...explicit].some(v=>!recipientSet.has(v)) ||
      bcc.some(v=>to.includes(v)||cc.includes(v))) throw Error('Unverifiable envelope');
  return {to,cc,bcc,addresses:[...explicit]};
}

export async function prepareRelease(orgId:string,sender:string,accountId:string,vault:Parameters<typeof openOriginal>[1]) {
  const saved=await openOriginal(orgId,vault);
  if (saved.senderEmail!==sender || !validDocumentId(saved.actorUid)) throw Error('Invalid archive');
  const actor=await adminDb.collection('organizations').doc(orgId).collection('mailUsers').doc(saved.actorUid).get();
  if (actor.get('status')!=='active' || actor.get('primaryEmail')!==sender || actor.get('stalwartAccountId')!==accountId)
    throw Error('Sender is no longer authorized');
  const {to,cc,addresses}=envelope(saved);
  if (!await rescan(saved)) throw Error('Rescan failed');
  const files=await restoreFiles(saved,accountId);
  const secret=(await loadRuntimeSecret('REVLET_MAIL_INTERNAL_SECRET')).current;
  if(!secret) throw Error('Reservation unavailable');
  const submissionId='release_'+vault.id;
  const req=(data:Record<string,unknown>,method:string)=>new NextRequest('https://app.revlet.me/api/mail/v1/quota',
    {method,headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},body:JSON.stringify({orgId,submissionId,...data})});
  const quota=await reserve(req({ownerEmail:sender,actorUid:saved.actorUid,fromEmail:sender,recipients:addresses,
    recipientCount:addresses.length,visibleRecipients:[...to,...cc]},'POST'));
  if (!quota.ok) throw Error('Unable to reserve quota');
  const result=await quota.json();
  if (result.idempotentReplay && result.submissionRecord?.submissionStatus!=='failed') throw Error('Reconciliation required');
  return {saved,to,cc,addresses,files,marker:createSesSubmissionMarker(orgId,submissionId,secret),
    finalize:async(id?:string)=>{
      const response=await update(req({submissionStatus:id?'submitted':'failed',jmapSubmissionId:id},'PATCH'));
      if(!response.ok) throw Error('Unconfirmed release status');
    }};
}
