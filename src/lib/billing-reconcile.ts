import { hasMailAccess, resolveOrgPlanTier, sendingLimits } from './revenuecat-plans';
import { adminDb } from '@/firebase/admin';
import { invalidateOrgCache } from '@/lib/cache/upstash';
import { getRetentionDays, isRetentionEnabled } from '@/lib/compliance';
import { Timestamp } from 'firebase-admin/firestore';
import { subscriptionState, type PlanPackage } from './billing-catalog';

export function sandboxBilling() {
  return (
    process.env.NODE_ENV !== 'production' &&
    (process.env.NEXT_PUBLIC_REVENUECAT_API_KEY || '').trim().startsWith('test_')
  );
}
export type BillingAction =
  | { type: 'begin'; packageId: PlanPackage; attempt: string }
  | { type: 'cancel'; attempt: string }
  | { type: 'event'; id: string; timestamp: number; name: string }
  | { type: 'sync' };

export async function reconcileBilling(orgId: string, action: BillingAction) {
  const secret = process.env.REVENUECAT_SECRET_API_KEY?.trim();

  const sandbox = sandboxBilling();
  const org = adminDb.collection('organizations').doc(orgId);
  const lock = org.collection('billingPrivate').doc('checkout');
  const event = action.type === 'event' ? org.collection('billingProcessedEvents').doc(action.id) : null;
  // Refetch outside Firestore retries whenever another reconciliation has committed.
  for (let retry = 0; retry < 3; retry++) {
    const before = await org.get();
    if (!before.exists) return { ignored: 'org_not_found' } as const;
    if (event && (await event.get()).exists) return { ignored: 'duplicate_event' } as const;
    const grant = before.data();
    if (grant?.mailBillingProvider === 'admin_override' && hasMailAccess(grant)) {
      if (event) return { ignored: 'admin_override' } as const;
      return {
        ...sendingLimits(grant), tier: resolveOrgPlanTier(grant), status: 'admin_override',
        expires: grant.mailBillingExpiresAt ?? null, packageId: null, product: null,
        blocked: true, pending: false, reserved: false, legacy: false,
      };
    }
    if (!secret) throw Error('RevenueCat verification unavailable');
    const response = await fetch('https://api.revenuecat.com/v1/subscribers/' + encodeURIComponent(orgId), {
      headers: { Authorization: 'Bearer ' + secret, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
      cache: 'no-store',
    });
    if (!response.ok) throw Error('Subscriber verification failed');
    const payload: unknown = await response.json();
    const result = await adminDb.runTransaction(async (tx) => {
      const current = await tx.get(org);
      if (!current.exists) return { ignored: 'org_not_found' } as const;
      if (event && (await tx.get(event)).exists) return { ignored: 'duplicate_event' } as const;
      const latest = current.data();
      if (latest?.mailBillingProvider === 'admin_override' && hasMailAccess(latest)) return null;
      const revision = current.get('mailBillingRevision') ?? 0;
      if (revision !== (before.get('mailBillingRevision') ?? 0)) return null;
      const state = subscriptionState(payload, sandbox);
      const isTrial = latest?.mailBillingProvider === 'trial' && hasMailAccess(latest);
      const isFree = (latest?.mailBillingProvider === 'free' || latest?.mailBillingProvider === 'try_agents') && hasMailAccess(latest);
      // A purchase event can arrive before the subscriber API reflects the grant.
      // Let the provider retry instead of acknowledging and persisting a false downgrade.
      if (
        action.type === 'event' &&
        ['INITIAL_PURCHASE', 'RENEWAL'].includes(action.name) &&
        !state.tier &&
        action.timestamp > Date.now() - 15 * 60 * 1000
      ) {
        throw Error('Subscription update pending');
      }
      let pending = (await tx.get(lock)).data();
      if (event && action.type === 'event') {
        tx.set(event, {
          eventType: action.name,
          eventTimestampMs: action.timestamp,
          processedAt: Timestamp.now(),
          ...(isRetentionEnabled('billingProcessedEvents') && {
            expireAt: Timestamp.fromMillis(
              Date.now() + getRetentionDays('billingProcessedEvents') * 86400000,
            ),
          }),
        });
      }
      // Never auto-release an unknown payment outcome on a timer.
      if (
        pending &&
        (state.tier || (action.type === 'cancel' && action.attempt === pending.attempt && !state.blocked))
      ) {
        tx.delete(lock);
        pending = undefined;
      }
      const reserved = action.type === 'begin' && !pending && !state.blocked;
      if (reserved && action.type === 'begin') {
        pending = { attempt: action.attempt, packageId: action.packageId, createdAt: Timestamp.now() };
        tx.create(lock, pending);
      }

      // Preserve active trial or Free plan until the organization completes its first paid subscription.
      if (!state.tier && (isTrial || isFree)) {
        if (action.type === 'begin' || action.type === 'cancel') {
          tx.update(org, {
            mailBillingRevision: revision + 1,
            mailBillingUpdatedAt: new Date().toISOString(),
          });
        }
        return {
          ...sendingLimits(latest),
          tier: resolveOrgPlanTier(latest),
          status: isFree ? 'free' : 'trial',
          expires: latest.mailBillingExpiresAt ?? null,
          packageId: null,
          product: null,
          blocked: false,
          reserved,
          pending: Boolean(pending),
          legacy: false,
        };
      }
      const last = Number(current.get('mailBillingLastEventTimestampMs') || 0);
      // Preserve pre-billing organizations until their first verified subscription.
      const legacy = !state.tier && !current.get('mailBillingStatus') && !current.get('mailBillingProvider');
      tx.update(org, {
        mailBillingRevision: revision + 1,
        ...(action.type === 'event' &&
          action.timestamp >= last && {
            mailBillingLastEventTimestampMs: action.timestamp,
            mailBillingLastEventType: action.name,
          }),
        ...(!legacy && {
          mailPlanTier: state.tier,
          mailDailyLimit: state.dailyLimit,
          mailMonthlyLimit: state.monthlyLimit,
          mailOveragesEnabled: false,
          mailBillingProvider: 'revenuecat',
          mailBillingEnvironment: sandbox ? 'sandbox' : 'production',
          mailBillingStatus: state.status,
          mailBillingProductId: state.product,
          mailBillingExpiresAt: state.expires,
          mailBillingUpdatedAt: new Date().toISOString(),
        }),
      });
      return { ...state, legacy, reserved, pending: Boolean(pending) };
    });
    if (result) {
      if (!('ignored' in result)) await invalidateOrgCache(orgId);
      return result;
    }
  }
  throw Error('Concurrent billing update');
}
