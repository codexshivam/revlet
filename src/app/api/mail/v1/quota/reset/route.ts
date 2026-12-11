import { reconcileMailQuota, quotaCount, readMailQuota } from '@/lib/mail-quota-window';
import { resolveActiveMailAccount } from '@/lib/email/account-domains';
import { readBoundedJson } from '@/lib/security/request-json';
import { loadRuntimeSecret } from '@/lib/security/secret-loader';
import { handleApiError } from '@/lib/security/api-error';
import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb, adminAuth } from '@/firebase/admin';
import { invalidateOrgCache } from '@/lib/cache/upstash';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const SAFE_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

async function verifyInternalServiceSecret(req: NextRequest): Promise<boolean> {
  const [mail, cron] = await Promise.all([loadRuntimeSecret('REVLET_MAIL_INTERNAL_SECRET'), loadRuntimeSecret('CRON_SECRET')]);
  const allowedSecrets = [
    mail.current || '', mail.previous || '', cron.current || '', cron.previous || '',
    (process.env.MAIL_INTERNAL_API_SECRET || '').trim(),
  ].filter(Boolean);
  if (allowedSecrets.length === 0) return false;

  const authHeader = req.headers.get('authorization') || '';
  const bearerToken = authHeader.match(/^Bearer +([^\s]+)$/i)?.[1] ?? '';
  if (!bearerToken) return false;

  const b = Buffer.from(bearerToken, 'utf8');
  for (const sec of allowedSecrets) {
    try {
      const a = Buffer.from(sec, 'utf8');
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        return true;
      }
    } catch {
      // Continue checking next secret
    }
  }
  return false;
}

