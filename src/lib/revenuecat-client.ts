'use client';

import {
  Purchases,
  type CustomerInfo,
  type Offering,
  type Package,
} from '@revenuecat/purchases-js';
import {
  resolvePlanFromEntitlements,
  type RevletMailPlanTier,
} from '@/lib/revenuecat-plans';

export interface OrgBillingSnapshot {
  configured: boolean;
  isTestStore: boolean;
  orgId: string;
  tier: RevletMailPlanTier;
  activeEntitlements: string[];
  activeProductIds: string[];
  expirationDate: string | null;
  managementUrl: string | null;
  offering: Offering | null;
  packagesById: Record<string, Package>;
  customerInfo: CustomerInfo | null;
}

let configuredAppUserId: string | null = null;

export function getRevenueCatPublicApiKey(): string {
  return (process.env.NEXT_PUBLIC_REVENUECAT_API_KEY || '').trim();
}

export function isRevenueCatTestStoreKey(apiKey = getRevenueCatPublicApiKey()): boolean {
  return apiKey.startsWith('test_');
}

async function getPurchasesForOrg(orgId: string): Promise<Purchases> {
  const apiKey = getRevenueCatPublicApiKey();
  if (!apiKey) {
    throw new Error('NEXT_PUBLIC_REVENUECAT_API_KEY is not configured.');
  }

  if (!Purchases.isConfigured()) {
    const instance = Purchases.configure({
      apiKey,
      appUserId: orgId,
    });
    configuredAppUserId = orgId;
    return instance;
  }

  const instance = Purchases.getSharedInstance();
  if (configuredAppUserId !== orgId) {
    await instance.changeUser(orgId);
    configuredAppUserId = orgId;
  }
  return instance;
}

function summarizeCustomerInfo(
  orgId: string,
  customerInfo: CustomerInfo,
  offering: Offering | null,
  isTestStore: boolean
): OrgBillingSnapshot {
  const activeEntitlements = Object.keys(customerInfo.entitlements.active || {});
  const resolved = resolvePlanFromEntitlements(activeEntitlements);

  const activeEntObj =
    customerInfo.entitlements.active?.[resolved.tier] ||
    Object.values(customerInfo.entitlements.active || {})[0] ||
    null;

  const expDate = activeEntObj?.expirationDate
    ? new Date(activeEntObj.expirationDate).toISOString()
    : null;

  const packagesById: Record<string, Package> = {};
  for (const pkg of offering?.availablePackages || []) {
    packagesById[pkg.identifier] = pkg;
  }

  const activeProductIds = Array.from(customerInfo.activeSubscriptions || []);

  return {
    configured: true,
    isTestStore,
    orgId,
    tier: resolved.tier,
    activeEntitlements,
    activeProductIds,
    expirationDate: expDate,
    managementUrl: customerInfo.managementURL || null,
    offering,
    packagesById,
    customerInfo,
  };
}

export async function fetchOrgBillingSnapshot(orgId: string): Promise<OrgBillingSnapshot> {
  const apiKey = getRevenueCatPublicApiKey();
  if (!apiKey) {
    return {
      configured: false,
      isTestStore: false,
      orgId,
      tier: 'free',
      activeEntitlements: [],
      activeProductIds: [],
      expirationDate: null,
      managementUrl: null,
      offering: null,
      packagesById: {},
      customerInfo: null,
    };
  }

  const purchases = await getPurchasesForOrg(orgId);
  const [customerInfo, offerings] = await Promise.all([
    purchases.getCustomerInfo(),
    purchases.getOfferings(),
  ]);

  const currentOffering = offerings.current || offerings.all?.default || null;
  return summarizeCustomerInfo(orgId, customerInfo, currentOffering, isRevenueCatTestStoreKey(apiKey));
}

export async function purchaseOrgPackage(params: {
  orgId: string;
  rcPackage: Package;
  customerEmail?: string;
}): Promise<{
  snapshot: OrgBillingSnapshot;
  cancelled: boolean;
}> {
  const apiKey = getRevenueCatPublicApiKey();
  const purchases = await getPurchasesForOrg(params.orgId);

  try {
    const result = await purchases.purchase({
      rcPackage: params.rcPackage,
      ...(params.customerEmail ? { customerEmail: params.customerEmail } : {}),
    });
    const offerings = await purchases.getOfferings();
    const currentOffering = offerings.current || offerings.all?.default || null;
    return {
      snapshot: summarizeCustomerInfo(
        params.orgId,
        result.customerInfo,
        currentOffering,
        isRevenueCatTestStoreKey(apiKey)
      ),
      cancelled: false,
    };
  } catch (err: unknown) {
    const maybeErr = err as { errorCode?: number | string; userCancelled?: boolean; message?: string };
    if (
      maybeErr?.userCancelled ||
      String(maybeErr?.errorCode || '').toLowerCase().includes('cancel') ||
      String(maybeErr?.message || '').toLowerCase().includes('cancel')
    ) {
      const snapshot = await fetchOrgBillingSnapshot(params.orgId);
      return { snapshot, cancelled: true };
    }
    throw err;
  }
}
