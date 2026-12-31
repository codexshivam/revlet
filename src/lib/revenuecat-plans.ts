export type PaidRevletMailPlanTier = 'standard' | 'pro';
export type RevletMailPlanTier = 'free' | PaidRevletMailPlanTier;
export type RevletBillingInterval = 'monthly' | 'annual';

export const REVENUECAT_ENTITLEMENTS = {
  standard: 'standard',
  pro: 'pro',
} as const;

export const REVENUECAT_PACKAGES = {
  standard_monthly: 'standard_monthly',
  standard_annual: 'standard_annual',
  pro_monthly: 'pro_monthly',
  pro_annual: 'pro_annual',
} as const;

export const REVENUECAT_PRODUCTS = {
  standard_monthly: 'revlet_mail_standard_monthly',
  standard_annual: 'revlet_mail_standard_annual',
  pro_monthly: 'revlet_mail_pro_monthly',
  pro_annual: 'revlet_mail_pro_annual',
} as const;

export interface RevletMailPlanSpec {
  tier: RevletMailPlanTier;
  name: string;
  tagline: string;
  monthlyPriceUsd: number;
  annualPriceUsd: number;
  annualMonthlyEquivalentUsd: number;
  monthlyPriceInr: number;
  annualPriceInr: number;
  annualSavingsPct: number;
  monthlyLimit: number;
  dailyLimit: number;
  storageGb: number;
  storageLabel: string;
  combinedInboxLimit: number | null;
  agentInboxLimit: number | null;
  migrationEnabled: boolean;
  overagePer1kUsd: number | null;
  overageLabel: string;
  slaLabel: string;
  mailboxLimitLabel: string;
  badge?: string;
  features: string[];
  excludedFeatures?: string[];
}

export const REVLET_MAIL_PLANS: Record<RevletMailPlanTier, RevletMailPlanSpec> = {
  free: {
    tier: 'free',
    name: 'Free',
    tagline: 'Custom-domain email and autonomous agent inboxes to get started with zero card.',
    monthlyPriceUsd: 0,
    annualPriceUsd: 0,
    annualMonthlyEquivalentUsd: 0,
    monthlyPriceInr: 0,
    annualPriceInr: 0,
    annualSavingsPct: 0,
    monthlyLimit: 500,
    dailyLimit: 100,
    storageGb: 5,
    storageLabel: '5 GB',
    combinedInboxLimit: 5,
    agentInboxLimit: 5,
    migrationEnabled: false,
    overagePer1kUsd: null,
    overageLabel: 'None (hard stop at 500/mo)',
    slaLabel: 'Community & Docs',
    mailboxLimitLabel: '5 combined (human + agent)',
    badge: 'Default',
    features: [
      '5 combined inboxes (human + agent)',
      '5 GB organization storage',
      '500 monthly sends (100 / rolling 24h)',
      'Custom domain with SPF, DKIM & DMARC',
      'Mail MCP, Agent REST API, Webhooks & SSE',
      'Official TypeScript, Python & Rust SDKs',
      'Draft approval queue & activity timeline',
    ],
    excludedFeatures: [
      'Email migration not included',
      'No overage billing (hard stop at 500/mo)',
      'Legal & compliance tools not included',
    ],
  },
  standard: {
    tier: 'standard',
    name: 'Standard',
    tagline: 'Professional business email and unlimited agent inboxes for your whole organization.',
    monthlyPriceUsd: 4.99,
    annualPriceUsd: 49.9,
    annualMonthlyEquivalentUsd: 4.16,
    monthlyPriceInr: 400,
    annualPriceInr: 4_000,
    annualSavingsPct: 17,
    monthlyLimit: 1_000,
    dailyLimit: 100,
    storageGb: 50,
    storageLabel: '50 GB',
    combinedInboxLimit: null,
    agentInboxLimit: 25,
    migrationEnabled: true,
    overagePer1kUsd: 1.5,
    overageLabel: '$1.50 / 1,000 extra sends',
    slaLabel: 'Standard Support',
    mailboxLimitLabel: 'Unlimited',
    features: [
      '50 GB organization storage',
      'Unlimited human users & up to 25 Agent Inboxes',
      '1,000 monthly sends (100 / rolling 24h)',
      'Overage rate: $1.50 / 1,000 extra sends',
      'Email migration included (Google, M365, IMAP, MBOX/EML)',
      'Up to 25 email aliases per user',
      'Unlimited group emails & shared inboxes',
      'Full IMAP, POP, Webmail & Mail MCP',
    ],
    excludedFeatures: [
      'Legal & compliance tools not included',
      'Priority support not included',
    ],
  },
  pro: {
    tier: 'pro',
    name: 'Pro',
    tagline:
      'Built for growing teams and production agent fleets needing volume, compliance, and priority support.',
    monthlyPriceUsd: 44.99,
    annualPriceUsd: 449.9,
    annualMonthlyEquivalentUsd: 37.49,
    monthlyPriceInr: 3_500,
    annualPriceInr: 35_000,
    annualSavingsPct: 17,
    monthlyLimit: 25_000,
    dailyLimit: 2_500,
    storageGb: 250,
    storageLabel: '250 GB',
    combinedInboxLimit: null,
    agentInboxLimit: 200,
    migrationEnabled: true,
    overagePer1kUsd: 1.0,
    overageLabel: '$1.00 / 1,000 extra sends',
    slaLabel: 'Priority Support',
    mailboxLimitLabel: 'Unlimited',
    badge: 'Recommended',
    features: [
      '250 GB organization storage',
      'Unlimited human users & up to 200 Agent Inboxes',
      '25,000 monthly sends (2,500 / rolling 24h)',
      'Overage rate: $1.00 / 1,000 extra sends',
      'Email migration included (Google, M365, IMAP, MBOX/EML)',
      'Unlimited aliases, group emails & shared inboxes',
      'Full IMAP, POP, Webmail & Mail MCP',
      'DLP, Quarantine, Legal Holds & SIEM audit logs',
      'Priority support',
    ],
  },
};

