import { NextRequest, NextResponse } from 'next/server';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';
import { logMailAuditEvent } from '@/lib/mail-internal';
import { getRetentionDays, isRetentionEnabled } from '@/lib/compliance';
import { enforceRateLimit } from '@/lib/security/rate-limit-upstash';
import crypto from 'crypto';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const RSPAMD_HOOK_SECRET = (process.env.STALWART_MTA_HOOK_SECRET || '').trim();

// Strict email regex (RFC 5322 compliant subset)
const STRICT_EMAIL_REGEX = /^[^\s@,;<>[\]\\]+@[^\s@,;<>[\]\\]+\.[^\s@,;<>[\]\\]{2,}$/i;

// Sanitize header values: strip \r\n\0 and other control chars
function sanitizeHeader(value: string): string {
  if (!value || typeof value !== 'string') return '';
  return value
    .replace(/[\r\n\0]/g, '')           // strip CRLF and null
    .replace(/[\x00-\x1F\x7F]/g, '')    // strip other control chars
    .trim();
}

function sanitizeHeaders(headers: Record<string, any>): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (typeof value === 'string') {
      sanitized[key] = sanitizeHeader(value);
    } else if (Array.isArray(value)) {
      sanitized[key] = value.map(v => typeof v === 'string' ? sanitizeHeader(v) : '').join(', ');
    }
  }
  return sanitized;
}

// Generate idempotency key: SHA-256(message_digest || message_id)
function generateIdempotencyKey(messageDigest: string | null | undefined, messageId: string | null | undefined): string {
  const input = (messageDigest || messageId || '').trim();
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 32);
}

// Structured logger
function logStructured(level: 'info' | 'warn' | 'error', message: string, meta: Record<string, any>) {
  console.log(JSON.stringify({
    level,
    message,
    timestamp: new Date().toISOString(),
    service: 'rspamd-webhook',
    ...meta
  }));
}

