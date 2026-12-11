import { readBoundedJson } from '@/lib/security/request-json';
import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';
import { invalidateOrgCache } from '@/lib/cache/upstash';
import { Timestamp } from 'firebase-admin/firestore';
import { billingEnvironment, fetchRevenueCatSubscriber, revenueCatBillingFields } from '@/lib/revenuecat-subscriber';
import { getRetentionDays, isRetentionEnabled } from '@/lib/compliance';

function verifyWebhookAuth(req: NextRequest): boolean {
  const expected = (process.env.REVENUECAT_WEBHOOK_AUTH_KEY || '').trim();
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

export async function POST(req: NextRequest) {
  if (!verifyWebhookAuth(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const parsed = await readBoundedJson(req, 256_000);
    if (!parsed.ok) return parsed.response;
    const payload = parsed.data as { event?: Record<string, unknown> } | null;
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

    const eventEnv = typeof event.environment === 'string' ? event.environment.toLowerCase() : null;
    if (eventEnv && eventEnv !== billingEnvironment()) {
      return NextResponse.json({ ok: true, ignored: 'different_billing_environment' });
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

    const rcSecretKey = (process.env.REVENUECAT_SECRET_API_KEY || '').trim();
    if (!rcSecretKey) {
      return NextResponse.json({ ok: false, error: 'RevenueCat verification is unavailable.' }, { status: 503 });
    }
    const results: Array<{
      orgId: string;
      applied: boolean;
      reason?: string;
      tier?: string;
      dailyLimit?: number;
      monthlyLimit?: number;
    }> = [];

    for (const orgId of candidateOrgIds) {
      const orgRef = adminDb.collection('organizations').doc(orgId);
      const orgSnap = await orgRef.get();
      if (!orgSnap.exists) {
        results.push({ orgId, applied: false, reason: 'org_not_found' });
        continue;
      }

      let snapshot;
      try {
        snapshot = await fetchRevenueCatSubscriber(orgId, rcSecretKey);
      } catch (error) {
        console.error('[RevenueCat Webhook Verification]', error);
        return NextResponse.json({ ok: false, error: 'RevenueCat subscriber verification failed.' }, { status: 502 });
      }

      const resolved = snapshot.plan;
      const txOutcome = await adminDb.runTransaction(async (tx) => {
        const freshOrg = await tx.get(orgRef);
        if (!freshOrg.exists) return { applied: false, reason: 'org_not_found' as const };

        if (eventId) {
          const eventDocRef = orgRef.collection('billingProcessedEvents').doc(eventId);
          const eventDoc = await tx.get(eventDocRef);
          if (eventDoc.exists) {
            return { applied: false, reason: 'duplicate_event' as const };
          }
          tx.set(eventDocRef, {
            eventType,
            eventTimestampMs,
            processedAt: new Date().toISOString(),
            ...(isRetentionEnabled('billingProcessedEvents') && {
              expireAt: Timestamp.fromMillis(
                Date.now() + getRetentionDays('billingProcessedEvents') * 24 * 60 * 60 * 1000
              ),
            }),
          });
        }

        const org = freshOrg.data() || {};
        if (Number(org.mailBillingObservedAtMs || 0) > snapshot.observedAt) {
          return { applied: false, reason: 'stale_subscriber_snapshot' as const };
        }
        const lastEventTs = Number(org.mailBillingLastEventTimestampMs || 0);
        tx.update(orgRef, {
          ...revenueCatBillingFields(snapshot, org),
          ...(eventTimestampMs >= lastEventTs && {
            mailBillingLastEventType: eventType,
            mailBillingLastEventTimestampMs: eventTimestampMs,
          }),
          ...(snapshot.status === 'free' && eventTimestampMs >= lastEventTs && {
            mailBillingStatus: eventType === 'SUBSCRIPTION_PAUSED' ? 'paused'
              : eventType === 'EXPIRATION' ? 'expired' : 'free',
          }),
        });

        return {
          applied: true as const,
          tier: resolved.tier,
          dailyLimit: resolved.dailyLimit,
          monthlyLimit: resolved.monthlyLimit,
        };
      });

      if (txOutcome.applied) {
        await invalidateOrgCache(orgId);
      }
      results.push({ orgId, ...txOutcome });
    }

    if (results.length === 1) {
      const single = results[0];
      if (!single.applied) {
        return NextResponse.json({ ok: true, ignored: single.reason });
      }
      return NextResponse.json({
        ok: true,
        orgId: single.orgId,
        eventType,
        tier: single.tier,
        dailyLimit: single.dailyLimit,
        monthlyLimit: single.monthlyLimit,
      });
    }

    return NextResponse.json({
      ok: true,
      eventType,
      results,
    });
  } catch (err) {
    console.error('[RevenueCat Webhook Error]', err);
    return NextResponse.json({ ok: false, error: 'Webhook processing failed.' }, { status: 500 });
  }
}
