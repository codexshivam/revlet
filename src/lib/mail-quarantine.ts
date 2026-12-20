import {protect} from './quarantine-vault';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';
import { logMailAuditEvent } from '@/lib/mail-internal';
import { getRetentionDays, isRetentionEnabled } from '@/lib/compliance';

export async function persistQuarantine(body: Record<string, any>) {
  const { orgId } = body;
  const orgRef = adminDb.collection('organizations').doc(orgId);
  const orgSnap = await orgRef.get();
  if (!orgSnap.exists) {
    throw new Error('Organization unavailable');
  }
  const orgData = orgSnap.data() || {};
  const orgDomain = String(orgData?.domain || '').toLowerCase().trim();
  const senderEmail = typeof body.sender === 'string' ? body.sender.toLowerCase().trim() : '';
  const rawBodyText = typeof body.bodyText === 'string' ? body.bodyText : '';
  const rawBodyHtml = typeof body.bodyHtml === 'string' ? body.bodyHtml : '';
  const maxChars = 250_000;
  const bodyTruncated = rawBodyText.length > maxChars || rawBodyHtml.length > maxChars;

  // T8: Check active legal hold — if org-wide hold applies, do not set expiry (hold overrides retention)
  const holdsSnap = await orgRef.collection('mailLegalHolds').where('status', '==', 'active').limit(1).get();
  const underLegalHold = !holdsSnap.empty;

  if(body.original && (body.original.orgId!==orgId || body.original.senderEmail!==senderEmail)) throw Error('Invalid original');
  const vault=body.original ? await protect(body.original) : null;
  const visible=new Set([...(body.to || []),...(body.cc || [])]);
  const data: Record<string, any> = {
    sender: senderEmail,
    orgDomain: orgDomain || null,
    recipients: Array.isArray(body.recipients) ? body.recipients.filter((r:string)=>visible.has(r)) : [],
    to: Array.isArray(body.to) ? body.to : null,
    cc: Array.isArray(body.cc) ? body.cc : null,
    vault, releaseBlocked:!!body.releaseBlocked || body.reason==='ATTACHMENT_POLICY' || !vault,
    subject: body.subject || '(No Subject)',
    snippet: '',
    bodyText: '',
    bodyHtml: '',
    bodyTruncated:vault?false:bodyTruncated,
    attachments: Array.isArray(body.attachments) ? body.attachments.slice(0,50).map((a:any)=>({name:String(a.name||''),type:String(a.type||'')})) : [],
    reason: body.reason || 'DLP',
    matchedRule: body.matchedRule || 'Policy Match',
    score: typeof body.score === 'number' ? body.score : 95,
    status: 'quarantined',
    receivedAt: new Date().toISOString(),
    timestamp: FieldValue.serverTimestamp(),
    underLegalHold,
  };

  // T8: Add TTL expiry for quarantine (90 days) unless under legal hold
  if (isRetentionEnabled('mailQuarantine') && !underLegalHold) {
    const days = getRetentionDays('mailQuarantine');
    data.expireAt = Timestamp.fromMillis(Date.now() + days * 24 * 60 * 60 * 1000);
  }

  const collection = adminDb
    .collection('organizations')
    .doc(orgId)
    .collection('mailQuarantine');
  const ref = vault ? collection.doc(vault.id) : await collection.add(data);
  if (vault) await ref.create(data);

  await logMailAuditEvent({
    orgId,
    actorUid: 'dlp-engine',
    actorEmail: body.sender,
    action: 'MESSAGE_QUARANTINED',
    target: ref.id,
    metadata: { reason: body.reason, matchedRule: body.matchedRule },
  });

  return ref.id;
}