/** POST with a workspace target for a manual reset, or without one for scheduled reconciliation. */
export async function POST(req: NextRequest) {
  const isInternalSecret = await verifyInternalServiceSecret(req);
  const authHeader = req.headers.get('authorization') || '';
  const bearerToken = authHeader.match(/^Bearer +([^\s]+)$/i)?.[1] ?? '';

  if (!isInternalSecret) {
    if (!bearerToken) {
      return NextResponse.json(
        { ok: false, error: 'Unauthorized: Missing authentication credentials.' },
        { status: 401 }
      );
    }
    try {
      const decodedToken = await adminAuth.verifyIdToken(bearerToken, true);
      if (!decodedToken?.uid) {
        return NextResponse.json(
          { ok: false, error: 'Unauthorized: Invalid authentication credentials.' },
          { status: 401 }
        );
      }
      if (decodedToken?.admin !== true) {
        return NextResponse.json(
          { ok: false, error: 'Forbidden: Platform SuperAdmin or internal operations secret required to reset quotas.' },
          { status: 403 }
        );
      }
    } catch {
      return NextResponse.json(
        { ok: false, error: 'Unauthorized: Invalid authentication credentials.' },
        { status: 401 }
      );
    }
  }

  try {
    let body: Record<string, unknown> = {};
    if (req.body) {
      const parsed = await readBoundedJson(req, 4_096);
      if (!parsed.ok) return parsed.response;
      if (!parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data) ||
          Object.keys(parsed.data).some(key => !['orgId', 'domain', 'fromEmail', 'scope'].includes(key))) {
        return NextResponse.json({ ok: false, error: 'Invalid reset request.' }, { status: 400 });
      }
      body = parsed.data as Record<string, unknown>;
    }

    const requestedScope = body.scope;
    if ('scope' in body && requestedScope !== 'daily' && requestedScope !== 'monthly' && requestedScope !== 'all') {
      return NextResponse.json({ ok: false, error: 'Invalid quota scope.' }, { status: 400 });
    }

    let orgDocId = '';
    if ('orgId' in body) {
      if (typeof body.orgId !== 'string' || !SAFE_DOC_ID_RE.test(body.orgId.trim())) {
        return NextResponse.json({ ok: false, error: 'Invalid organization identifier.' }, { status: 400 });
      }
      orgDocId = body.orgId.trim();
    }
    for (const key of ['domain', 'fromEmail'] as const) {
      if (!(key in body)) continue;
      const value = typeof body[key] === 'string' ? body[key].trim().toLowerCase() : '';
      const domain = key === 'domain' ? value : /^[^\s@]+@[^\s@]+$/.test(value) ? value.split('@')[1] : '';
      if (!/^[a-z0-9.-]{1,253}$/.test(domain)) {
        return NextResponse.json({ ok: false, error: 'Invalid mail domain or sender.' }, { status: 400 });
      }
      const account = await resolveActiveMailAccount(domain);
      if (!account) return NextResponse.json({ ok: false, error: 'Mail domain not found.' }, { status: 404 });
      if (orgDocId && orgDocId !== account.id) {
        return NextResponse.json({ ok: false, error: 'Reset targets identify different organizations.' }, { status: 400 });
      }
      orgDocId = account.id;
    }

    if (!orgDocId) {
      if (isInternalSecret) {
        const systemScope = requestedScope || 'daily';
        const orgsSnap = await adminDb
          .collection('organizations')
          .where('mailServiceActive', '==', true)
          .get();

        let resetCount = 0;
        let monthlyRolloverCount = 0;
        for (const orgDoc of orgsSnap.docs) {
          const rolled = await adminDb.runTransaction(async (tx) => {
            const freshSnap = await tx.get(orgDoc.ref);
            if (!freshSnap.exists || freshSnap.get('mailServiceActive') !== true) return null;
            const { update, rolledMonth } = reconcileMailQuota(freshSnap.data() || {}, new Date(), systemScope !== 'monthly');
            tx.update(orgDoc.ref, { ...update, mailQuotaLastResetAt: FieldValue.serverTimestamp() });
            return rolledMonth;
          });
          if (rolled === null) continue;
          if (rolled) monthlyRolloverCount++;
          resetCount++;
          await invalidateOrgCache(orgDoc.id);
        }

        return NextResponse.json({
          ok: true,
          scope: systemScope,
          message: `Reconciled rolling 24h buckets (${systemScope}) for ${resetCount} organizations (${monthlyRolloverCount} monthly rollovers).`,
          resetCount,
          monthlyRolloverCount,
        });
      }

      return NextResponse.json(
        { ok: false, error: 'Missing organization identifier (orgId, domain, or fromEmail).' },
        { status: 400 }
      );
    }

    const orgRef = adminDb.collection('organizations').doc(orgDocId);
    const orgScope = requestedScope || 'all';

    const txResult = await adminDb.runTransaction(async (tx) => {
      const orgSnap = await tx.get(orgRef);
      if (!orgSnap.exists) {
        return { found: false as const };
      }

      const existingData = orgSnap.data() || {};
      const now = new Date();
      const quota = readMailQuota(existingData, now);
      const resetMonthly = orgScope === 'all' || orgScope === 'monthly';
      const domainUsage = resetMonthly
        ? await tx.get(orgRef.collection('mailDomainUsage').where('month', '==', quota.month))
        : null;
      const orgUpdate: Record<string, FieldValue | number | string | Record<string, number>> = {
        mailQuotaLastResetAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };

      if (orgScope === 'all' || orgScope === 'daily') {
        orgUpdate.mailDailyQuotaGeneration = quotaCount(existingData.mailDailyQuotaGeneration) + 1;
        orgUpdate.mailDailySent = 0;
        orgUpdate.mailDailyOverageSent = 0;
        orgUpdate.mailHourlyBuckets = {};
        orgUpdate.mailDailyBucket = quota.day;
        orgUpdate.mailQuotaSentToday = 0;
      }

      if (domainUsage) {
        orgUpdate.mailMonthlyQuotaGeneration = quotaCount(existingData.mailMonthlyQuotaGeneration) + 1;
        for (const doc of domainUsage.docs) {
          tx.update(doc.ref, { sent: 0, quotaGeneration: orgUpdate.mailMonthlyQuotaGeneration });
        }
        orgUpdate.mailMonthlySent = 0;
        orgUpdate.mailMonthlyOverageSent = 0;
        orgUpdate.mailMonthlyBucket = quota.month;
      }

      tx.update(orgRef, orgUpdate);
      return {
        found: true as const,
        dailySent: orgScope === 'all' || orgScope === 'daily' ? 0 : quota.daily,
        monthlySent: resetMonthly ? 0 : quota.monthly,
      };
    });

    if (!txResult.found) {
      return NextResponse.json({ ok: false, error: 'Organization not found.' }, { status: 404 });
    }

    await invalidateOrgCache(orgDocId);

    return NextResponse.json({
      ok: true,
      scope: orgScope,
      message: `Email quota (${orgScope}) has been successfully reset to 0.`,
      orgId: orgDocId,
      dailySent: txResult.dailySent,
      monthlySent: txResult.monthlySent,
    });
  } catch (err: any) {
    return handleApiError(err, { action: 'mail/v1/quota/reset', fallbackMessage: 'Failed to reset quota.', fallbackStatus: 500 });
  }
}

export function GET() {
  return NextResponse.json({ ok: false, error: 'Method Not Allowed' }, { status: 405, headers: { Allow: 'POST' } });
}
