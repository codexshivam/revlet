import { inboundProtection } from '@/lib/inbound-protection';
import { recordEvent } from '@/lib/mail-event-store';
import { log } from '@/lib/observability/logger';
import { NextRequest, NextResponse } from 'next/server';
import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';
import { getRetentionDays, isRetentionEnabled } from '@/lib/compliance';
import { resolveOrgPlanTier } from '@/lib/revenuecat-plans';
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

export async function POST(req: NextRequest) {
  const traceId = crypto.randomUUID().slice(0, 8);

  try {
    const authHeader = req.headers.get('authorization') || '';
    const bearerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    const supplied =
      bearerToken ||
      req.headers.get('x-stalwart-mta-hook-secret') ||
      req.headers.get('x-rspamd-secret') ||
      '';
    const expected = Buffer.from((process.env.STALWART_MTA_HOOK_SECRET || '').trim());
    const provided = Buffer.from(supplied);
    if (!expected.length || expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
      log('warn', 'Unauthorized rspamd-webhook request', { requestId: traceId, action: 'mail.rspamd' });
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
      log('warn', 'Unsupported content type', { requestId: traceId, action: 'mail.rspamd' });
      return NextResponse.json({ ok: false, error: 'Unsupported content type' }, { status: 415 });
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return NextResponse.json({ ok: false, error: 'Invalid hook payload.' }, { status: 400 });
    }

    // Support Stalwart native MTA Hook format ({ context, envelope, message }).
    // Stalwart sends original message headers before its own spam verdict, so never
    // trust sender-supplied X-Spam-Flag / X-Virus-* headers from this payload.
    const isStalwartHook = 'context' in payload || 'envelope' in payload;
    if (!isStalwartHook) {
      const clientIp = req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() || 'unknown';
      const rateLimit = await enforceRateLimit({ key: `rspamd:${clientIp}`, limit: 100, windowSec: 60, bucket: 'rspamd-webhook' });
      if (!rateLimit.allowed) {
        return NextResponse.json({ ok: false, error: 'Rate limited' }, {
          status: 429, headers: { 'Retry-After': String(rateLimit.retryAfterSec) },
        });
      }
    }
    const action = typeof payload.action === 'string'
      ? payload.action.trim().toLowerCase()
      : sanitizeHeader(req.headers.get('x-spam-action') || '').toLowerCase();
    const score = payload.score ?? req.headers.get('x-spam-score');

    if (isStalwartHook) {
      const { context, envelope, message } = payload;
      const stage = String(context?.stage || '').toLowerCase();
      if (stage && stage !== 'data') {
        return NextResponse.json({ action: 'accept' });
      }
      if (stage !== 'data' || !Array.isArray(envelope?.to) || !envelope.to.length
        || !envelope.to.every((recipient: { address?: unknown } | null) =>
          typeof recipient?.address === 'string' && recipient.address.length > 0)
        || !Array.isArray(message?.headers)
        || (message.contents !== undefined && message.contents !== null && typeof message.contents !== 'string')) {
        log('warn', `Invalid Stalwart DATA hook payload (stage=${stage}, recipients=${Array.isArray(envelope?.to) ? envelope.to.length : 0}, hasHeaders=${Array.isArray(message?.headers)}, contentsType=${typeof message?.contents})`, {
          requestId: traceId,
          action: 'mail.rspamd',
        });
        return NextResponse.json({ ok: false, error: 'Invalid Stalwart DATA hook payload.' }, { status: 400 });
      }
      if (!action) {
        if (await inboundProtection(payload)) return NextResponse.json({action:'reject',response:{
          status:550,enhanced_status:'5.7.1',message:'Sender is blocked by recipient policy'}});
        // Stalwart continues running the configured scanner and authentication policies.
        return NextResponse.json({ action: 'accept' });
      }
    }

    const { message_id, message_digest } = payload;
    if (typeof message_id !== 'string' || !message_id.trim() ||
        !['no action', 'add header', 'rewrite subject', 'reject', 'quarantine', 'soft reject'].includes(action) ||
        typeof payload.from !== 'string' || !payload.to) {
      return NextResponse.json({ ok: false, error: 'Missing or invalid webhook fields.' }, { status: 400 });
    }
    if (action === 'soft reject') return NextResponse.json({action:'reject',response:{status:451,enhanced_status:'4.7.1',message:'Temporary filter rejection'}});
    if (action === 'no action' || action === 'add header' || action === 'rewrite subject') {
      return NextResponse.json({ ok: true, action: action === 'no action' ? 'accepted_for_filtering' : 'filter_header_requested' });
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
      if (!org?.exists || org.get('domain') !== domain || org.get('mailServiceActive') !== true || String(org.get('status')).toLowerCase() === 'suspended') continue;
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
      const isPaidPlan = resolveOrgPlanTier(org.data()) === 'pro';
      const id = crypto.createHash('sha256').update(JSON.stringify([eventId, [...scopedSet].sort()])).digest('hex');
      const quarantineRef = org.ref.collection('mailQuarantine').doc(id);
      const eventRef = adminDb.collection('rspamdDedup').doc(`${org.id}-${id}`);
      const auditRef = isPaidPlan ? org.ref.collection('mailAuditLogs').doc() : null;
      const holds = isPaidPlan ? org.ref.collection('mailLegalHolds').where('status', '==', 'active').limit(1) : null;
      const created = await adminDb.runTransaction(async transaction => {
        if ((await transaction.get(eventRef)).exists || (await transaction.get(quarantineRef)).exists) return false;
        const underLegalHold = holds ? !(await transaction.get(holds)).empty : false;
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
        if (auditRef) {
          transaction.create(auditRef, {
            actorUid: 'rspamd-engine', actorEmail: sanitizeHeader(payload.from), action: 'MESSAGE_QUARANTINED_RSPAMD',
            target: id, metadata: { reason, score: scoreNum, action }, createdAt: receivedAt, timestamp: Timestamp.fromMillis(now),
          });
        }
        return true;
      });
      // The webhook's envelope may include blind copies. Do not index recipient lists.
      await recordEvent(org.id, { traceId: id, eventId: action.replace(' ', '-'), at: receivedAt,
        sender: sanitizeHeader(payload.from).toLowerCase() || '<>', recipients: [], channel: 'MX',
        status: action === 'reject' ? 'Rejected' : 'Quarantined',
        ...(/^[A-Za-z0-9_.@+:-]{1,254}$/.test(message_id.replace(/^<|>$/g, ''))
          ? { messageId: message_id.replace(/^<|>$/g, '') } : {}) });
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
    log('error', 'Rspamd webhook error', { requestId: traceId, action: 'mail.rspamd', error });
    return NextResponse.json({ ok: false, error: 'Internal server error' }, { status: 500 });
  }
}
