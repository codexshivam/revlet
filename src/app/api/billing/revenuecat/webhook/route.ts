import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';
import {
  resolvePlanFromEntitlements,
  REVLET_MAIL_PLANS,
} from '@/lib/revenuecat-plans';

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

/**
 * POST /api/billing/revenuecat/webhook
 * Receives signed RevenueCat subscription lifecycle webhooks and updates
 * organizations/{orgId} mail quotas & plan metadata atomically.
 */
export async function POST(req: NextRequest) {
  if (!verifyWebhookAuth(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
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

    const orgId = String(event.app_user_id || event.original_app_user_id || '').trim();
    if (!orgId || orgId.startsWith('$RCAnonymousID:')) {
      return NextResponse.json({ ok: true, ignored: 'anonymous_or_missing_org' });
    }

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const orgSnap = await orgRef.get();
    if (!orgSnap.exists) {
      return NextResponse.json({ ok: true, ignored: 'org_not_found' });
    }

    const entitlementIds: string[] = Array.isArray(event.entitlement_ids)
      ? event.entitlement_ids.filter((v: unknown): v is string => typeof v === 'string')
      : typeof event.entitlement_id === 'string' && event.entitlement_id
      ? [event.entitlement_id]
      : [];

    const isRevoking = eventType === 'EXPIRATION';
    const resolved = isRevoking
      ? {
          tier: 'free' as const,
          dailyLimit: REVLET_MAIL_PLANS.free.dailyLimit,
          monthlyLimit: REVLET_MAIL_PLANS.free.monthlyLimit,
          overagesEnabled: false,
          slaLabel: REVLET_MAIL_PLANS.free.slaLabel,
        }
      : resolvePlanFromEntitlements(entitlementIds);

    const expirationMs = typeof event.expiration_at_ms === 'number' ? event.expiration_at_ms : null;
    const status =
      eventType === 'EXPIRATION'
        ? 'expired'
        : eventType === 'BILLING_ISSUE'
        ? 'billing_issue'
        : eventType === 'CANCELLATION'
        ? 'canceling'
        : 'active';

    await orgRef.update({
      mailPlanTier: resolved.tier,
      mailDailyLimit: resolved.dailyLimit,
      mailMonthlyLimit: resolved.monthlyLimit,
      mailOveragesEnabled: resolved.overagesEnabled,
      mailBillingProvider: 'revenuecat',
      mailBillingEnvironment: String(event.environment || 'PRODUCTION').toLowerCase(),
      mailBillingStatus: status,
      mailBillingProductId: typeof event.product_id === 'string' ? event.product_id : null,
      mailBillingExpiresAt: expirationMs ? new Date(expirationMs).toISOString() : null,
      mailBillingUpdatedAt: new Date().toISOString(),
      mailBillingLastEventType: eventType,
    });

    return NextResponse.json({
      ok: true,
      orgId,
      eventType,
      tier: resolved.tier,
      dailyLimit: resolved.dailyLimit,
      monthlyLimit: resolved.monthlyLimit,
    });
  } catch (err) {
    console.error('[RevenueCat Webhook Error]', err);
    return NextResponse.json({ ok: false, error: 'Webhook processing failed.' }, { status: 500 });
  }
}
