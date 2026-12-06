import { NextRequest, NextResponse } from 'next/server';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';
import { getRetentionDays, isRetentionEnabled } from '@/lib/compliance';
import { enforceRateLimit } from '@/lib/security/rate-limit-upstash';
import crypto from 'crypto';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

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
  const traceId = crypto.randomUUID().slice(0, 8);

  try {
    const supplied = req.headers.get('x-stalwart-mta-hook-secret') || req.headers.get('x-rspamd-secret') || '';
    const expected = Buffer.from((process.env.STALWART_MTA_HOOK_SECRET || '').trim());
    const provided = Buffer.from(supplied);
    if (!expected.length || expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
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

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return NextResponse.json({ ok: false, error: 'Invalid hook payload.' }, { status: 400 });
    }
    if ('context' in payload || 'envelope' in payload) {
      const { context, envelope, message } = payload;
      if (context?.stage !== 'data' || !Array.isArray(envelope?.to) || !envelope.to.length
        || !envelope.to.every((recipient: { address?: unknown } | null) =>
          typeof recipient?.address === 'string' && recipient.address.length > 0)
        || !Array.isArray(message?.headers) || typeof message.contents !== 'string') {
        return NextResponse.json({ ok: false, error: 'Invalid Stalwart DATA hook payload.' }, { status: 400 });
      }
      // This route accepts the native hook. Stalwart continues running its configured SMTP filters.
      return NextResponse.json({ action: 'accept' });
    }

    const clientIp = req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() || 'unknown';
    const rateLimit = await enforceRateLimit({ key: `rspamd:${clientIp}`, limit: 100, windowSec: 60, bucket: 'rspamd-webhook' });
    if (!rateLimit.allowed) {
      return NextResponse.json({ ok: false, error: 'Rate limited' }, {
        status: 429, headers: { 'Retry-After': String(rateLimit.retryAfterSec) },
      });
    }

    // Support Stalwart native MTA Hook format ({ context, envelope, message })
    const isStalwartHook = Boolean(payload?.context && payload?.envelope);
    if (isStalwartHook && !payload.action) {
      const hdrs: Record<string, string> = {};
      if (Array.isArray(payload.message?.headers)) {
        for (const h of payload.message.headers) {
          if (Array.isArray(h) && typeof h[0] === 'string' && typeof h[1] === 'string') {
            hdrs[h[0].toLowerCase()] = h[1];
          }
        }
      }
      const isSpam = (hdrs['x-spam-flag'] || '').toLowerCase() === 'yes' || (hdrs['x-spam-status'] || '').toLowerCase().startsWith('yes');
      const isVirus = Boolean(hdrs['x-virus-infected'] || (hdrs['x-virus-status'] || '').toLowerCase().includes('infected'));
      if (!isSpam && !isVirus) {
        return NextResponse.json({ action: 'accept' });
      }
      payload.action = isVirus ? 'reject' : 'quarantine';
      payload.from = payload.envelope?.from?.address || '';
      payload.to = Array.isArray(payload.envelope?.to)
        ? payload.envelope.to.map((r: any) => r?.address).filter(Boolean)
        : [];
      payload.message_id = hdrs['message-id'] || payload.context?.messageId || `stalwart-${Date.now()}`;
      payload.subject = hdrs['subject'] || '(No Subject)';
      payload.headers = hdrs;
    }

    const { action, score, message_id, message_digest } = payload;
    if (typeof message_id !== 'string' || !message_id.trim() ||
        !['no action', 'add header', 'rewrite subject', 'reject', 'quarantine', 'soft reject'].includes(action) ||
        typeof payload.from !== 'string' || !payload.to) {
      return NextResponse.json({ ok: false, error: 'Missing or invalid webhook fields.' }, { status: 400 });
    }
    if (action === 'no action' || action === 'add header' || action === 'rewrite subject') {
      return NextResponse.json({ ok: true, action: action === 'no action' ? 'delivered' : 'delivered_with_header' });
    }

    const addresses = (input: unknown) => (Array.isArray(input) ? input : [input])
      .filter((address): address is string => typeof address === 'string')
      .map(address => address.trim().toLowerCase())
      .filter(address => STRICT_EMAIL_REGEX.test(address));
    const recipients = [...new Set(addresses(payload.to))];
    if (!recipients.length || recipients.length > 250) {
      return NextResponse.json({ ok: false, error: 'Invalid recipient list.' }, { status: 400 });
    }
    const byDomain = new Map<string, string[]>();
    for (const address of recipients) {
      const domain = address.split('@')[1];
      byDomain.set(domain, [...(byDomain.get(domain) || []), address]);
    }
    const byOrg = new Map<string, { org: FirebaseFirestore.DocumentSnapshot; recipients: string[] }>();
    const organizations = adminDb.collection('organizations');
    const bindings = await adminDb.getAll(...[...byDomain.keys()].map(domain => adminDb.collection('mailDomainBindings').doc(domain)));
    for (const binding of bindings) {
      const domain = binding.id;
      const orgId = binding.get('orgId');
      let org: FirebaseFirestore.DocumentSnapshot | undefined;
      if (typeof orgId === 'string' && orgId) {
        org = await organizations.doc(orgId).get();
      } else {
        const matches = await organizations.where('domain', '==', domain).where('mailServiceActive', '==', true).limit(2).get();
        if (matches.size > 1) return NextResponse.json({ ok: false, error: 'Ambiguous recipient domain.' }, { status: 409 });
        org = matches.docs[0];
      }
      if (!org?.exists || org.get('mailServiceActive') !== true || String(org.get('status')).toLowerCase() === 'suspended') continue;
      const previous = byOrg.get(org.id)?.recipients || [];
      byOrg.set(org.id, { org, recipients: [...previous, ...(byDomain.get(domain) || [])] });
    }
    if (!byOrg.size) return NextResponse.json({ ok: true, skipped: 'no matching org' });

    const eventId = generateIdempotencyKey(typeof message_digest === 'string' ? message_digest : null, message_id);
    const scoreNum = Number.isFinite(Number(score)) ? Number(score) : 0;
    const subject = sanitizeHeader(payload.subject || '(No Subject)');
    const rawText = typeof payload.body_text === 'string' ? payload.body_text : '';
    const rawHtml = typeof payload.body_html === 'string' ? payload.body_html : '';
    const allowedHeaders = new Set(['message-id', 'date', 'from', 'subject', 'mime-version', 'content-type']);
    const headers = Object.fromEntries(Object.entries(sanitizeHeaders(payload.headers))
      .filter(([name]) => allowedHeaders.has(name.toLowerCase())));
    const reason = action === 'reject' ? 'Rejected by Rspamd' : 'Quarantined by Rspamd';
    const now = Date.now();
    const receivedAt = new Date(now).toISOString();
    const quarantineIds = await Promise.all([...byOrg.values()].map(async ({ org, recipients: scopedRecipients }) => {
      const scopedSet = new Set(scopedRecipients);
      const filterAddresses = (input: unknown) => addresses(input).filter(address => scopedSet.has(address));
      const id = crypto.createHash('sha256').update(JSON.stringify([eventId, [...scopedSet].sort()])).digest('hex');
      const quarantineRef = org.ref.collection('mailQuarantine').doc(id);
      const eventRef = adminDb.collection('rspamdDedup').doc(`${org.id}-${id}`);
      const auditRef = org.ref.collection('mailAuditLogs').doc();
      const holds = org.ref.collection('mailLegalHolds').where('status', '==', 'active').limit(1);
      const created = await adminDb.runTransaction(async transaction => {
        if ((await transaction.get(eventRef)).exists || (await transaction.get(quarantineRef)).exists) return false;
        const underLegalHold = !(await transaction.get(holds)).empty;
        transaction.create(quarantineRef, {
          sender: sanitizeHeader(payload.from).toLowerCase(),
          orgDomain: String(org.get('mailDomain') || org.get('domain') || '').toLowerCase() || null,
          recipients: scopedRecipients,
          to: filterAddresses(payload.to), cc: filterAddresses(payload.cc), bcc: filterAddresses(payload.bcc),
          subject, snippet: sanitizeHeader(payload.snippet || ''),
          bodyText: rawText.slice(0, 250_000), bodyHtml: rawHtml.slice(0, 250_000),
          bodyTruncated: rawText.length > 250_000 || rawHtml.length > 250_000,
          attachments: Array.isArray(payload.attachments) ? payload.attachments.slice(0, 50) : [],
          reason, matchedRule: `Rspamd: ${action} (score: ${scoreNum})`, score: scoreNum,
          status: 'quarantined', receivedAt, timestamp: Timestamp.fromMillis(now), underLegalHold,
          rspamd: { action, score: scoreNum, message_id, headers },
          ...(!underLegalHold && isRetentionEnabled('mailQuarantine')
            ? { expireAt: Timestamp.fromMillis(now + getRetentionDays('mailQuarantine') * 86_400_000) } : {}),
        });
        transaction.create(eventRef, { expiresAt: Timestamp.fromMillis(now + 86_400_000) });
        transaction.create(auditRef, {
          actorUid: 'rspamd-engine', actorEmail: sanitizeHeader(payload.from), action: 'MESSAGE_QUARANTINED_RSPAMD',
          target: subject, metadata: { reason, score: scoreNum, action }, createdAt: receivedAt, timestamp: Timestamp.fromMillis(now),
        });
        return true;
      });
      return { id, created };
    }));
    return NextResponse.json({
      ok: true,
      ...(isStalwartHook ? { action: action === 'reject' ? 'reject' : 'discard' } : {}),
      deduplicated: quarantineIds.every(entry => !entry.created),
      ...(quarantineIds.length === 1 ? { quarantineId: quarantineIds[0].id } : {}),
      quarantineIds: quarantineIds.map(entry => entry.id),
    });
  } catch (error: any) {
    logStructured('error', 'Rspamd webhook error', {
      traceId,
      error: error.message,
    });
    return NextResponse.json({ ok: false, error: 'Internal server error' }, { status: 500 });
  }
}
