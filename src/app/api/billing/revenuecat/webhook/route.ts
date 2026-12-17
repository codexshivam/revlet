import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { reconcileBilling, sandboxBilling } from '@/lib/billing-reconcile';

function verifyWebhookAuth(req: NextRequest): boolean {
  const expected = (process.env.REVENUECAT_WEBHOOK_AUTH_KEY || '')
    .trim()
    .replace(/^Bearer\s+/i, '')
    .trim();
  if (!expected) return false;

  const header = (req.headers.get('authorization') || '').trim();
  const token = header.replace(/^Bearer\s+/i, '').trim();
  if (!token) return false;

  try {
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(token, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

const SAFE_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

const LIFECYCLE_EVENTS = new Set([
  'INITIAL_PURCHASE',
  'RENEWAL',
  'CANCELLATION',
  'UNCANCELLATION',
  'EXPIRATION',
  'BILLING_ISSUE',
  'PRODUCT_CHANGE',
  'TRANSFER',
  'SUBSCRIPTION_PAUSED',
  'SUBSCRIPTION_EXTENDED',
]);

/**
 * POST /api/billing/revenuecat/webhook
 * Receives authenticated RevenueCat subscription lifecycle webhooks and updates
 * organizations/{orgId} mail quotas & plan metadata atomically.
 */
export async function POST(req: NextRequest) {
  if (!verifyWebhookAuth(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  // M4: require JSON content type
  const contentType = req.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    return NextResponse.json({ ok: false, error: 'Unsupported media type' }, { status: 415 });
  }

  try {
    const payload = await req.json().catch(() => null);
    const event = payload?.event;
    if (!event || typeof event !== 'object') {
      return NextResponse.json({ ok: false, error: 'Missing event payload.' }, { status: 400 });
    }

    const eventType = String(event.type || '').toUpperCase();
    if (eventType === 'TEST') {
      return NextResponse.json({ ok: true, handled: 'TEST' });
    }

    if (!LIFECYCLE_EVENTS.has(eventType)) {
      return NextResponse.json({ ok: true, ignored: `non_lifecycle_event:${eventType}` });
    }

    if (
      !(eventType === 'TRANSFER' && !event.environment) &&
      event.environment !== (sandboxBilling() ? 'SANDBOX' : 'PRODUCTION')
    ) {
      return NextResponse.json({ ok: true, ignored: 'different_environment' });
    }

    const candidateOrgIds = new Set<string>();
    const addCandidateOrg = (value: unknown) => {
      if (typeof value !== 'string') return;
      const trimmed = value.trim();
      if (!trimmed || trimmed.startsWith('$RCAnonymousID:') || !SAFE_DOC_ID_RE.test(trimmed)) return;
      candidateOrgIds.add(trimmed);
    };

    if (eventType === 'TRANSFER') {
      if (Array.isArray(event.transferred_from)) {
        for (const id of event.transferred_from) addCandidateOrg(id);
      }
      if (Array.isArray(event.transferred_to)) {
        for (const id of event.transferred_to) addCandidateOrg(id);
      }
    }
    addCandidateOrg(event.app_user_id);
    if (candidateOrgIds.size === 0) {
      addCandidateOrg(event.original_app_user_id);
    }

    if (candidateOrgIds.size === 0) {
      return NextResponse.json({ ok: true, ignored: 'anonymous_or_invalid_org' });
    }

    const eventIdRaw = typeof event.id === 'string' ? event.id.trim() : '';
    const eventId = eventIdRaw && SAFE_DOC_ID_RE.test(eventIdRaw) ? eventIdRaw : null;
    const eventTimestampMs =
      typeof event.event_timestamp_ms === 'number' && Number.isFinite(event.event_timestamp_ms)
        ? event.event_timestamp_ms
        : 0;

    // Reject absurd future timestamps (> now + 5 min) — RevenueCat retries for days,
    // so no 5-minute lookback window on old events (they are handled by idempotency + stale check).
    if (eventTimestampMs > Date.now() + 5 * 60 * 1000) {
      return NextResponse.json({ ok: false, error: 'Event timestamp too far in future' }, { status: 400 });
    }

    if (!eventId || eventTimestampMs <= 0) {
      return NextResponse.json({ ok: false, error: 'Missing event identity' }, { status: 400 });
    }
    const results = [];
    for (const orgId of candidateOrgIds) {
      const outcome = await reconcileBilling(orgId, {
        type: 'event',
        id: eventId,
        timestamp: eventTimestampMs,
        name: eventType,
      });
      results.push({ orgId, applied: !('ignored' in outcome), ignored: outcome.ignored });
    }
    return NextResponse.json({ ok: true, results });
  } catch {
    return NextResponse.json({ ok: false, error: 'Billing reconciliation unavailable' }, { status: 503 });
  }
}