export interface CapabilityMatrixRow {
  label: string;
  free: string;
  standard: string;
  pro: string;
}

export const MAIL_CAPABILITY_MATRIX: CapabilityMatrixRow[] = [
  { label: 'Custom domain', free: 'Included', standard: 'Included', pro: 'Included' },
  { label: 'Organization storage', free: '5 GB', standard: '50 GB', pro: '250 GB' },
  { label: 'Human mailboxes', free: 'Up to 5 (combined)', standard: 'Unlimited', pro: 'Unlimited' },
  { label: 'Agent Inboxes', free: 'Up to 5 (combined)', standard: '25', pro: '200' },
  { label: 'Monthly sends', free: '500', standard: '1,000', pro: '25,000' },
  { label: 'Rolling 24h recipients', free: '100', standard: '100', pro: '2,500' },
  { label: 'Overage charge', free: 'None (hard stop)', standard: '$1.50 / 1k sends', pro: '$1.00 / 1k sends' },
  { label: 'Email migration', free: 'Not included', standard: 'Included', pro: 'Included' },
  { label: 'Max aliases / user', free: '5', standard: '25', pro: 'Unlimited' },
  { label: 'Shared inboxes & groups', free: '—', standard: 'Unlimited', pro: 'Unlimited' },
  { label: 'IMAP, POP & Webmail', free: 'Yes', standard: 'Yes', pro: 'Yes' },
  { label: 'Mail MCP & Agent API/SDKs', free: 'Included', standard: 'Included', pro: 'Included' },
  { label: 'Legal & compliance', free: 'No', standard: 'No', pro: 'Yes' },
  { label: 'Priority support', free: 'No', standard: 'No', pro: 'Yes' },
];

export function resolvePlanFromEntitlements(ids: Iterable<string>) {
  const grants = new Set(ids);
  const tier = grants.has('pro') ? 'pro' : grants.has('standard') ? 'standard' : null;
  const spec = tier ? REVLET_MAIL_PLANS[tier] : null;
  return {
    tier,
    dailyLimit: spec?.dailyLimit ?? 0,
    monthlyLimit: spec?.monthlyLimit ?? 0,
    slaLabel: spec?.slaLabel ?? '',
    overagesEnabled: false,
  } as const;
}

