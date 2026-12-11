import { handleApiError } from '@/lib/security/api-error';
import { readBoundedJson } from '@/lib/security/request-json';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';
import { invalidateOrgCache } from '@/lib/cache/upstash';
import { hasOrgPermission, verifyUserOrgAccess } from '@/app/actions/auth-helper';
import { resolveOrgPlanTier, REVLET_MAIL_PLANS } from '@/lib/revenuecat-plans';
import { billingEnvironment, fetchRevenueCatSubscriber, revenueCatBillingFields } from '@/lib/revenuecat-subscriber';

export async function POST(req: NextRequest) {
  try {
    const authHeader = req.headers.get('authorization') || '';
    const idToken = authHeader.match(/^Bearer +([^\s]+)$/i)?.[1];
    if (!idToken) {
      return NextResponse.json({ ok: false, error: 'Missing authentication token.' }, { status: 401 });
    }

    const parsed = await readBoundedJson(req, 4_096);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data as { orgId?: unknown } | null;
    const orgId = typeof body?.orgId === 'string' ? body.orgId.trim() : '';
    if (!orgId || !/^[a-zA-Z0-9_-]{1,128}$/.test(orgId)) {
      return NextResponse.json({ ok: false, error: 'Missing or invalid orgId.' }, { status: 400 });
    }

    const access = await verifyUserOrgAccess(idToken, orgId);
    const canManageBilling =
      access.isOwner ||
      hasOrgPermission(access.permissions, 'Org: Admin') ||
      hasOrgPermission(access.permissions, ['Email: Admin', 'Billing: Manage']);
    if (!canManageBilling) {
      return NextResponse.json(
        { ok: false, error: 'You do not have permission to manage billing for this organization.' },
        { status: 403 }
      );
    }

    const secret = process.env.REVENUECAT_SECRET_API_KEY?.trim();
    if (!secret) {
      return NextResponse.json({ ok: false, error: 'RevenueCat verification is unavailable.' }, { status: 503 });
    }

    let snapshot;
    try {
      snapshot = await fetchRevenueCatSubscriber(orgId, secret);
    } catch (error) {
      console.error('[RevenueCat Sync Verification]', error);
      return NextResponse.json({ ok: false, error: 'RevenueCat verification failed.' }, { status: 502 });
    }

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const result = await adminDb.runTransaction(async tx => {
      const org = (await tx.get(orgRef)).data();
      if (!org) return null;
      if (Number(org.mailBillingObservedAtMs || 0) >= snapshot.observedAt) return { applied: false, org };
      const fields = revenueCatBillingFields(snapshot, org);
      tx.update(orgRef, fields);
      return { applied: true, org: fields };
    });
    if (!result) return NextResponse.json({ ok: false, error: 'Organization not found.' }, { status: 404 });
    if (result.applied) await invalidateOrgCache(orgId);
    const tier = resolveOrgPlanTier(result.org);
    return NextResponse.json({
      ok: true,
      tier,
      planName: REVLET_MAIL_PLANS[tier].name,
      dailyLimit: result.org.mailDailyLimit,
      monthlyLimit: result.org.mailMonthlyLimit,
      overagesEnabled: result.org.mailOveragesEnabled,
      environment: result.org.mailBillingEnvironment ?? billingEnvironment(),
    });
  } catch (err) {
    return handleApiError(err, {
      action: 'billing/revenuecat/sync',
      fallbackMessage: 'Could not synchronize billing status.',
      fallbackStatus: 500,
    });
  }
}
