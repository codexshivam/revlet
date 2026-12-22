'use server';

import { channels, outcomes } from '@/lib/mail-event-options';
import { FieldPath, Timestamp } from 'firebase-admin/firestore';
import { getRetentionDays, isRetentionEnabled } from '@/lib/compliance';
import { adminDb } from '@/firebase/admin';
import { projectTrace, sources, type Source } from '@/lib/mail-trace';
import { allowedDomains, validDocumentId } from '@/lib/migrations/access';
import { enforceRateLimit } from '@/lib/security/rate-limit';
import { resolveOrgPlanTier } from '@/lib/revenuecat-plans';
import { verifyUserOrgAccess } from './auth-helper';

export async function searchMailTrace(token: string, orgId: string, source: Source, term: string,
  days: number, cursor?: { at: string; id: string },
  filters?: { channel: string; status: string; start: string; end: string }) {
  if (!validDocumentId(orgId) || !sources.includes(source) || typeof term !== 'string' ||
      term.length > 320 || typeof days !== 'number' || !Number.isInteger(days) || days <= 0 || days > 30 ||
      (cursor && (!validDocumentId(cursor.id) || typeof cursor.at !== 'string' || !Number.isFinite(Date.parse(cursor.at))))) {
    throw Error('Invalid search');
  }
  const roles = ['Security: Admin', 'Compliance: Admin'];
  if (source === 'outbound' || source === 'events') roles.push('HelpDesk: Admin', 'Email: Admin');
  const auth = await verifyUserOrgAccess(token, orgId, undefined, roles, { fresh: true });
  const planTier = resolveOrgPlanTier(auth.orgData);
  const allowedDays = planTier === 'pro' ? [1, 3, 7, 14, 30] : [1, 3, 7];
  if (!allowedDays.includes(days)) {
    throw Error(`Search window exceeds your plan retention limit (${planTier === 'pro' ? '30' : '7'} days).`);
  }
  if (allowedDomains(auth.domainScope) || (source !== 'outbound' && source !== 'events' && source !== 'security' && planTier !== 'pro')) {
    throw Error('Access denied');
  }
  const limit = await enforceRateLimit({ key: auth.uid, limit: 30, windowSec: 60, bucket: 'mailTrace' });
  if (!limit.allowed) throw Error('Too many requests');
  const org = adminDb.collection('organizations').doc(orgId);
  const collection = { security:'mailSecurityEvents', events: 'mailDeliveryEvents', outbound: 'mailQuotaSubmissions', quarantine: 'mailQuarantine', audit: 'mailAuditLogs' }[source];
  const time = source === 'events' ? 'at' : source === 'quarantine' ? 'receivedAt' : 'createdAt';
  const now = Date.now();
  const needle = term.trim().replace(/^<|>$/g, '').toLowerCase();
  let base = org.collection(collection).where(time, '>=', new Date(now - days * 86400000).toISOString());
  if (source === 'events' && needle) base = base.where('terms', 'array-contains', needle);
  if (filters && source === 'events') {
    const { start, end, status, channel } = filters;
    if (channel && !channels.some(v => v === channel) || status && !outcomes.some(v => v === status) ||
        start && !Number.isFinite(Date.parse(start)) || end && !Number.isFinite(Date.parse(end)) ||
        start && end && Date.parse(start) > Date.parse(end)) throw Error('Invalid filters');
    if (start) base = base.where(time, '>=', new Date(start).toISOString());
    if (end) base = base.where(time, '<=', new Date(end).toISOString());
  }
  const query = base
    .orderBy(time, 'desc').orderBy(FieldPath.documentId(), 'desc')
    .select(time, 'category', 'traceId', 'messageId', 'providerId', 'channel', 'smtp', 'spf', 'dkim', 'dmarc', 'tls', 'scan',
      'attempt', 'ruleId', 'server', 'fromEmail', 'visibleRecipients', 'recipients', 'recipientStatus', 'deliveryEvents',
      'deliveryState', 'submissionStatus', 'smtpQueueId', 'actorEmail', 'actorUid', 'action',
      'sender', 'rspamd.action', 'status', 'expireAt');
  const rows = [];
  let more = false;
  let next = cursor;
  for (let page = 0; page < 4; page++) {
    const batch = await (next ? query.startAfter(next.at, next.id) : query).limit(51).get();
    more = batch.size > 50;
    for (const doc of batch.docs.slice(0, 50)) {
      const data = doc.data();
      next = { id: doc.id, at: data[time] };
      if (data.expireAt?.toMillis() <= now) continue;
      const row = projectTrace(source, doc.id, data);
      if (source === 'events' && filters && ((filters.channel && filters.channel !== row.channel) ||
          (filters.status && filters.status !== row.status))) continue;
      if (source === 'events' || !needle || [row.sender, row.status, row.id, row.channel, ...(source === 'security' ? [data.messageId] : []),
        ...row.recipients.flatMap(r => [r.address, r.status])].some(v => v?.toLowerCase() === needle)) rows.push(row);
    }
    if (!more || rows.length) break;
  }
  {
    await org.collection('mailAuditLogs').add({ action: 'MAIL_LOG_SEARCH', actorUid: auth.uid,
      target: source, metadata: { days, count: rows.length }, createdAt: new Date(now).toISOString(),
      timestamp: Timestamp.now(), ...(isRetentionEnabled('mailAuditLogs') ? { expireAt: Timestamp.fromMillis(now + getRetentionDays('mailAuditLogs') * 86400000) } : {}) });
  }
  return { rows, cursor: more ? next : undefined };
}

export async function reviewIncident(token:string, orgId:string, id:string, status:'Resolved'|'Dismissed') {
  if (!validDocumentId(orgId) || !/^[a-f0-9]{64}$/.test(id) || !['Resolved','Dismissed'].includes(status)) throw Error('Invalid review');
  const auth = await verifyUserOrgAccess(token,orgId,undefined,['Security: Admin'],{fresh:true});
  if (allowedDomains(auth.domainScope)) throw Error('Access denied');
  const org = adminDb.collection('organizations').doc(orgId);
  const ref = org.collection('mailSecurityEvents').doc(id);
  await adminDb.runTransaction(async tx=>{
    const event = await tx.get(ref);
    if (!event.exists || event.get('expireAt').toMillis()<=Date.now() || event.get('status')!=='Open') throw Error('Review unavailable');
    const now = Timestamp.now();
    tx.update(ref,{status,reviewedAt:now,reviewedBy:auth.uid});
    tx.create(org.collection('mailAuditLogs').doc(),{action:'MAIL_INCIDENT_'+status.toUpperCase(),target:id,
      actorUid:auth.uid,createdAt:now.toDate().toISOString(),timestamp:now,expireAt:event.get('expireAt')});
  });
}