export function resolvePlanFromLimits(monthlyLimit?: number | null): RevletMailPlanTier {
  const limit = Number(monthlyLimit ?? 1000);
  if (limit >= REVLET_MAIL_PLANS.pro.monthlyLimit) return 'pro';
  return 'standard';
}

type BillingOrg = {
  mailBillingStatus?: unknown;
  mailBillingExpiresAt?: unknown;
  mailBillingEnvironment?: unknown;
  mailBillingProvider?: unknown;
  mailPlanTier?: unknown;
  mailMonthlyLimit?: unknown;
  mailDailyLimit?: unknown;
};

function isFreeTier(value: unknown): boolean {
  return value === 'free' || value === 'try_agents';
}

export function hasMailAccess(org: BillingOrg, now = Date.now()) {
  if (org.mailBillingProvider === 'free' || org.mailBillingProvider === 'try_agents') {
    return org.mailBillingStatus === 'active' && isFreeTier(org.mailPlanTier);
  }
  if (org.mailBillingProvider === 'admin_override') {
    return org.mailBillingStatus === 'active' &&
      (isFreeTier(org.mailPlanTier) || org.mailPlanTier === 'standard' || org.mailPlanTier === 'pro') &&
      (org.mailBillingExpiresAt == null ||
        (typeof org.mailBillingExpiresAt === 'string' && Date.parse(org.mailBillingExpiresAt) > now));
  }
  if (org.mailBillingProvider === 'trial') {
    return (
      org.mailBillingStatus === 'active' &&
      (org.mailPlanTier === 'standard' || org.mailPlanTier === 'pro') &&
      typeof org.mailBillingExpiresAt === 'string' &&
      Date.parse(org.mailBillingExpiresAt) > now
    );
  }
  if (!org.mailBillingProvider && !org.mailBillingStatus) return true;
  return (
    (org.mailPlanTier === 'standard' || org.mailPlanTier === 'pro') &&
    ['active', 'canceling', 'billing_issue'].includes(String(org.mailBillingStatus)) &&
    (org.mailBillingEnvironment === 'production' ||
      (process.env.NODE_ENV !== 'production' && org.mailBillingEnvironment === 'sandbox')) &&
    typeof org.mailBillingExpiresAt === 'string' &&
    Date.parse(org.mailBillingExpiresAt) > now
  );
}

export function isTrialActive(org: BillingOrg, now = Date.now()) {
  return (
    org.mailBillingProvider === 'trial' &&
    org.mailBillingStatus === 'active' &&
    typeof org.mailBillingExpiresAt === 'string' &&
    Date.parse(org.mailBillingExpiresAt) > now
  );
}

export function resolveOrgPlanTier(org?: BillingOrg | null): RevletMailPlanTier {
  if (!org || !hasMailAccess(org)) return 'standard';
  if (org.mailPlanTier === 'pro') return 'pro';
  if (isFreeTier(org.mailPlanTier)) return 'free';
  if (org.mailPlanTier || org.mailBillingStatus) return 'standard';
  return resolvePlanFromLimits(typeof org.mailMonthlyLimit === 'number' ? org.mailMonthlyLimit : null);
}

export function sendingLimits(org: BillingOrg) {
  if (!hasMailAccess(org)) return { dailyLimit: 0, monthlyLimit: 0 };
  const plan = REVLET_MAIL_PLANS[resolveOrgPlanTier(org)];
  function cap(value: unknown, max: number) {
    return typeof value === 'number' && Number.isSafeInteger(value) ? Math.max(0, Math.min(max, value)) : max;
  }
  return {
    dailyLimit: cap(org.mailDailyLimit, plan.dailyLimit),
    monthlyLimit: cap(org.mailMonthlyLimit, plan.monthlyLimit),
  };
}
