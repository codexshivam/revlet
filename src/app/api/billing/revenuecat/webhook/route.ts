import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';
import { invalidateOrgCache } from '@/lib/cache/upstash';
import { Timestamp } from 'firebase-admin/firestore';
import {
  resolvePlanFromEntitlements,
  REVLET_MAIL_PLANS,
} from '@/lib/revenuecat-plans';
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

async function fetchAuthoritativeEntitlements(orgId: string, rcSecretKey: string): Promise<
  | {
      ok: true;
      activeEntitlements: string[];
      productId: string | null;
      expirationDate: string | null;
    }
  | { ok: false; status: number }
> {
  let res: Response;
  try {
    res = await fetch(
      `https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(orgId)}`,
      {
        headers: {
          Authorization: `Bearer ${rcSecretKey}`,
          Accept: 'application/json',
        },
        cache: 'no-store',
        signal: AbortSignal.timeout(8000),
      }
    );
  } catch {
    return { ok: false, status: 504 };
  }

  if (res.status === 404) {
    return { ok: true, activeEntitlements: [], productId: null, expirationDate: null };
  }
  if (!res.ok) {
    return { ok: false, status: res.status };
  }

  const data = await res.json();
  const entitlementsMap = (data?.subscriber?.entitlements || {}) as Record<
    string,
    Record<string, unknown>
  >;
  const nowMs = Date.now();
  const activeEntitlements: string[] = [];
  const activeMeta: Record<string, { productId: string | null; expiresAt: string | null }> = {};
  for (const [entId, entInfo] of Object.entries(entitlementsMap)) {
    const expRaw = typeof entInfo?.expires_date === 'string' ? entInfo.expires_date : null;
    const expMs = expRaw ? Date.parse(expRaw) : null;
    if (expMs === null || (Number.isFinite(expMs) && expMs > nowMs)) {
      const normalized = entId.trim().toLowerCase();
      activeEntitlements.push(normalized);
      activeMeta[normalized] = {
        productId: typeof entInfo?.product_identifier === 'string' ? entInfo.product_identifier : null,
        expiresAt: expRaw,
      };
    }
  }
  const winningTier = resolvePlanFromEntitlements(activeEntitlements).tier;
  const meta = activeMeta[winningTier] || Object.values(activeMeta)[0] || null;
  return {
    ok: true,
    activeEntitlements,
    productId: meta?.productId ?? null,
    expirationDate: meta?.expiresAt ?? null,
  };
}

/**
 * POST /api/billing/revenuecat/webhook
 * Receives signed RevenueCat subscription lifecycle webhooks and updates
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
    const payload = await req.json();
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

    const eventEnv = String(event.environment || 'PRODUCTION').toUpperCase();
    const isTestStoreConfigured = (process.env.NEXT_PUBLIC_REVENUECAT_API_KEY || '').trim().startsWith('test_');
    const isProductionRuntime =
      process.env.NODE_ENV === 'production';
    if (
      eventEnv === 'SANDBOX' &&
      isProductionRuntime &&
      !isTestStoreConfigured
    ) {
      return NextResponse.json({ ok: true, ignored: 'sandbox_event_in_production' });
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

      // Prefer authoritative REST lookup when REVENUECAT_SECRET_API_KEY is available
      // so partial expirations, transfers, and multi-entitlement states stay accurate.
      // On transient REST failure, return 502 so RevenueCat retries instead of
      // silently downgrading to unverified webhook payload fields.
      let authoritative: Extract<
        Awaited<ReturnType<typeof fetchAuthoritativeEntitlements>>,
        { ok: true }
      > | null = null;
      if (rcSecretKey) {
        const lookup = await fetchAuthoritativeEntitlements(orgId, rcSecretKey);
        if (!lookup.ok) {
          return NextResponse.json(
            { ok: false, error: `RevenueCat subscriber verification failed (HTTP ${lookup.status})` },
            { status: 502 }
          );
        }
        authoritative = lookup;
      }

      let resolved;
      let productId: string | null;
      let expirationIso: string | null;

      if (authoritative) {
        resolved = resolvePlanFromEntitlements(authoritative.activeEntitlements);
        productId = authoritative.productId;
        expirationIso = authoritative.expirationDate;
      } else {
        const entitlementIds: string[] = Array.isArray(event.entitlement_ids)
          ? event.entitlement_ids.filter((v: unknown): v is string => typeof v === 'string')
          : typeof event.entitlement_id === 'string' && event.entitlement_id
          ? [event.entitlement_id]
          : [];
        const isTransferSource =
          eventType === 'TRANSFER' &&
          Array.isArray(event.transferred_from) &&
          event.transferred_from.includes(orgId) &&
          !(Array.isArray(event.transferred_to) && event.transferred_to.includes(orgId));
        const isRevoking =
          eventType === 'EXPIRATION' || eventType === 'SUBSCRIPTION_PAUSED' || isTransferSource;
        resolved = isRevoking
          ? {
              tier: 'free' as const,
              dailyLimit: REVLET_MAIL_PLANS.free.dailyLimit,
              monthlyLimit: REVLET_MAIL_PLANS.free.monthlyLimit,
              overagesEnabled: false,
              slaLabel: REVLET_MAIL_PLANS.free.slaLabel,
            }
          : resolvePlanFromEntitlements(entitlementIds);
        productId = typeof event.product_id === 'string' ? event.product_id : null;
        const expirationMs = typeof event.expiration_at_ms === 'number' ? event.expiration_at_ms : null;
        expirationIso = expirationMs ? new Date(expirationMs).toISOString() : null;
      }

      const status =
        eventType === 'SUBSCRIPTION_PAUSED' && resolved.tier === 'free'
          ? 'paused'
          : resolved.tier === 'free'
          ? eventType === 'EXPIRATION'
            ? 'expired'
            : 'free'
          : eventType === 'BILLING_ISSUE'
          ? 'billing_issue'
          : eventType === 'CANCELLATION'
          ? 'canceling'
          : 'active';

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

        const lastEventTs = Number(freshOrg.data()?.mailBillingLastEventTimestampMs || 0);
        if (lastEventTs > 0 && eventTimestampMs < lastEventTs) {
          return { applied: false, reason: 'out_of_order_event' as const };
        }

        tx.update(orgRef, {
          mailPlanTier: resolved.tier,
          mailDailyLimit: resolved.dailyLimit,
          mailMonthlyLimit: resolved.monthlyLimit,
          mailOveragesEnabled: resolved.overagesEnabled,
          mailBillingProvider: 'revenuecat',
          mailBillingEnvironment: eventEnv.toLowerCase(),
          mailBillingStatus: status,
          mailBillingProductId: productId,
          mailBillingExpiresAt: expirationIso,
          mailBillingUpdatedAt: new Date().toISOString(),
          mailBillingLastEventType: eventType,
          mailBillingLastEventTimestampMs: eventTimestampMs,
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
