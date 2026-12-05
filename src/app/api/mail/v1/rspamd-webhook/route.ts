import { NextRequest, NextResponse } from 'next/server';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';
import { logMailAuditEvent } from '@/lib/mail-internal';
import { getRetentionDays, isRetentionEnabled } from '@/lib/compliance';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const RSPAMD_HOOK_SECRET = (process.env.STALWART_MTA_HOOK_SECRET || '').trim();

export async function POST(req: NextRequest) {
  try {
    // Verify the hook secret
    const providedSecret = req.headers.get('x-rspamd-secret') || req.headers.get('x-stalwart-mta-hook-secret');
    if (!RSPAMD_HOOK_SECRET || providedSecret !== RSPAMD_HOOK_SECRET) {
      return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }

    const contentType = req.headers.get('content-type') || '';
    let payload: Record<string, any>;

    if (contentType.includes('application/json')) {
      payload = await req.json();
    } else if (contentType.includes('multipart/form-data')) {
      const formData = await req.formData();
      payload = {};
      for (const [key, value] of formData.entries()) {
        if (typeof value === 'string') {
          try {
            payload[key] = JSON.parse(value);
          } catch {
            payload[key] = value;
          }
        }
      }
    } else {
      return NextResponse.json({ ok: false, error: 'Unsupported content type' }, { status: 415 });
    }

    // Validate required fields from Rspamd
    const { 
      action, // 'no action' | 'add header' | 'rewrite subject' | 'reject' | 'quarantine'
      score,
      symbols, // object with symbol names and scores
      message_id,
      from,
      to,
      subject,
      date,
      size,
      headers,
      body_text,
      body_html,
      attachments,
      message_digest // SHA256 or similar
    } = payload;

    if (!action || !message_id || !from || !to) {
      return NextResponse.json({ ok: false, error: 'Missing required fields' }, { status: 400 });
    }

    if (action === 'no action') return NextResponse.json({ ok: true, action: 'delivered' });

    const scoreNum = typeof score === 'number' ? score : parseFloat(String(score)) || 0;
    const recipients = Array.isArray(to) ? to : [to].flat();

    // Determine org by looking up recipient domain
    const recipientDomains = recipients
      .map((r: string) => r.split('@')[1]?.toLowerCase().trim())
      .filter(Boolean);
    
    if (recipientDomains.length === 0) {
      return NextResponse.json({ ok: false, error: 'No valid recipient domains' }, { status: 400 });
    }

    // Find organization by domain
    const orgSnap = await adminDb
      .collection('organizations')
      .where('domain', 'in', recipientDomains)
      .where('mailServiceActive', '==', true)
      .limit(1)
      .get();

    if (orgSnap.empty) {
      // No matching active org - silently accept to avoid backscatter
      return NextResponse.json({ ok: true, skipped: 'no matching org' });
    }

    const orgDoc = orgSnap.docs[0];
    const orgId = orgDoc.id;
    const orgData = orgDoc.data() || {};

    // Check legal hold
    const orgRef = adminDb.collection('organizations').doc(orgSnap.docs[0].id);
    const holdsSnap = await adminDb
      .collection('organizations')
      .doc(orgSnap.docs[0].id)
      .collection('mailLegalHolds')
      .where('status', '==', 'active')
      .limit(1)
      .get();
    const underLegalHold = !holdsSnap.empty;

    // Determine action based on Rspamd score/action
    let quarantineAction = 'quarantined';
    let quarantineReason = 'Spam/Phishing';

    if (action === 'reject') {
      quarantineReason = 'Rejected by Rspamd';
    } else if (action === 'quarantine') {
      quarantineReason = 'Quarantined by Rspamd';
    } else if (action === 'add header' || action === 'rewrite subject') {
      // Message delivered with spam header - don't quarantine
      return NextResponse.json({ ok: true, action: 'delivered_with_header' });
    }

    // Build quarantine record
    const orgDomain = String(orgData.domain || '').toLowerCase().trim();
    const senderEmail = typeof payload.from === 'string' ? payload.from.toLowerCase().trim() : '';
    const rawBodyText = typeof payload.body_text === 'string' ? payload.body_text : '';
    const rawBodyHtml = typeof payload.body_html === 'string' ? payload.body_html : '';
    const maxChars = 250_000;
    const bodyTruncated = (rawBodyText?.length || 0) > 250_000 || (payload.body_html?.length || 0) > 250_000;

    const quarantineData = {
      sender: senderEmail,
      orgDomain: orgDomain || null,
      recipients,
      to: payload.to || null,
      cc: payload.cc || null,
      bcc: payload.bcc || null,
      subject: payload.subject || '(No Subject)',
      snippet: payload.snippet || '',
      bodyText: rawBodyText?.slice(0, 250_000) || '',
      bodyHtml: rawBodyHtml?.slice(0, 250_000) || '',
      bodyTruncated,
      attachments: Array.isArray(payload.attachments) ? payload.attachments.slice(0, 50) : [],
      reason: quarantineReason,
      matchedRule: `Rspamd: ${action} (score: ${scoreNum})`,
      score: typeof score === 'number' ? score : parseFloat(String(scoreNum)) || 95,
      status: 'quarantined',
      receivedAt: new Date().toISOString(),
      timestamp: Timestamp.now(),
      underLegalHold,
      rspamd: {
        action,
        score: scoreNum,
        symbols: symbols || {},
        message_id,
        headers: headers || {},
        attachments: Array.isArray(payload.attachments) ? payload.attachments.slice(0, 50) : [],
        message_digest: payload.message_digest || null,
      },
    };

    // Per-org quarantine retention (default 90 days)
    if (!underLegalHold && isRetentionEnabled('mailQuarantine')) {
      const days = orgData.mailQuarantineRetentionDays || getRetentionDays('mailQuarantine');
      const expireAt = Timestamp.fromMillis(Date.now() + days * 24 * 60 * 60 * 1000);
      Object.assign(quarantineData, { expireAt });
    }

    const ref = await adminDb
      .collection('organizations')
      .doc(orgSnap.docs[0].id)
      .collection('mailQuarantine')
      .add(quarantineData);

    // Log audit event
    await adminDb.collection('organizations').doc(orgSnap.docs[0].id).collection('mailAuditLogs').add({
      actorUid: 'rspamd-engine',
      actorEmail: payload.from || 'rspamd',
      action: 'MESSAGE_QUARANTINED_RSPAMD',
      target: quarantineData.subject,
      metadata: { 
        reason: quarantineReason, 
        matchedRule: `Rspamd: ${action} (score: ${scoreNum})`,
        score: scoreNum,
        symbols: symbols || {},
        action,
      },
      createdAt: new Date().toISOString(),
      timestamp: Timestamp.now(),
    });

    return NextResponse.json({ ok: true, quarantineId: ref.id });

  } catch (error: any) {
    console.error('[Rspamd Hook] Error:', error);
    return NextResponse.json({ ok: false, error: 'Internal server error' }, { status: 500 });
  }
}