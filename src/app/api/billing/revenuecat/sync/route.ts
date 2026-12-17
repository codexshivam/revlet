import { NextRequest, NextResponse } from 'next/server';
import { hasOrgPermission, verifyUserOrgAccess } from '@/app/actions/auth-helper';
import { reconcileBilling, type BillingAction } from '@/lib/billing-reconcile';
import { knownPackage } from '@/lib/billing-catalog';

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

    const access = await verifyUserOrgAccess(idToken, orgId).catch(() => null);
    if (!access) return NextResponse.json({ error: 'Billing access denied.' }, { status: 403 });
    const canManageBilling =
      access.isOwner ||
      hasOrgPermission(access.permissions, 'Org: Admin') ||
      hasOrgPermission(access.permissions, 'Email: Admin');
    if (!canManageBilling) {
      return NextResponse.json(
        { ok: false, error: 'You do not have permission to manage billing for this organization.' },
        { status: 403 },
      );
    }

    let action: BillingAction = { type: 'sync' };
    if (body.action === 'begin' || body.action === 'cancel') {
      const attempt = body.attempt;
      if (typeof attempt !== 'string' || !/^[a-f0-9-]{36}$/.test(attempt)) {
        return NextResponse.json({ error: 'Invalid checkout reference.' }, { status: 400 });
      }
      if (body.action === 'begin') {
        if (!knownPackage(body.packageId))
          return NextResponse.json({ error: 'Unknown package.' }, { status: 400 });
        if (
          !process.env.NEXT_PUBLIC_REVENUECAT_API_KEY?.trim() ||
          (process.env.NODE_ENV === 'production' &&
            process.env.NEXT_PUBLIC_REVENUECAT_API_KEY.trim().startsWith('test_'))
        ) {
          return NextResponse.json({ error: 'Checkout unavailable.' }, { status: 503 });
        }
        action = { type: 'begin', attempt, packageId: body.packageId };
      } else action = { type: 'cancel', attempt };
    }
    const state = await reconcileBilling(orgId, action);
    if ('ignored' in state) return NextResponse.json({ error: 'Organization unavailable.' }, { status: 404 });
    return NextResponse.json({ ok: true, ...state });
  } catch {
    return NextResponse.json(
      { ok: false, error: 'Unable to verify payment. Sync before retrying.' },
      { status: 503 },
    );
  }
}
