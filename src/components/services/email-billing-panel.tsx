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
import { useUser } from '@/firebase';
import { Button } from '@/components/ui/button';
import { toast } from '@/hooks/use-toast';
import { cn } from '@/lib/utils';
import {
  MAIL_CAPABILITY_MATRIX,
  REVENUECAT_PACKAGES,
  REVLET_MAIL_PLANS,
  resolvePlanFromLimits,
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
  monthlyOverageSent?: number;
  canManage: boolean;
  onPlanSynced?: (limits: { dailyLimit: number; monthlyLimit: number; tier: RevletMailPlanTier }) => void;
}

export function EmailBillingPanel({
  orgId,
  orgName,
  dailySent,
  dailyLimit,
  monthlySent,
  monthlyLimit,
  monthlyOverageSent = 0,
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

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  const syncWithServer = useCallback(
    async (currentSnap: OrgBillingSnapshot, silent = false) => {
      if (!user || !orgId) return;
      setSyncing(true);
      try {
        const idToken = await user.getIdToken();
        const res = await fetch('/api/billing/revenuecat/sync', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            orgId,
            activeEntitlements: currentSnap.activeEntitlements,
            productId: currentSnap.activeProductIds[0] || null,
            expirationDate: currentSnap.expirationDate,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          throw new Error(data.error || 'Could not synchronize plan limits.');
        }
        onPlanSynced?.({
          dailyLimit: Number(data.dailyLimit),
          monthlyLimit: Number(data.monthlyLimit),
          tier: data.tier as RevletMailPlanTier,
        });
        if (!silent) {
          toast({
            title: 'Plan synchronized',
            description: `${data.planName} quotas (${Number(data.monthlyLimit).toLocaleString()}/mo, ${Number(data.dailyLimit).toLocaleString()}/day) are now active for ${orgName}.`,
          });
        }
      } catch (err: unknown) {
        if (!silent) {
          toast({
            title: 'Sync failed',
            description: err instanceof Error ? err.message : 'Could not update organization quotas.',
            variant: 'destructive',
          });
        }
      } finally {
        setSyncing(false);
      }
    },
    [user, orgId, orgName, onPlanSynced]
  );

  const effectiveTier: RevletMailPlanTier = useMemo(() => {
    const limitTier = resolvePlanFromLimits(monthlyLimit);
    if (snapshot?.configured && snapshot.tier === 'pro') return 'pro';
    return limitTier;
  }, [snapshot, monthlyLimit]);

  const activePlan = REVLET_MAIL_PLANS[effectiveTier];

  const monthlyPct = Math.min(100, Math.round((monthlySent / Math.max(1, monthlyLimit)) * 100));
  const dailyPct = Math.min(100, Math.round((dailySent / Math.max(1, dailyLimit)) * 100));
  const effectiveMonthlyOverage =
    effectiveTier === 'pro' ? Math.max(monthlyOverageSent, Math.max(0, monthlySent - monthlyLimit)) : 0;
  const estimatedOverageUsd = ((effectiveMonthlyOverage / 1000) * 0.2).toFixed(2);

  const isIndiaLocale = useMemo(() => {
    if (typeof window === 'undefined') return false;
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      const lang = (navigator.language || '').toLowerCase();
      return tz === 'Asia/Kolkata' || tz === 'Asia/Calcutta' || lang.endsWith('-in');
    } catch {
      return false;
    }
  }, []);

  const getPackageFor = (tier: 'pro', billingInterval: RevletBillingInterval) => {
    const key =
      billingInterval === 'annual'
        ? REVENUECAT_PACKAGES.pro_annual
        : REVENUECAT_PACKAGES.pro_monthly;
    return snapshot?.packagesById?.[key] || null;
  };

  const formatDisplayPrice = (tier: 'pro') => {
    const pkg = getPackageFor(tier, interval);
    const liveFormatted = pkg?.webBillingProduct?.currentPrice?.formattedPrice;
    if (liveFormatted) return liveFormatted;
    const spec = REVLET_MAIL_PLANS[tier];
    if (isIndiaLocale) {
      return interval === 'annual'
        ? `₹${spec.annualPriceInr.toLocaleString('en-IN')}`
        : `₹${spec.monthlyPriceInr.toLocaleString('en-IN')}`;
    }
    return interval === 'annual'
      ? `$${spec.annualPriceUsd}`
      : `$${spec.monthlyPriceUsd}`;
  };

  const handleUpgrade = async (tier: 'pro') => {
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
        description: 'Online plan upgrades are temporarily unavailable. Please try again later or contact support.',
        variant: 'destructive',
      });
      return;
    }

    const pkg = getPackageFor(tier, interval);
    if (!pkg) {
      toast({
        title: 'Plan unavailable',
        description: 'The selected billing plan is not currently available. Please try again later or contact support.',
        variant: 'destructive',
      });
      return;
    }

    setPurchasingTier(tier);
    try {
      const { snapshot: updatedSnap, cancelled } = await purchaseOrgPackage({
        orgId,
        rcPackage: pkg,
        customerEmail: user?.email || undefined,
      });
      setSnapshot(updatedSnap);
      if (cancelled) {
        toast({ title: 'Checkout cancelled' });
        return;
      }
      await syncWithServer(updatedSnap, false);
    } catch (err: unknown) {
      toast({
        title: 'Checkout failed',
        description: err instanceof Error ? err.message : 'Unable to complete purchase.',
        variant: 'destructive',
      });
    } finally {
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
                Current Plan: {activePlan.name}
              </h2>
              <span className="inline-flex items-center rounded-md border border-border bg-muted px-2 py-0.5 text-[11px] font-semibold text-foreground">
                {activePlan.slaLabel}
              </span>
              <span className="inline-flex items-center rounded-md border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 px-2 py-0.5 text-[11px] font-semibold text-emerald-800 dark:text-emerald-300">
                Managed by RevenueCat
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              Email plan and sending usage for <span className="font-semibold text-foreground">{orgName}</span>.
              {snapshot?.expirationDate && effectiveTier !== 'free' && (
                <> Next billing date: <span className="font-medium text-foreground">{new Date(snapshot.expirationDate).toLocaleDateString()}</span>.</>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {snapshot?.managementUrl && (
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
              disabled={!canManage || loading || syncing}
              onClick={async () => {
                const fresh = await loadSnapshot();
                if (fresh?.configured) {
                  await syncWithServer(fresh, false);
                }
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
                  effectiveMonthlyOverage > 0 ? 'bg-amber-600' : 'bg-primary'
                )}
                style={{ width: `${monthlyPct}%` }}
              />
            </div>
            {effectiveTier === 'pro' && effectiveMonthlyOverage > 0 ? (
              <p className="text-[11px] font-medium text-amber-800 dark:text-amber-300">
                Overage This Month: {effectiveMonthlyOverage.toLocaleString()} extra emails (${estimatedOverageUsd} estimated at $0.20 / 1,000).
              </p>
            ) : (
              <p className="text-[11px] text-muted-foreground">
                {activePlan.overagePer1kUsd !== null
                  ? `Includes 25,000 sends/month, plus seamless overages at $${activePlan.overagePer1kUsd.toFixed(2)} per 1,000 extra emails.`
                  : 'Upgrade to Paid for 25,000 monthly sends, unlimited aliases, compliance tools, and priority support.'}
              </p>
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

        {!loading && !getRevenueCatPublicApiKey() && (
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-3.5 py-2.5 text-xs text-amber-950 dark:text-amber-300">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-300" />
            <div>
              Online checkout is currently being finalized. Please check back shortly or contact support to upgrade your plan.
            </div>
          </div>
        )}

        {loadError && (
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
              Add unlimited team members on every plan. Upgrade only when your team sends more email or needs compliance tools.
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
                  : 'text-muted-foreground hover:text-foreground'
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
                  : 'text-muted-foreground hover:text-foreground'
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
          {(['free', 'pro'] as const).map((tierKey) => {
            const plan = REVLET_MAIL_PLANS[tierKey];
            const isCurrent = effectiveTier === tierKey;
            const isPaid = tierKey !== 'free';
            const isPurchasing = purchasingTier === tierKey;

            return (
              <div
                key={tierKey}
                className={cn(
                  'flex flex-col rounded-xl border bg-card p-5 transition-shadow',
                  isPaid
                    ? 'border-zinc-950 shadow-sm ring-1 ring-ring/10'
                    : 'border-border/90'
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
                      {isPaid ? formatDisplayPrice(tierKey) : isIndiaLocale ? '₹0' : '$0'}
                    </span>
                    <span className="text-xs font-medium text-muted-foreground">
                      {!isPaid ? '/ month' : interval === 'annual' ? '/ year' : '/ month'}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] font-medium text-muted-foreground">
                    {!isPaid
                      ? 'Free forever — no credit card required'
                      : interval === 'annual'
                      ? isIndiaLocale
                        ? '₹2,250/mo equivalent · 2 months free ($290 USD)'
                        : `$${plan.annualMonthlyEquivalentUsd.toFixed(2)}/mo equivalent · 2 months free (₹27,000 INR)`
                      : isIndiaLocale
                      ? 'Billed monthly · $29 USD / month'
                      : 'Billed monthly · ₹2,700 INR / month'}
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
                  {!isPaid ? (
                    <Button
                      type="button"
                      variant="outline"
                      disabled
                      className="w-full h-control font-semibold"
                    >
                      {isCurrent ? 'Active Default Plan' : 'Included Base Tier'}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      disabled={isCurrent || Boolean(purchasingTier) || !canManage}
                      onClick={() => void handleUpgrade(tierKey)}
                      className="w-full h-control font-semibold bg-primary text-primary-foreground hover:bg-primary/90"
                    >
                      {isPurchasing ? (
                        <>
                          <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                          Opening checkout…
                        </>
                      ) : isCurrent ? (
                        'Current Plan'
                      ) : (
                        `Upgrade to ${plan.name}`
                      )}
                    </Button>
                  )}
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
            <h3 className="font-headline text-sm font-bold text-foreground">
              Compare Plans
            </h3>
            <p className="text-xs text-muted-foreground">
              Everything included in Free and Paid, with no hidden per-user fees.
            </p>
          </div>
          <ShieldCheck className="hidden h-5 w-5 text-muted-foreground sm:block" />
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-border bg-background text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                <th className="px-5 py-2.5">Capability</th>
                <th className="px-4 py-2.5">Free</th>
                <th className="px-4 py-2.5 text-foreground">Paid ($29/mo · ₹2,700/mo)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/80">
              {MAIL_CAPABILITY_MATRIX.map((row) => (
                <tr key={row.label} className="hover:bg-background/70">
                  <td className="px-5 py-2.5 font-semibold text-foreground">{row.label}</td>
                  <td className="px-4 py-2.5 text-muted-foreground">{row.free}</td>
                  <td className="px-4 py-2.5 font-semibold text-foreground">{row.paid}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/80 bg-background/70 px-5 py-3 text-[11px] text-muted-foreground">
          <span>
            Billing and subscriptions managed by RevenueCat. Cancel anytime.
          </span>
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
