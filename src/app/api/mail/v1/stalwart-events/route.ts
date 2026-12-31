import { matchesBearer } from '@/lib/mail-app-passwords';
import { adminDb } from '@/firebase/admin';
import { callStalwartJmap } from '@/lib/mail-internal';
import { ingestReference, localEvidence, matchesDocument } from '@/lib/stalwart-ingest';
import { storeEvent } from '@/lib/mail-event-store';
import { validDocumentId } from '@/lib/migrations/access';
import { createHmac } from 'node:crypto';
import { dispatchAgentWebhooks } from '@/lib/agent-webhooks';
import { recordAgentActivity } from '@/lib/email/agents';

export const maxDuration=60;
async function project(input:unknown) {
  const ref=ingestReference(input);
  if (!ref) return false;
  const {accountId,at}=ref;
  const accounts=await callStalwartJmap([['x:Account/get',{accountId:'b',ids:[accountId],properties:['id','emailAddress']},'a']]);
  if (accounts[0]?.[0]!=='x:Account/get') throw Error('Directory unavailable');
  const entry=accounts[0][1].list?.find((a:any)=>a.id===accountId);
  const address=entry?.emailAddress?.toLowerCase();
  if (!address || !/^[^@/\s]+@[a-z0-9.-]+$/.test(address)) return false;
  const domain=address.split('@')[1];
  const binding=await adminDb.collection('mailDomainBindings').doc(domain).get();
  const orgId=binding.get('orgId');
  if (!validDocumentId(orgId) || binding.get('createdAt')?.toMillis?.()>Date.parse(at)) return false;
  const org=adminDb.collection('organizations').doc(orgId);
  const [tenant,users]=await Promise.all([org.get(),org.collection('mailUsers').where('primaryEmail','==',address).limit(2).get()]);
  const orgDomain=String(tenant.get('mailDomain') || tenant.get('domain') || '').toLowerCase();
  if (users.size!==1 || users.docs[0].get('status')!=='active' ||
    users.docs[0].get('stalwartAccountId')!==accountId || orgDomain!==domain ||
    !tenant.get('mailServiceActive') || String(tenant.get('status') || '').toLowerCase()==='suspended') return false;
  const filter={after:new Date(Date.parse(at)-300000).toISOString(),before:new Date(Date.parse(at)+300000).toISOString()};
  const query=await callStalwartJmap([['Email/query',{accountId,filter,limit:100},'q']]);
  if (query[0]?.[0]!=='Email/query' || query[0][1].accountId!==accountId) throw Error('Query unavailable');
  const id=query[0][1].ids.find((s:string)=>matchesDocument(s,ref.document));
  if (!id) return false;
  const fields=['id','threadId','to','cc','from','subject','preview','keywords','mailboxIds','messageId','receivedAt'];
  const get=await callStalwartJmap([['Email/get',{accountId,ids:[id],properties:fields},'m']]);
  if (get[0]?.[0]!=='Email/get' || get[0][1].accountId!==accountId) throw Error('Metadata unavailable');
  const message=get[0][1].list?.[0];
  if (message?.id!==id) return false;
  const data=localEvidence(ref,address,message);
  if (data) await storeEvent(orgId,data);
  const userDoc = users.docs[0];
  if (!ref.spam && userDoc.get('accountType') === 'agent' && userDoc.get('agentId')) {
    const agentId = String(userDoc.get('agentId'));
    const senderEmail = message.from?.[0]?.email || '';
    const subject = message.subject || '';
    await Promise.allSettled([
      recordAgentActivity({
        orgId,
        agentId,
        inboxId: userDoc.id,
        inboxEmail: address,
        action: 'email.received',
        status: 'ok',
        summary: `Received email in ${address}${senderEmail ? ` from ${senderEmail}` : ''}`,
        metadata: { from: senderEmail, subject, emailId: id, threadId: message.threadId || id },
      }),
      dispatchAgentWebhooks({
        orgId,
        agentId,
        event: 'email.received',
        inboxId: userDoc.id,
        inboxEmail: address,
        data: {
          emailId: id,
          threadId: message.threadId || id,
          from: senderEmail,
          fromName: message.from?.[0]?.name || '',
          subject,
          preview: message.preview || '',
          receivedAt: message.receivedAt || at,
        },
      }),
    ]);
  }
  // Notify only after verifying the actual mailbox and its inbox membership.
  // This also covers Bcc delivery, which has no visible recipient header.
  if (!ref.spam && !message.keywords?.['$seen'] && process.env.MAIL_DELIVERY_WEBHOOK_SECRET) {
    const boxes=await callStalwartJmap([['Mailbox/get',{accountId,ids:null,
      properties:['id','role','unreadEmails']},'b']]);
    const inbox=boxes[0]?.[0]==='Mailbox/get' && boxes[0][1].accountId===accountId
      ? boxes[0][1].list?.find((b:any)=>b.role==='inbox') : null;
    if (!inbox) throw Error('Inbox metadata unavailable');
    if (message.mailboxIds?.[inbox.id]) {
      const body=JSON.stringify({kind:'mail',orgId,userId:users.docs[0].id,emailId:id,
        threadId:message.threadId || id,senderName:message.from?.[0]?.name || '',
        senderEmail:message.from?.[0]?.email || '',subject:message.subject || '',
        preview:message.preview || '',important:message.keywords?.['$flagged'] === true,unreadCount:inbox.unreadEmails});
      const timestamp=String(Date.now());
      const signature=createHmac('sha256',process.env.MAIL_DELIVERY_WEBHOOK_SECRET)
        .update(`${timestamp}.${body}`).digest('hex');
      const target=process.env.MAIL_DELIVERY_WEBHOOK_URL || 'https://mail.revlet.me/api/webhooks/mail-delivery';
      if (!target.startsWith('https://')) throw Error('Invalid push endpoint');
      const result=await fetch(target,{method:'POST',redirect:'error',headers:{
        'Content-Type':'application/json','x-revlet-timestamp':timestamp,'x-revlet-signature':signature,
      },body,signal:AbortSignal.timeout(15000)});
      if (!result.ok) throw Error('Push delivery unavailable');
    }
  }
  return Boolean(data);
}

export async function POST(req:Request) {
  if (!matchesBearer(req.headers.get('authorization'),process.env.REVLET_STALWART_EVENTS_SECRET))
    return new Response(null,{status:401});
  const raw=await req.text();
  if (Buffer.byteLength(raw)>1048576) return new Response(null,{status:413});
  let events;
  try {events=JSON.parse(raw).events;} catch {return new Response(null,{status:400});}
  if (!Array.isArray(events) || events.length>250) return new Response(null,{status:400});
  try {
    let recorded=0;
    for(let i=0;i<events.length;i+=4) {
      const results=await Promise.all(events.slice(i,i+4).map(project));
      recorded+=results.filter(Boolean).length;
    }
    if (recorded<events.length) console.warn('Unattributed mailbox events',{count:events.length-recorded});
    return new Response(null,{status:204});
  } catch {return new Response(null,{status:503});}
}
