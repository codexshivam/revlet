'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  CreditCard,
  ExternalLink,
  Loader2,
  Minus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  AlertCircle,
} from 'lucide-react';
import { knownPackage, productFor } from '@/lib/billing-catalog';
import { useUser } from '@/firebase';
import { Button } from '@/components/ui/button';
import { toast } from '@/hooks/use-toast';
import { cn } from '@/lib/utils';
import {
  MAIL_CAPABILITY_MATRIX,
  REVENUECAT_PACKAGES,
  REVLET_MAIL_PLANS,
  type RevletBillingInterval,
  type RevletMailPlanTier,
} from '@/lib/revenuecat-plans';
import {
  fetchOrgBillingSnapshot,
  getRevenueCatPublicApiKey,
  purchaseOrgPackage,
  type OrgBillingSnapshot,
} from '@/lib/revenuecat-client';

interface EmailBillingPanelProps {
  orgId: string;
  orgName: string;
  dailySent: number;
  dailyLimit: number;
  monthlySent: number;
  monthlyLimit: number;
  assignedTier: RevletMailPlanTier | null;
  canManage: boolean;
  onPlanSynced?: (limits: {
    dailyLimit: number;
    monthlyLimit: number;
    tier: RevletMailPlanTier | null;
  }) => void;
}

type State = {
  status: string;
  expires: string | null;
  tier: RevletMailPlanTier | null;
  dailyLimit: number;
  monthlyLimit: number;
  packageId: string | null;
  legacy: boolean;
  blocked: boolean;
  reserved: boolean;
  pending: boolean;
};

export function EmailBillingPanel(props: EmailBillingPanelProps) {
  return <OrganizationBilling key={props.orgId} {...props} />;
}

