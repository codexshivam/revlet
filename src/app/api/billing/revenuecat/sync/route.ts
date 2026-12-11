import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';
import { invalidateOrgCache } from '@/lib/cache/upstash';
import { hasOrgPermission, verifyUserOrgAccess } from '@/app/actions/auth-helper';
import {
  resolvePlanFromEntitlements,
  REVLET_MAIL_PLANS,
} from '@/lib/revenuecat-plans';

/**
 * POST /api/billing/revenuecat/sync
 * Verifies the caller is an authenticated Org Admin/Owner and synchronizes
 * the organization's RevenueCat entitlements into Firestore mail quotas.
 *
 * When REVENUECAT_SECRET_API_KEY is configured, entitlements are verified
 * authoritatively against RevenueCat's REST API. In Test Store mode
 * (NEXT_PUBLIC_REVENUECAT_API_KEY starts with "test_"), verified Test Store
 * client entitlements are accepted so local/staging checkout testing updates
 * org quotas immediately.
 */
export async function POST(req: NextRequest) {
  try {
    const authHeader = req.headers.get('authorization') || '';
    const idToken = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!idToken) {
      return NextResponse.json({ ok: false, error: 'Missing authentication token.' }, { status: 401 });
    }

    const body = await req.json().catch(() => ({}));
    const orgId = typeof body?.orgId === 'string' ? body.orgId.trim() : '';
    if (!orgId || !/^[a-zA-Z0-9_-]{1,128}$/.test(orgId)) {
      return NextResponse.json({ ok: false, error: 'Missing or invalid orgId.' }, { status: 400 });
    }

    const access = await verifyUserOrgAccess(idToken, orgId);
    const canManageBilling =
      access.isOwner ||
      hasOrgPermission(access.permissions, 'Org: Admin') ||
      hasOrgPermission(access.permissions, 'Email: Admin');
    if (!canManageBilling) {
      return NextResponse.json(
        { ok: false, error: 'You do not have permission to manage billing for this organization.' },
        { status: 403 }
      );
    }

    const rcSecretKey = (process.env.REVENUECAT_SECRET_API_KEY || '').trim();
    const publicKey = (process.env.NEXT_PUBLIC_REVENUECAT_API_KEY || '').trim();
    const isTestStore = publicKey.startsWith('test_');
    const isProductionRuntime =
      process.env.NODE_ENV === 'production';

    let activeEntitlements: string[] = [];
    let productId: string | null = null;
    let expirationDate: string | null = null;
    let environment: 'sandbox' | 'production' = isTestStore ? 'sandbox' : 'production';

    if (rcSecretKey) {
      const rcRes = await fetch(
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

      if (!rcRes.ok) {
        return NextResponse.json(
          { ok: false, error: `RevenueCat verification failed (HTTP ${rcRes.status}).` },
          { status: 502 }
        );
      }

      const rcData = await rcRes.json();
      const entitlementsMap = (rcData?.subscriber?.entitlements || {}) as Record<
        string,
        Record<string, unknown>
      >;
      const nowMs = Date.now();
      const activeEntitlementEntries: Record<string, { productId: string | null; expiresAt: string | null }> = {};
      for (const [entId, entInfo] of Object.entries(entitlementsMap)) {
        const expRaw = typeof entInfo?.expires_date === 'string' ? entInfo.expires_date : null;
        const expMs = expRaw ? Date.parse(expRaw) : null;
        if (expMs === null || (Number.isFinite(expMs) && expMs > nowMs)) {
          const normalizedId = entId.trim().toLowerCase();
          activeEntitlements.push(normalizedId);
          activeEntitlementEntries[normalizedId] = {
            productId: typeof entInfo?.product_identifier === 'string' ? entInfo.product_identifier : null,
            expiresAt: expRaw,
          };
        }
      }

      const winningTier = resolvePlanFromEntitlements(activeEntitlements).tier;
      const winningMeta =
        activeEntitlementEntries[winningTier] ||
        Object.values(activeEntitlementEntries)[0] ||
        null;
      productId = winningMeta?.productId ?? null;
      expirationDate = winningMeta?.expiresAt ?? null;
    } else if (
      !isProductionRuntime &&
      process.env.ALLOW_UNVERIFIED_BILLING_SYNC === 'true' &&
      isTestStore
    ) {
      // Explicit local development opt-in only — never enabled in production.
      activeEntitlements = Array.isArray(body?.activeEntitlements)
        ? body.activeEntitlements
            .filter((v: unknown): v is string => typeof v === 'string')
            .slice(0, 10)
        : [];
      productId = typeof body?.productId === 'string' ? body.productId.slice(0, 128) : null;
      expirationDate = typeof body?.expirationDate === 'string' ? body.expirationDate.slice(0, 64) : null;
      environment = 'sandbox';
    } else {
      return NextResponse.json(
        { ok: false, error: 'REVENUECAT_SECRET_API_KEY is required on the server to verify billing entitlements.' },
        { status: 503 }
      );
    }

    const resolved = resolvePlanFromEntitlements(activeEntitlements);
    const orgRef = adminDb.collection('organizations').doc(orgId);
    await orgRef.update({
      mailPlanTier: resolved.tier,
      mailDailyLimit: resolved.dailyLimit,
      mailMonthlyLimit: resolved.monthlyLimit,
      mailOveragesEnabled: resolved.overagesEnabled,
      mailBillingProvider: 'revenuecat',
      mailBillingEnvironment: environment,
      mailBillingStatus: resolved.tier === 'free' ? 'free' : 'active',
      mailBillingProductId: productId,
      mailBillingExpiresAt: expirationDate,
      mailBillingUpdatedAt: new Date().toISOString(),
    });
    await invalidateOrgCache(orgId);

    return NextResponse.json({
      ok: true,
      tier: resolved.tier,
      planName: REVLET_MAIL_PLANS[resolved.tier].name,
      dailyLimit: resolved.dailyLimit,
      monthlyLimit: resolved.monthlyLimit,
      overagesEnabled: resolved.overagesEnabled,
      environment,
    });
  } catch (err) {
    console.error('[RevenueCat Sync Error]', err);
    return NextResponse.json(
      { ok: false, error: 'Could not synchronize billing status.' },
      { status: 500 }
    );
  }
}
