'use server';
import {adminDb} from '@/firebase/admin';
import {allowedDomains,validDocumentId} from '@/lib/migrations/access';
import {assertActiveMailDomainBinding,reserveMailRoutingChange} from '@/lib/mail-internal';
import {syncStalwartGroupPrincipal} from '@/lib/email/groups';
import {rules,type Protection} from '@/lib/mail-protection';
import {assertStepUpMfa,verifyUserOrgAccess} from './auth-helper';
import {invalidateOrgCache} from '@/lib/cache/upstash';
import {Timestamp} from 'firebase-admin/firestore';

async function access(token:string,id:string) {
  if (!validDocumentId(id)) throw Error('Invalid organization');
  const auth=await verifyUserOrgAccess(token,id,undefined,'Security: Admin',{fresh:true});
  if (allowedDomains(auth.domainScope)) throw Error('Organization-wide permission required');
  const domain=await assertActiveMailDomainBinding(id,auth.orgData);
  return {auth,domain,org:adminDb.collection('organizations').doc(id)};
}
export async function readProtection(token:string,id:string) {
  const {org,domain}=await access(token,id);
  const [snap,groups]=await Promise.all([org.get(),org.collection('mailGroups').select('groupEmail','memberEmails').get()]);
  const settings=rules.parse({deny:[],allow:[],gateways:[],protectedNames:[],...snap.get('mailProtection'),
    forwards:snap.get('mailApprovedForwardingAddresses')||[],burst:snap.get('mailActorBurstLimit')||0,
    paused:Boolean(snap.get('mailOutboundPaused'))});
  return {settings,revision:snap.get('mailProtectionRevision')||0,routes:groups.docs.flatMap(doc=>
    (doc.get('memberEmails')||[]).filter((email:string)=>email.split('@')[1]!==domain)
    .map((email:string)=>String(doc.get('groupEmail'))+' → '+email)) as string[]};
}
export async function saveProtection(token:string,id:string,changes:Protection,revision:number,stepUp:string) {
  const {auth,domain,org}=await access(token,id);
  assertStepUpMfa(auth.uid,stepUp);
  const {forwards,burst,paused,...policy}=rules.parse(changes);
  if (forwards.some(v=>v.split('@')[1]===domain)) throw Error('Only external exceptions are allowed');
  const release=await reserveMailRoutingChange(id);
  try {
    const before=await org.get();
    if ((before.get('mailProtectionRevision')||0)!==revision) throw Error('Refresh settings');
    const old=before.get('mailApprovedForwardingAddresses')||[];
    const revoked=old.filter((v:string)=>!forwards.includes(v.toLowerCase()));
    if (revoked.length) {
      const groups=await org.collection('mailGroups').get();
      for (const doc of groups.docs) {
        const {name,groupEmail,memberEmails}=doc.data();
        if (!Array.isArray(memberEmails) || groupEmail.split('@')[1]!==domain) throw Error('Invalid routing record');
        const retained=memberEmails.filter(v=>!revoked.includes(v.toLowerCase()));
        if (retained.length===memberEmails.length) continue;
        await syncStalwartGroupPrincipal({groupEmail,name,memberEmails:retained});
        await doc.ref.update({memberEmails:retained,updatedAt:new Date().toISOString()},{lastUpdateTime:doc.updateTime});
      }
    }
    await adminDb.runTransaction(async tx=>{
      const current=await tx.get(org);
      if ((current.get('mailProtectionRevision')||0)!==revision || current.get('domain')!==domain ||
        current.get('mailOutboundPaused')!==before.get('mailOutboundPaused')) throw Error('Concurrent change');
      tx.update(org,{mailApprovedForwardingAddresses:forwards,mailProtection:policy,mailProtectionRevision:revision+1,
        mailActorBurstLimit:burst,mailOutboundPaused:paused});
      const now=Timestamp.now();
      tx.create(org.collection('mailAuditLogs').doc(),{actorUid:auth.uid,action:'MAIL_PROTECTION_UPDATED',target:id,
        createdAt:now.toDate().toISOString(),timestamp:now,expireAt:Timestamp.fromMillis(Date.now()+30*86400000),
        metadata:{burst,paused,revoked:revoked.length,deny:policy.deny.length,allow:policy.allow.length}});
    });
    await invalidateOrgCache(id);
  } finally {await release();}
}
