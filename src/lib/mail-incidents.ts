import { createHash } from 'node:crypto';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';
import { validDocumentId } from '@/lib/migrations/access';

const hash = (v:unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const expires = (now:number) => Timestamp.fromMillis(now + 30*86400000);
export async function acceptSecurityEvent(input: Record<string,unknown>) {
  const {orgId,actorUid,kind,messageId,device} = input;
  const login = kind === 'login';
  if (!validDocumentId(orgId) || !validDocumentId(actorUid) ||
      (!login && kind !== 'phishing' && kind !== 'spam') ||
      (login ? typeof device !== 'string' || !/^[a-f0-9]{16}$/.test(device)
        : typeof messageId !== 'string' || !/^[A-Za-z0-9_-]{1,255}$/.test(messageId))) return null;
  const org = adminDb.collection('organizations').doc(orgId);
  const actor = org.collection('mailUsers').doc(actorUid);
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const key = login ? hash([actorUid,device,Math.floor(now/60000)]) : hash([kind,actorUid,messageId]);
  const incident = org.collection('mailSecurityEvents').doc(key);
  return adminDb.runTransaction(async tx=>{
    const [tenant,user,prior] = await tx.getAll(org,actor,incident);
    if (!tenant.get('mailServiceActive') || tenant.get('status') === 'suspended' || user.get('status') !== 'active' ||
        user.get('primaryEmail') !== input.actorEmail) return null;
    if (prior.exists) return {status:prior.get('status')};
    const known = Array.isArray(user.get('recentMailClients')) ? user.get('recentMailClients') as string[] : [];
    const client = hash([orgId,actorUid,device]);
    const changed = login && known.length>0 && !known.includes(client);
    const status = login && !changed ? 'Recorded' : 'Open';
    const category = login ? changed ? 'New sign-in client' : 'Sign-in' : kind === 'phishing' ? 'Phishing report' : 'Spam report';
    if (login) tx.update(actor,{recentMailClients:[client,...known.filter(v=>v!==client)].slice(0,12)});
    tx.create(incident,{category,status,createdAt,actorUid,actorEmail:input.actorEmail,
      ...(!login ? {messageId} : {}), expireAt:expires(now)});
    tx.create(org.collection('mailAuditLogs').doc(),{actorUid,actorEmail:input.actorEmail,
      action:login ? changed ? 'NEW_MAIL_CLIENT' : 'MAIL_SIGN_IN' : kind === 'phishing' ? 'PHISHING_REPORTED' : 'SPAM_REPORTED',
      target:key,createdAt,timestamp:Timestamp.fromMillis(now),expireAt:expires(now)});
    return {status};
  });
}
export async function dnsAlert(orgId:string,domain:string,status:string,at:string) {
  const org = adminDb.collection('organizations').doc(orgId);
  await org.collection('mailSecurityEvents').doc(hash([domain,at])).create({
    actorEmail:domain,category:status==='healthy'?'DNS recovered':status==='unknown'?'DNS lookup unavailable':'DNS records changed',
    status:status==='healthy'?'Recorded':'Open',createdAt:at,expireAt:expires(Date.parse(at)),
  });
}