function OrganizationBilling({
  orgId,
  orgName,
  dailySent,
  dailyLimit,
  monthlySent,
  monthlyLimit,
  assignedTier,
  canManage,
  onPlanSynced,
}: EmailBillingPanelProps) {
  const { user } = useUser();

  const [interval, setInterval] = useState<RevletBillingInterval>('monthly');
  const [snapshot, setSnapshot] = useState<OrgBillingSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [purchasingTier, setPurchasingTier] = useState<RevletMailPlanTier | null>(null);
  const [syncing, setSyncing] = useState(false);

  const loadSnapshot = useCallback(async (): Promise<OrgBillingSnapshot | null> => {
    if (!orgId) return null;
    setLoading(true);
    setLoadError(null);
    try {
      const next = await fetchOrgBillingSnapshot(orgId);
      setSnapshot(next);
      return next;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to load billing offerings right now.';
      setLoadError(msg);
      return null;
    } finally {
      setLoading(false);
    }
  }, [orgId]);

  const [synced, setVerified] = useState<State | null>(null);
  const verified: State | null = synced ?? (assignedTier ? {
    status: 'admin_override', tier: assignedTier, dailyLimit, monthlyLimit,
    packageId: null, expires: null, legacy: false, blocked: true, reserved: false, pending: false,
  } : null);
  const assigned = verified?.status === 'admin_override';
  const busy = React.useRef(false);
  const mounted = React.useRef(true);
  const notify = React.useRef(onPlanSynced);
  notify.current = onPlanSynced;

  const verify = useCallback(
    async (action = 'sync', attempt?: string, packageId?: string): Promise<State> => {
      if (!user || !canManage) throw Error('Billing permission required');
      const token = await user.getIdToken();
      const response = await fetch('/api/billing/revenuecat/sync', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId, action, attempt, packageId }),
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) throw Error('Verification failed');
      const data = await response.json();
      if (!data.ok) throw Error('Verification failed');
      if (mounted.current) {
        setVerified(data);
        if (!data.legacy) notify.current?.(data);
      }
      return data;
    },
    [canManage, user, orgId],
  );

  const reconcile = useCallback(
    async (manual = false) => {
      if (!canManage || !user || busy.current) return;
      busy.current = true;
      setSyncing(true);
      try {
        const data = await verify();
        if (manual)
          toast({
            title: data.pending
              ? 'Payment verification pending'
              : data.tier
                ? 'Subscription verified'
                : 'No active plan confirmed',
          });
      } catch {
        setVerified(null);
        toast({
          title: 'Could not verify subscription',
          description: 'Check your connection and sync again before paying.',
        });
      } finally {
        busy.current = false;
        setSyncing(false);
      }
    },
    [canManage, user, verify],
  );

  useEffect(() => {
    mounted.current = true;
    if (canManage && !assignedTier) {
      void loadSnapshot();
      void reconcile();
    } else setLoading(false);
    const online = () => void reconcile();
    window.addEventListener('online', online);
    return () => {
      mounted.current = false;
      window.removeEventListener('online', online);
    };
  }, [canManage, assignedTier, loadSnapshot, reconcile]);

  useEffect(() => {
    if (!(verified?.pending || (verified?.blocked && !verified.tier)) || purchasingTier) return;
    const timers = [3000, 12000, 45000].map((ms) => window.setTimeout(() => void reconcile(), ms));
    return () => timers.forEach(clearTimeout);
  }, [verified?.pending, verified?.blocked, verified?.tier, purchasingTier, reconcile]);

  const activePlan = verified?.tier ? REVLET_MAIL_PLANS[verified.tier] : null;
  const monthlyPct = Math.min(100, Math.round((monthlySent / Math.max(1, monthlyLimit)) * 100));
  const dailyPct = Math.min(100, Math.round((dailySent / Math.max(1, dailyLimit)) * 100));
  const isIndiaOrNepalLocale = useMemo(() => {
    if (typeof window === 'undefined') return false;
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      const lang = (navigator.language || '').toLowerCase();
      return (
        tz === 'Asia/Kolkata' ||
        tz === 'Asia/Calcutta' ||
        tz === 'Asia/Kathmandu' ||
        lang.endsWith('-in') ||
        lang.endsWith('-np')
      );
    } catch {
      return false;
    }
  }, []);

  const getPackageFor = (tier: RevletMailPlanTier, billingInterval: RevletBillingInterval) => {
    const key =
      tier === 'pro'
        ? billingInterval === 'annual'
          ? REVENUECAT_PACKAGES.pro_annual
          : REVENUECAT_PACKAGES.pro_monthly
        : billingInterval === 'annual'
          ? REVENUECAT_PACKAGES.standard_annual
          : REVENUECAT_PACKAGES.standard_monthly;
    return snapshot?.packagesById?.[key] || null;
  };

  const formatDisplayPrice = (tier: RevletMailPlanTier) => {
    const pkg = getPackageFor(tier, interval);
    const liveFormatted = pkg?.webBillingProduct?.currentPrice?.formattedPrice;
    if (liveFormatted) return liveFormatted;
    const spec = REVLET_MAIL_PLANS[tier];
    if (isIndiaOrNepalLocale) {
      return interval === 'annual'
        ? `₹${spec.annualPriceInr.toLocaleString('en-IN')}`
        : `₹${spec.monthlyPriceInr.toLocaleString('en-IN')}`;
    }
    return interval === 'annual'
      ? `$${spec.annualPriceUsd.toFixed(2)}`
      : `$${spec.monthlyPriceUsd.toFixed(2)}`;
  };

  const handleUpgrade = async (tier: RevletMailPlanTier) => {
    if (!canManage) {
      toast({
        title: 'Permission required',
        description: 'Only organization admins can upgrade or manage email billing.',
        variant: 'destructive',
      });
      return;
    }

    if (!snapshot?.configured) {
      toast({
        title: 'Billing checkout unavailable',
        description:
          'Online plan upgrades are temporarily unavailable. Please try again later or contact support.',
        variant: 'destructive',
      });
      return;
    }

    const pkg = getPackageFor(tier, interval);
    if (!pkg) {
      toast({
        title: 'Plan unavailable',
        description:
          'The selected billing plan is not currently available. Please try again later or contact support.',
        variant: 'destructive',
      });
      return;
    }

    if (busy.current || verified?.blocked || verified?.pending || !verified) return;
    if (
      !pkg.webBillingProduct ||
      !knownPackage(pkg.identifier) ||
      pkg.identifier !== tier + '_' + interval ||
      pkg.webBillingProduct.identifier !== productFor(pkg.identifier, snapshot.isTestStore)
    ) {
      toast({ title: 'Checkout product mismatch', description: 'Contact support before purchasing.' });
      return;
    }
    const attempt = crypto.randomUUID();
    busy.current = true;
    setPurchasingTier(tier);
    try {
      const approval = await verify('begin', attempt, pkg.identifier);
      if (!approval.reserved) {
        toast({ title: 'An existing subscription or checkout needs review.' });
        return;
      }
      if (!mounted.current) {
        await verify('cancel', attempt);
        return;
      }
      const { cancelled } = await purchaseOrgPackage({
        orgId,
        rcPackage: pkg,
        customerEmail: user?.email || undefined,
      });
      const result = await verify(cancelled ? 'cancel' : 'sync', attempt);
      if (result.packageId === pkg.identifier) toast({ title: 'Subscription verified' });
      else if (cancelled && !result.blocked && !result.pending) toast({ title: 'Checkout cancelled' });
      else
        toast({
          title: 'Payment awaiting verification',
          description: 'Sync your plan before taking further action.',
        });
      if (mounted.current) void loadSnapshot();
    } catch {
      toast({
        title: 'Payment status unknown',
        description: 'Do not pay again. Sync your plan or contact support.',
      });
      try {
        await verify();
      } catch {
        setVerified(null);
      }
    } finally {
      busy.current = false;
      setPurchasingTier(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* 1. Active Plan & Live Quota Summary */}
      <div className="rounded-xl border border-border/80 bg-card p-5 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-headline text-base font-semibold text-foreground">
                {activePlan?.name ??
                  (verified?.legacy ? 'Legacy access' : verified ? 'No active plan' : 'Plan unverified')}
              </h2>
              <span className="inline-flex items-center rounded-md border border-border bg-muted px-2 py-0.5 text-[11px] font-semibold text-foreground">
                {activePlan?.slaLabel ?? 'Billing'}
              </span>
              <span className="inline-flex items-center rounded-md border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 px-2 py-0.5 text-[11px] font-semibold text-emerald-800 dark:text-emerald-300">
                {verified?.status === 'admin_override' ? 'Assigned by administrator' : 'Managed by RevenueCat'}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              Email plan and sending usage for{' '}
              <span className="font-semibold text-foreground">{orgName}</span>.
              {canManage && verified?.expires && (
                <>
                  {' '}
                  Access verified through{' '}
                  <span className="font-medium text-foreground">
                    {new Date(verified.expires).toLocaleDateString()}
                  </span>
                  .
                </>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canManage && verified?.status !== 'admin_override' && snapshot?.managementUrl && (
              <Button variant="outline" size="sm" asChild className="h-control-sm">
                <a href={snapshot.managementUrl} target="_blank" rel="noopener noreferrer">
                  <CreditCard className="mr-1.5 h-3.5 w-3.5" />
                  Manage subscription
                  <ExternalLink className="ml-1.5 h-3 w-3 text-muted-foreground" />
                </a>
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!canManage || loading || syncing || Boolean(purchasingTier)}
              onClick={() => {
                if (!assigned) void loadSnapshot();
                void reconcile(true);
              }}
              className="h-control-sm"
            >
              <RefreshCw className={cn('mr-1.5 h-3.5 w-3.5', (loading || syncing) && 'animate-spin')} />
              {syncing ? 'Syncing…' : 'Sync plan'}
            </Button>
          </div>
        </div>

        {/* Quota Usage Bars */}
        <div className="grid grid-cols-1 gap-4 pt-1 sm:grid-cols-2">
          <div className="rounded-lg border border-border bg-background/70 p-3.5 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-foreground">Monthly Email Sends</span>
              <span className="font-mono font-semibold tabular-nums text-foreground">
                {monthlySent.toLocaleString()} / {monthlyLimit.toLocaleString()}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
              <div
                className={cn(
                  'h-full rounded-full transition-all duration-300',
                  monthlySent > monthlyLimit ? 'bg-amber-600' : 'bg-primary',
                )}
                style={{ width: `${monthlyPct}%` }}
              />
            </div>
            <p className="text-xs">
              Each recipient counts once. Daily usage rolls over 24 hours. Monthly usage resets on the first
              day of each month at 00:00 UTC. No paid overages.
            </p>
            {(verified?.pending || (verified?.blocked && !activePlan)) && (
              <p role="status">
                Payment verification pending. Do not pay again. Sync or contact support if this continues.
              </p>
            )}
            {verified?.status === 'billing_issue' && (
              <p role="alert">
                Renewal payment needs attention. Update your payment method in subscription management.
              </p>
            )}
            {verified?.status === 'canceling' && (
              <p role="status">Renewal is canceled. Access continues until the date shown above.</p>
            )}
            {activePlan && verified?.status !== 'admin_override' && (
              <p>Use subscription management or contact support to change your plan or billing interval.</p>
            )}
          </div>

          <div className="rounded-lg border border-border bg-background/70 p-3.5 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-foreground">Daily Sending Pace</span>
              <span className="font-mono font-semibold tabular-nums text-foreground">
                {dailySent.toLocaleString()} / {dailyLimit.toLocaleString()}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-primary transition-all duration-300"
                style={{ width: `${dailyPct}%` }}
              />
            </div>
            <p className="text-[11px] text-muted-foreground">
              Incoming emails are always free and unlimited for every member of your organization.
            </p>
          </div>
        </div>

        {!assigned && !loading && !getRevenueCatPublicApiKey() && (
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-3.5 py-2.5 text-xs text-amber-950 dark:text-amber-300">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-300" />
            <div>
              Online checkout is currently being finalized. Please check back shortly or contact support to
              upgrade your plan.
            </div>
          </div>
        )}

        {!assigned && loadError && (
          <div className="flex items-start gap-2.5 rounded-lg border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/40 px-3.5 py-2.5 text-xs text-red-900 dark:text-red-300">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
            <span>{loadError}</span>
          </div>
        )}
      </div>

      {/* 2. Pricing Tiers & Billing Interval Toggle */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="font-headline text-sm font-bold tracking-tight text-foreground">
              Simple, Predictable Plans for Your Whole Team
            </h3>
            <p className="text-xs text-muted-foreground">
              Add unlimited team members on every plan. Upgrade only when your team sends more email or needs
              compliance tools.
            </p>
          </div>

          <div
            role="group"
            aria-label="Billing interval"
            className="inline-flex items-center rounded-lg border border-border bg-muted p-0.5 text-xs"
          >
            <button
              type="button"
              onClick={() => setInterval('monthly')}
              className={cn(
                'rounded-md px-3 py-1.5 font-semibold transition-all',
                interval === 'monthly'
                  ? 'bg-card text-foreground shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              Monthly
            </button>
            <button
              type="button"
              onClick={() => setInterval('annual')}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-semibold transition-all',
                interval === 'annual'
                  ? 'bg-card text-foreground shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <span>Annual</span>
              <span className="rounded bg-primary px-1.5 py-0.5 text-[10px] font-semibold text-primary-foreground">
                Save 17%
              </span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {(['standard', 'pro'] as const).map((tierKey) => {
            const plan = REVLET_MAIL_PLANS[tierKey];
            const isCurrent = verified?.status === 'admin_override'
              ? verified.tier === tierKey
              : verified?.packageId === tierKey + '_' + interval;
            const isPro = tierKey === 'pro';
            const isPurchasing = purchasingTier === tierKey;
            const monthlyEquivInr = Math.round(plan.annualPriceInr / 12).toLocaleString('en-IN');

            return (
              <div
                key={tierKey}
                className={cn(
                  'flex flex-col rounded-xl border bg-card p-5 transition-shadow',
                  isPro ? 'border-zinc-950 shadow-sm ring-1 ring-ring/10' : 'border-border/90',
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h4 className="font-headline text-base font-bold text-foreground">{plan.name}</h4>
                    <p className="mt-1 text-xs text-muted-foreground leading-relaxed">{plan.tagline}</p>
                  </div>
                  {isCurrent ? (
                    <span className="shrink-0 rounded-md border border-border bg-muted px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-foreground">
                      Current
                    </span>
                  ) : plan.badge ? (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-primary px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-primary-foreground">
                      <Sparkles className="h-2.5 w-2.5" />
                      {plan.badge}
                    </span>
                  ) : null}
                </div>

                <div className="mt-4 pb-4 border-b border-border">
                  <div className="flex items-baseline gap-1.5">
                    <span className="font-headline text-3xl font-bold tracking-tight text-foreground">
                      {formatDisplayPrice(tierKey)}
                    </span>
                    <span className="text-xs font-medium text-muted-foreground">
                      {interval === 'annual' ? '/ year' : '/ month'}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] font-medium text-muted-foreground">
                    {interval === 'annual'
                      ? isIndiaOrNepalLocale
                        ? `₹${monthlyEquivInr}/mo equivalent · 2 months free ($${plan.annualPriceUsd.toFixed(2)} USD)`
                        : `$${plan.annualMonthlyEquivalentUsd.toFixed(2)}/mo equivalent · 2 months free (₹${plan.annualPriceInr.toLocaleString('en-IN')} INR IN/NP)`
                      : isIndiaOrNepalLocale
                        ? `Billed monthly · India & Nepal INR ($${plan.monthlyPriceUsd.toFixed(2)} USD)`
                        : `Billed monthly · ₹${plan.monthlyPriceInr.toLocaleString('en-IN')} INR in India & Nepal`}
                  </p>
                </div>

                <ul className="mt-4 flex-1 space-y-2.5 text-xs text-foreground">
                  {plan.features.map((feat) => (
                    <li key={feat} className="flex items-start gap-2">
                      <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-foreground stroke-[2.5]" />
                      <span>{feat}</span>
                    </li>
                  ))}
                  {plan.excludedFeatures?.map((ex) => (
                    <li key={ex} className="flex items-start gap-2 text-muted-foreground">
                      <Minus className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>{ex}</span>
                    </li>
                  ))}
                </ul>

                <div className="mt-5 pt-2">
                  <Button
                    type="button"
                    variant={isPro ? 'default' : 'outline'}
                    disabled={
                      !verified ||
                      verified.blocked ||
                      verified.pending ||
                      loading ||
                      syncing ||
                      !canManage ||
                      Boolean(purchasingTier) ||
                      !getPackageFor(tierKey, interval)
                    }
                    onClick={() => void handleUpgrade(tierKey)}
                    className={cn(
                      'w-full h-control font-semibold',
                      isPro && 'bg-primary text-primary-foreground hover:bg-primary/90',
                    )}
                  >
                    {isPurchasing ? (
                      <>
                        <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                        Opening checkout…
                      </>
                    ) : isCurrent ? (
                      'Current Plan'
                    ) : verified?.blocked ? (
                      verified.status === 'admin_override' ? 'Contact administrator' : 'Manage existing subscription'
                    ) : (
                      `Subscribe to ${plan.name}`
                    )}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* 3. Plan Feature Comparison */}
      <div className="rounded-xl border border-border/80 bg-card overflow-hidden">
        <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
          <div>
            <h3 className="font-headline text-sm font-bold text-foreground">Compare Plans</h3>
            <p className="text-xs text-muted-foreground">
              Everything included in Standard and Pro, with no hidden per-user fees.
            </p>
          </div>
          <ShieldCheck className="hidden h-5 w-5 text-muted-foreground sm:block" />
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-border bg-background text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                <th className="px-5 py-2.5">Capability</th>
                <th className="px-4 py-2.5">Standard ($4.99/mo · ₹400/mo IN/NP)</th>
                <th className="px-4 py-2.5 text-foreground">Pro ($44.99/mo · ₹3,500/mo IN/NP)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/80">
              {MAIL_CAPABILITY_MATRIX.map((row) => (
                <tr key={row.label} className="hover:bg-background/70">
                  <td className="px-5 py-2.5 font-semibold text-foreground">{row.label}</td>
                  <td className="px-4 py-2.5 text-muted-foreground">{row.standard}</td>
                  <td className="px-4 py-2.5 font-semibold text-foreground">{row.pro}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/80 bg-background/70 px-5 py-3 text-[11px] text-muted-foreground">
          <span>Billing and subscriptions managed by RevenueCat. Cancel anytime.</span>
          <div className="flex items-center gap-3 font-medium">
            <a
              href="https://revlet.me/refund-policy/"
              target="_blank"
              rel="noopener noreferrer"
              className="text-foreground underline underline-offset-2 hover:text-foreground"
            >
              Refund Policy
            </a>
            <a
              href="https://revlet.me/terms/"
              target="_blank"
              rel="noopener noreferrer"
              className="text-foreground underline underline-offset-2 hover:text-foreground"
            >
              Terms of Service
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