export async function POST(req: NextRequest) {
  const startTime = Date.now();
  const traceId = crypto.randomUUID().slice(0, 8);

  try {
    // --- Rate Limiting ---
    const clientIp = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
    const rateLimit = await enforceRateLimit({
      key: `rspamd:${clientIp}`,
      limit: 100,
      windowSec: 60,
      bucket: 'rspamd-webhook'
    });
    if (!rateLimit.allowed) {
      logStructured('warn', 'Rate limit exceeded', { traceId, clientIp, retryAfterSec: rateLimit.retryAfterSec });
      return NextResponse.json(
        { ok: false, error: 'Rate limited' },
        { status: 429, headers: { 'Retry-After': String(rateLimit.retryAfterSec) } }
      );
    }

    // --- Verify Secret ---
    const providedSecret = req.headers.get('x-rspamd-secret') || req.headers.get('x-stalwart-mta-hook-secret');
    if (!RSPAMD_HOOK_SECRET || providedSecret !== RSPAMD_HOOK_SECRET) {
      logStructured('warn', 'Invalid webhook secret', { traceId, clientIp });
      return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }

    // --- Parse Payload ---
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
      logStructured('warn', 'Unsupported content type', { traceId, contentType });
      return NextResponse.json({ ok: false, error: 'Unsupported content type' }, { status: 415 });
    }

    // --- Validate Required Fields ---
    const {
      action,           // 'no action' | 'add header' | 'rewrite subject' | 'reject' | 'quarantine'
      score,
      symbols,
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
      message_digest
    } = payload;

    if (!action || !message_id || !from || !to) {
      logStructured('warn', 'Missing required fields', { traceId, hasAction: !!action, hasMessageId: !!message_id, hasFrom: !!from, hasTo: !!to });
      return NextResponse.json({ ok: false, error: 'Missing required fields' }, { status: 400 });
    }

    if (action === 'no action') {
      logStructured('info', 'No action required', { traceId, messageId: message_id });
      return NextResponse.json({ ok: true, action: 'delivered' });
    }

    // --- Validate & Sanitize Recipients ---
    const scoreNum = typeof score === 'number' ? score : parseFloat(String(score)) || 0;
    const rawRecipients = Array.isArray(to) ? to : [to].flat();
    
    const recipients = rawRecipients
      .map((r: string) => r.trim().toLowerCase())
      .filter((r: string) => STRICT_EMAIL_REGEX.test(r));

    if (recipients.length === 0) {
      logStructured('warn', 'No valid recipient emails', { traceId, rawRecipients });
      return NextResponse.json({ ok: false, error: 'No valid recipient emails' }, { status: 400 });
    }

    // --- Idempotency / Dedup ---
    const dedupKey = generateIdempotencyKey(message_digest, message_id);
    const dedupRef = adminDb.collection('rspamdDedup').doc(dedupKey);
    const dedupSnap = await dedupRef.get();
    
    if (dedupSnap.exists) {
      logStructured('info', 'Duplicate request deduplicated', { traceId, messageId: message_id, dedupKey });
      return NextResponse.json({ ok: true, deduplicated: true });
    }

    // Reserve dedup key with TTL (24h)
    const dedupExpireAt = Timestamp.fromMillis(Date.now() + 24 * 60 * 60 * 1000);
    await dedupRef.set({ 
      messageId: message_id,
      messageDigest: message_digest || null,
      processedAt: new Date().toISOString(),
      expireAt: dedupExpireAt
    }, { merge: true });

    // --- Find Organization ---
    const recipientDomains = recipients
      .map((r: string) => r.split('@')[1]?.toLowerCase().trim())
      .filter(Boolean);

    if (recipientDomains.length === 0) {
      logStructured('warn', 'No valid recipient domains', { traceId, recipients });
      return NextResponse.json({ ok: false, error: 'No valid recipient domains' }, { status: 400 });
    }

    const orgSnap = await adminDb
      .collection('organizations')
      .where('domain', 'in', recipientDomains)
      .where('mailServiceActive', '==', true)
      .limit(1)
      .get();

    if (orgSnap.empty) {
      logStructured('info', 'No matching active org', { traceId, recipientDomains });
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
      logStructured('info', 'Message delivered with header', { traceId, messageId: message_id, action });
      return NextResponse.json({ ok: true, action: 'delivered_with_header' });
    }

    // --- Sanitize Inputs ---
    const orgDomain = String(orgData.domain || '').toLowerCase().trim();
    const senderEmail = typeof payload.from === 'string' ? payload.from.toLowerCase().trim() : '';
    const rawBodyText = typeof payload.body_text === 'string' ? payload.body_text : '';
    const rawBodyHtml = typeof payload.body_html === 'string' ? payload.body_html : '';
    const maxChars = 250_000;
    const bodyTruncated = (rawBodyText?.length || 0) > 250_000 || (payload.body_html?.length || 0) > 250_000;

    // Sanitize headers
    const sanitizedHeaders = sanitizeHeaders(payload.headers);

    // Build quarantine record
    const quarantineData = {
      sender: senderEmail,
      orgDomain: orgDomain || null,
      recipients,
      to: Array.isArray(payload.to) ? payload.to.map(sanitizeHeader) : sanitizeHeader(payload.to || ''),
      cc: Array.isArray(payload.cc) ? payload.cc.map(sanitizeHeader) : sanitizeHeader(payload.cc || ''),
      bcc: Array.isArray(payload.bcc) ? payload.bcc.map(sanitizeHeader) : sanitizeHeader(payload.bcc || ''),
      subject: sanitizeHeader(payload.subject || '(No Subject)'),
      snippet: sanitizeHeader(payload.snippet || ''),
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
        headers: sanitizedHeaders,
        attachments: Array.isArray(payload.attachments) ? payload.attachments.slice(0, 50) : [],
        message_digest: payload.message_digest || null,
      },
    };

    // Per-org quarantine retention (default 90 days)
    if (!underLegalHold && isRetentionEnabled('mailQuarantine')) {
      const days = getRetentionDays('mailQuarantine');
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

    const durationMs = Date.now() - startTime;
    
    logStructured('info', 'Message quarantined', {
      traceId,
      orgId: orgSnap.docs[0].id,
      quarantineId: ref.id,
      messageId: message_id,
      action,
      score: scoreNum,
      recipients: recipients.length,
      durationMs
    });

    return NextResponse.json({ ok: true, quarantineId: ref.id });

  } catch (error: any) {
    const durationMs = Date.now() - startTime;
    logStructured('error', 'Rspamd webhook error', {
      traceId,
      error: error.message,
      stack: error.stack,
      durationMs
    });
    return NextResponse.json({ ok: false, error: 'Internal server error' }, { status: 500 });
  }
}