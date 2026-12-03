import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';
import { logMailAuditEvent } from '@/lib/mail-internal';
export async function persistQuarantine(body: Record<string, any>) {
  const { orgId } = body;
  const orgSnap = await adminDb.collection('organizations').doc(orgId).get();
  if (!orgSnap.exists) {
    throw new Error('Organization unavailable');
  }
  const orgDomain = String(orgSnap.data()?.domain || '').toLowerCase().trim();
  const senderEmail = typeof body.sender === 'string' ? body.sender.toLowerCase().trim() : '';
  const rawBodyText = typeof body.bodyText === 'string' ? body.bodyText : '';
  const rawBodyHtml = typeof body.bodyHtml === 'string' ? body.bodyHtml : '';
  const maxChars = 250_000;
  const bodyTruncated = rawBodyText.length > maxChars || rawBodyHtml.length > maxChars;

  const ref = await adminDb
    .collection('organizations')
    .doc(orgId)
    .collection('mailQuarantine')
    .add({
      sender: senderEmail,
      orgDomain: orgDomain || null,
      recipients: Array.isArray(body.recipients) ? body.recipients : [],
      to: Array.isArray(body.to) ? body.to : null,
      cc: Array.isArray(body.cc) ? body.cc : null,
      bcc: Array.isArray(body.bcc) ? body.bcc : null,
      subject: body.subject || '(No Subject)',
      snippet: body.snippet || '',
      bodyText: rawBodyText.slice(0, maxChars),
      bodyHtml: rawBodyHtml.slice(0, maxChars),
      bodyTruncated,
      attachments: Array.isArray(body.attachments) ? body.attachments.slice(0, 50) : [],
      reason: body.reason || 'DLP',
      matchedRule: body.matchedRule || 'Policy Match',
      score: typeof body.score === 'number' ? body.score : 95,
      status: 'quarantined',
      receivedAt: new Date().toISOString(),
      timestamp: FieldValue.serverTimestamp(),
    });

  await logMailAuditEvent({
    orgId,
    actorUid: 'dlp-engine',
    actorEmail: body.sender,
    action: 'MESSAGE_QUARANTINED',
    target: ref.id,
    metadata: { reason: body.reason, matchedRule: body.matchedRule, subject: body.subject },
  });

  return ref.id;
}
