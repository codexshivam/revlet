import {createHash} from 'node:crypto';
import {Timestamp} from 'firebase-admin/firestore';
import {adminDb} from '@/firebase/admin';
import {evaluateInbound,rules} from './mail-protection';
import {recordEvent} from './mail-event-store';
import {validDocumentId} from './migrations/access';
import {z} from 'zod';

export async function inboundProtection(payload:Record<string,any>) {
  const {context,envelope,message}=payload;
  const sender=String(envelope.from?.address||'').trim().toLowerCase();
  const from=message.headers.find((h:unknown)=>Array.isArray(h) && String(h[0]).toLowerCase()==='from');
  const value=String(from?.[1]||'').slice(0,1024);
  const parts=value.match(/^\s*"?([^"<>]*)"?\s*<([^<>]+)>\s*$/);
  const claimed=(parts?.[2]||value).trim().toLowerCase();
  if (!sender && !claimed) return false;
  const domains=Array.from(new Set<string>(envelope.to.map((v:any)=>String(v.address).toLowerCase().split('@')[1])));
  if (domains.length>100 || !domains.every(d=>d && /^[a-z0-9.-]+$/.test(d))) throw Error('Invalid envelope');
  const bindings=await adminDb.getAll(...domains.map(d=>adminDb.collection('mailDomainBindings').doc(d)));
  let denied=0;
  for (const binding of bindings) {
    const orgId=binding.get('orgId');
    if (!validDocumentId(orgId)) continue;
    const org=adminDb.collection('organizations').doc(orgId);
    const tenant=await org.get();
    if (!tenant.exists || tenant.get('domain')!==binding.id || !tenant.get('mailServiceActive')) continue;
    const settings=tenant.get('mailProtection');
    if (!settings) continue;
    const policy=rules.parse({...settings,forwards:[],paused:false,burst:0});
    const decision=evaluateInbound(policy,binding.id,sender,claimed,parts?.[1]||'',String(context.client?.ip||''));
    if (!decision.reason) continue;
    if (decision.blocked) denied++;
    const now=Date.now();
    const id=createHash('sha256').update(JSON.stringify([sender,claimed,context.queue?.id || Math.floor(now/60000),decision.reason])).digest('hex');
    await org.collection('mailSecurityEvents').doc(id).create({category:decision.reason,status:'Open',
      actorEmail:z.string().email().safeParse(claimed).success ? claimed : sender || '<>',
      gateway:decision.gateway,recognized:decision.listed,createdAt:new Date(now).toISOString(),
      expireAt:Timestamp.fromMillis(now+30*86400000)}).catch(e=>{if(e.code!==6)throw e});
    if (decision.blocked && domains.length===1) {
      await recordEvent(orgId,{channel:'MX',sender:sender||'<>',at:new Date(now).toISOString(),
        recipients:[],status:'Rejected',traceId:id,eventId:'blocked-source'});
    }
  }
  // DATA is one SMTP decision. Never reject another tenant's mail based on a single tenant policy.
  return denied===domains.length;
}
