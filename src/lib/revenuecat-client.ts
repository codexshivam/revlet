'use client';

import {
  Purchases,
  ErrorCode,
  type CustomerInfo,
  type Offering,
  type Package,
} from '@revenuecat/purchases-js';
import { resolvePlanFromEntitlements, type RevletMailPlanTier } from '@/lib/revenuecat-plans';

export interface OrgBillingSnapshot {
  configured: boolean;
  isTestStore: boolean;
  orgId: string;
  tier: RevletMailPlanTier | null;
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
  isTestStore: boolean,
): OrgBillingSnapshot {
  const activeEntitlements = Object.keys(customerInfo.entitlements.active || {});
  const resolved = resolvePlanFromEntitlements(activeEntitlements);

  const activeEntObj = resolved.tier ? customerInfo.entitlements.active?.[resolved.tier] : null;
  const expDate = activeEntObj?.expirationDate ? new Date(activeEntObj.expirationDate).toISOString() : null;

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

async function readSnapshot(orgId: string): Promise<OrgBillingSnapshot> {
  const apiKey = getRevenueCatPublicApiKey();
  if (!apiKey) {
    return {
      configured: false,
      isTestStore: false,
      orgId,
      tier: null,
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

// The SDK has one mutable app user per tab. Hold it through purchase completion.
let tail: Promise<void> = Promise.resolve();
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const result = tail.then(work);
  tail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}
export function fetchOrgBillingSnapshot(orgId: string) {
  return serialized(() => readSnapshot(orgId));
}

export function purchaseOrgPackage(params: { orgId: string; rcPackage: Package; customerEmail?: string }) {
  return serialized(async () => {
    const purchases = await getPurchasesForOrg(params.orgId);
    try {
      await purchases.purchase({
        rcPackage: params.rcPackage,
        ...(params.customerEmail ? { customerEmail: params.customerEmail } : {}),
      });
      return { cancelled: false };
    } catch (err) {
      if ((err as { errorCode?: unknown })?.errorCode === ErrorCode.UserCancelledError) {
        return { cancelled: true };
      }
      throw err;
    }
  });
}
