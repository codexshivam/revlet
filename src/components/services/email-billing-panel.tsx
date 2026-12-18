'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  CreditCard,
  ExternalLink,
  Loader2,
  Minus,
  Plus,

  Sparkles,
  AlertCircle,
} from 'lucide-react';
import { knownPackage, productFor } from '@/lib/billing-catalog';
import { useUser } from '@/firebase';
import { Button } from '@/components/ui/button';
import { toast } from '@/hooks/use-toast';
import { cn } from '@/lib/utils';
import {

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
  usage: { releases: { at: number; count: number }[]; usageMonth: string; planExpiry: string | null } | null;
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
  dailySent: reportedDaily,
  usage,
  dailyLimit,
  monthlySent: reportedMonthly,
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
    packageId: null, expires: usage?.planExpiry ?? null, legacy: false, blocked: true, reserved: false, pending: false,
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
    async () => {
      if (!canManage || !user || busy.current) return;
      busy.current = true;
      setSyncing(true);
      try {
        await verify();
      } catch {
        setVerified(null);
        toast({
          title: 'Could not verify subscription',
          description: 'Check your connection and refresh this page before paying.',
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
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, 15000);
    window.addEventListener('focus', tick);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', tick); };
  }, []);
  const date = new Date(now);
  const nextMonth = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth()+1, 1));
  const monthlySent = usage && usage.usageMonth < date.toISOString().slice(0,7) ? 0 : reportedMonthly;
  const remaining = usage?.releases.filter(r => r.at > now);
  const dailySent = remaining?.reduce((total,r)=>total+r.count,0) ?? reportedDaily;
  const minutes = remaining?.length ? Math.ceil((remaining[0].at-now)/60000) : 0;
  const days = verified?.expires ? Math.ceil((Date.parse(verified.expires)-now)/86400000) : Infinity;
  const status = days <= 0 ? 'Expired' : days <= 7 ? 'Expiring in '+days+(days===1?' day':' days') : 'Active';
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
          description: 'Refresh this page before taking further action.',
        });
      if (mounted.current) void loadSnapshot();
    } catch {
      toast({
        title: 'Payment status unknown',
        description: 'Do not pay again. Refresh this page or contact support.',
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
      <section className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex flex-col gap-4 border-b border-border p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-headline text-base font-semibold tracking-tight text-foreground">
                {activePlan?.name ??
                  (verified?.legacy ? 'Legacy access' : verified ? 'No active plan' : 'Plan unverified')}
              </h2>
              {activePlan && (
                <span
                  className={cn(
                    'inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-semibold',
                    days <= 7
                      ? 'border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-300'
                      : 'border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300',
                  )}
                >
                  {status}
                </span>
              )}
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

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {canManage && verified?.status !== 'admin_override' && snapshot?.managementUrl && (
              <Button variant="outline" size="sm" asChild className="h-9">
                <a href={snapshot.managementUrl} target="_blank" rel="noopener noreferrer">
                  <CreditCard className="mr-1.5 h-3.5 w-3.5" />
                  Manage subscription
                  <ExternalLink className="ml-1.5 h-3 w-3 text-muted-foreground" />
                </a>
              </Button>
            )}
          </div>
        </div>

        {/* Quota Usage Bars */}
        <div className="p-5 sm:p-6 space-y-4">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="rounded-lg border border-border bg-muted/40 p-4 sm:p-5 space-y-3">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-foreground">Monthly Email Sends</span>
                <span className="font-mono font-semibold tabular-nums text-foreground">
                  {monthlySent.toLocaleString()} / {monthlyLimit.toLocaleString()}
                </span>
              </div>
              <div
                role="progressbar"
                aria-valuenow={monthlyPct}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label="Monthly email sends"
                className="h-2 w-full overflow-hidden rounded-full bg-muted"
              >
                <div
                  className={cn(
                    'h-full rounded-full transition-all duration-300',
                    monthlySent > monthlyLimit ? 'bg-amber-600' : 'bg-primary',
                  )}
                  style={{ width: `${monthlyPct}%` }}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span className="font-mono tabular-nums">{monthlyPct}% used</span>
                <span className="tabular-nums">
                  Resets {nextMonth.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}, 12:00 AM UTC
                </span>
              </div>
              {(verified?.pending || (verified?.blocked && !activePlan)) && (
                <p role="status" className="text-xs text-amber-800 dark:text-amber-300">
                  Payment verification pending. Do not pay again. Refresh the page or contact support if this continues.
                </p>
              )}
              {verified?.status === 'billing_issue' && (
                <p role="alert" className="text-xs text-red-700 dark:text-red-400">
                  Renewal payment needs attention. Update your payment method in subscription management.
                </p>
              )}
              {verified?.status === 'canceling' && (
                <p role="status" className="text-xs text-muted-foreground">
                  Renewal is canceled. Access continues until the date shown above.
                </p>
              )}
              {activePlan && verified?.status !== 'admin_override' && (
                <p className="text-[11px] text-muted-foreground">
                  Use subscription management or contact support to change your plan or billing interval.
                </p>
              )}
            </div>

            <div className="rounded-lg border border-border bg-muted/40 p-4 sm:p-5 space-y-3">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-foreground">Daily Sending Pace</span>
                <span className="font-mono font-semibold tabular-nums text-foreground">
                  {dailySent.toLocaleString()} / {dailyLimit.toLocaleString()}
                </span>
              </div>
              <div
                role="progressbar"
                aria-valuenow={dailyPct}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label="Daily sending pace"
                className="h-2 w-full overflow-hidden rounded-full bg-muted"
              >
                <div
                  className="h-full rounded-full bg-primary transition-all duration-300"
                  style={{ width: `${dailyPct}%` }}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span className="font-mono tabular-nums">{dailyPct}% of 24h window</span>
                <span className="tabular-nums">
                  {minutes ? `Resets in ${Math.floor(minutes / 60)}h ${minutes % 60}m` : 'No sends pending reset'}
                </span>
              </div>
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
      </section>

      {/* 2. Pricing Tiers & Billing Interval Toggle */}
      <div className="space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div className="space-y-0.5">
            <h3 className="font-headline text-base font-semibold tracking-tight text-foreground">
              Pricing Plans
            </h3>
            <p className="text-xs text-muted-foreground">
              Scale sending capacity and enterprise compliance controls as your organization grows.
            </p>
          </div>

          <div
            role="group"
            aria-label="Billing interval"
            className="inline-flex w-fit items-center gap-1 rounded-lg border border-border bg-muted/50 p-1 text-xs"
          >
            <button
              type="button"
              onClick={() => setInterval('monthly')}
              className={cn(
                'rounded-md px-3 py-1.5 font-medium transition-colors',
                interval === 'monthly'
                  ? 'border border-border bg-card text-foreground'
                  : 'border border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              Monthly
            </button>
            <button
              type="button"
              onClick={() => setInterval('annual')}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium transition-colors',
                interval === 'annual'
                  ? 'border border-border bg-card text-foreground'
                  : 'border border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              <span>Annual</span>
              <span className="rounded bg-primary px-1.5 py-0.5 text-[10px] font-semibold text-primary-foreground">
                Save 17%
              </span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 items-stretch">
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
                  'flex flex-col justify-between rounded-xl bg-card p-5 sm:p-6',
                  isPro ? 'border-2 border-foreground/80' : 'border border-border',
                )}
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <h4 className="font-headline text-base font-semibold text-foreground">{plan.name}</h4>
                      <p className="mt-1 text-xs text-muted-foreground leading-relaxed">{plan.tagline}</p>
                    </div>
                    {isCurrent ? (
                      <span className="shrink-0 rounded-full border border-border bg-muted px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-foreground">
                        Current
                      </span>
                    ) : plan.badge ? (
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-primary-foreground">
                        <Sparkles className="h-2.5 w-2.5" />
                        {plan.badge}
                      </span>
                    ) : null}
                  </div>

                  <div className="mt-5 pb-5 border-b border-border">
                    <div className="flex items-baseline gap-1.5">
                      <span className="font-headline text-3xl font-semibold tracking-tight tabular-nums text-foreground">
                        {formatDisplayPrice(tierKey)}
                      </span>
                      <span className="text-xs font-medium text-muted-foreground">
                        {interval === 'annual' ? '/ year' : '/ month'}
                      </span>
                    </div>
                    <p className="mt-1.5 text-[11px] font-medium text-muted-foreground">
                      {interval === 'annual'
                        ? isIndiaOrNepalLocale
                          ? `₹${monthlyEquivInr}/mo equivalent · 2 months free ($${plan.annualPriceUsd.toFixed(2)} USD)`
                          : `$${plan.annualMonthlyEquivalentUsd.toFixed(2)}/mo equivalent · 2 months free (₹${plan.annualPriceInr.toLocaleString('en-IN')} INR IN/NP)`
                        : isIndiaOrNepalLocale
                          ? `Billed monthly · India & Nepal INR ($${plan.monthlyPriceUsd.toFixed(2)} USD)`
                          : `Billed monthly · ₹${plan.monthlyPriceInr.toLocaleString('en-IN')} INR in India & Nepal`}
                    </p>
                  </div>

                  <ul className="mt-5 space-y-2.5 text-xs text-foreground">
                    {plan.features.map((feat) => (
                      <li key={feat} className="flex items-start gap-2.5">
                        <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-foreground stroke-[2.25]" />
                        <span>{feat}</span>
                      </li>
                    ))}
                    {plan.excludedFeatures?.map((ex) => (
                      <li key={ex} className="flex items-start gap-2.5 text-muted-foreground">
                        <Minus className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>{ex}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="mt-6 pt-2">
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

      {/* 3. FAQs Accordion Card */}
      <section className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="border-b border-border p-5 sm:p-6">
          <h3 className="text-base font-semibold tracking-tight text-foreground">FAQs</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Common questions about sending limits, resets, and subscription management.
          </p>
        </div>
        <div className="divide-y divide-border">
          {[
            ['How are sends counted?', 'Each recipient counts as one send. Incoming email does not count toward your limits.'],
            ['When do my limits reset?', 'Each send leaves the daily total after 24 hours. The countdown shows the next release. Monthly usage resets at midnight UTC on the first of each month.'],
            ['What happens when I reach a limit?', 'Sending pauses until both limits have room. You can still receive email. There are no overage charges.'],
            ['How do I change or cancel my plan?', assigned ? 'Your administrator manages this plan. Contact them to change or remove it.' : 'Open Manage subscription to review your renewal options. Contact support if you need help changing plans.'],
            ['What if checkout closes before confirmation?', 'Refresh this page to check your payment. If verification is pending, contact support before paying again.'],
          ].map(([question, answer]) => (
            <details key={question} className="group">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-4 text-sm font-medium text-foreground transition-colors hover:bg-muted/30 sm:px-6 [&::-webkit-details-marker]:hidden">
                <span>{question}</span>
                <Plus className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-45" />
              </summary>
              <p className="px-5 pb-4 text-xs leading-6 text-muted-foreground sm:px-6">{answer}</p>
            </details>
          ))}
        </div>
      </section>

      {/* 4. Minimal Billing Footer */}
      <footer className="flex flex-col items-center justify-between gap-2 pt-1 text-xs text-muted-foreground sm:flex-row">
        <span>Cancel your subscription anytime.</span>
        <div className="flex items-center gap-4">
          <a className="underline underline-offset-4 hover:text-foreground transition-colors" href="https://revlet.me/refund-policy/">
            Refund Policy
          </a>
          <a className="underline underline-offset-4 hover:text-foreground transition-colors" href="https://revlet.me/terms/">
            Terms of Service
          </a>
        </div>
      </footer>
    </div>
  );
}
