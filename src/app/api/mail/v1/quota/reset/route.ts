import { reconcileUsage } from '@/lib/mail-usage';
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
  const [mail, cron] = await Promise.all([
    loadRuntimeSecret('REVLET_MAIL_INTERNAL_SECRET'),
    loadRuntimeSecret('CRON_SECRET'),
  ]);
  const allowedSecrets = [
    mail.current || '',
    mail.previous || '',
    cron.current || '',
    cron.previous || '',
    (process.env.MAIL_INTERNAL_API_SECRET || '').trim(),
  ].filter(Boolean);
  if (allowedSecrets.length === 0) return false;

  const authHeader = req.headers.get('authorization') || '';
  const bearerToken = authHeader.replace(/^Bearer\s+/i, '').trim();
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

/**
 * POST /api/mail/v1/quota/reset
 * Programmatically resets the rolling 24-hour and UTC calendar-month email quotas for an organization.
 * Accepts:
 *   - Bearer internal secret OR user Firebase ID token
 *   - Body: { orgId?: string, domain?: string, fromEmail?: string }
 */
export async function POST(req: NextRequest) {
  const isInternalSecret = await verifyInternalServiceSecret(req);
  const authHeader = req.headers.get('authorization') || '';
  const bearerToken = authHeader.replace(/^Bearer\s+/i, '').trim();

  let decodedToken: any = null;
  if (!isInternalSecret) {
    if (!bearerToken) {
      return NextResponse.json(
        { ok: false, error: 'Unauthorized: Missing authentication credentials.' },
        { status: 401 },
      );
    }
    try {
      decodedToken = await adminAuth.verifyIdToken(bearerToken, true);
      if (!decodedToken?.uid) {
        return NextResponse.json(
          { ok: false, error: 'Unauthorized: Invalid authentication credentials.' },
          { status: 401 },
        );
      }
      if (decodedToken?.admin !== true) {
        return NextResponse.json(
          {
            ok: false,
            error: 'Forbidden: Platform SuperAdmin or internal operations secret required to reset quotas.',
          },
          { status: 403 },
        );
      }
    } catch {
      return NextResponse.json(
        { ok: false, error: 'Unauthorized: Invalid authentication credentials.' },
        { status: 401 },
      );
    }
  }

  try {
    const raw = await req.text();
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }
    if (
      !body ||
      typeof body !== 'object' ||
      (body.scope !== undefined && !['daily', 'monthly', 'all'].includes(body.scope)) ||
      ['orgId', 'domain', 'fromEmail'].some(
        (k) => k in body && (typeof body[k] !== 'string' || !body[k].trim()),
      )
    ) {
      return NextResponse.json({ error: 'Invalid reset request' }, { status: 400 });
    }
    const targets = ['orgId', 'domain', 'fromEmail'].filter((k) => k in body);
    if (targets.length > 1 || (body.global === true && targets.length)) {
      return NextResponse.json({ error: 'Ambiguous reset target' }, { status: 400 });
    }
    let orgDocId = (body.orgId || '').trim();

    if (!orgDocId && body.domain) {
      const cleanDomain = String(body.domain).toLowerCase().trim();
      const orgSnap = await adminDb
        .collection('organizations')
        .where('domain', '==', cleanDomain)
        .where('mailServiceActive', '==', true)
        .limit(1)
        .get();
      if (!orgSnap.empty) {
        orgDocId = orgSnap.docs[0].id;
      }
    }

    if (!orgDocId && body.fromEmail && body.fromEmail.includes('@')) {
      const cleanDomain = body.fromEmail.split('@')[1]?.toLowerCase().trim();
      const orgSnap = await adminDb
        .collection('organizations')
        .where('domain', '==', cleanDomain)
        .where('mailServiceActive', '==', true)
        .limit(1)
        .get();
      if (!orgSnap.empty) {
        orgDocId = orgSnap.docs[0].id;
      }
    }

    const requestedScope =
      body.scope === 'daily' || body.scope === 'monthly' || body.scope === 'all'
        ? (body.scope as 'daily' | 'monthly' | 'all')
        : null;

    if (!orgDocId) {
      if (targets.length) return NextResponse.json({ error: 'Organization not found' }, { status: 404 });
      // Global calls reconcile usage without erasing the current period.
      if (isInternalSecret && body.global === true) {
        const systemScope = 'scheduled';
        const orgsSnap = await adminDb
          .collection('organizations')
          .where('mailServiceActive', '==', true)
          .get();

        let resetCount = 0;
        let monthlyRolloverCount = 0;
        for (const orgDoc of orgsSnap.docs) {
          const rolled = await adminDb.runTransaction(async (tx) => {
            const freshSnap = await tx.get(orgDoc.ref);
            if (!freshSnap.exists) return false;
            const orgData = freshSnap.data() || {};
            const { rolled, update } = reconcileUsage(orgData, new Date());
            tx.update(orgDoc.ref, { ...update, mailQuotaLastResetAt: FieldValue.serverTimestamp() });
            return rolled;
          });
          if (rolled) monthlyRolloverCount++;
          await invalidateOrgCache(orgDoc.id);
          resetCount++;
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
        { status: 400 },
      );
    }

    // Restrict manual quota resets strictly to internal operations secret or platform SuperAdmin.
    // Org Owners/Admins must never be able to self-reset outbound sending quotas.
    if (!isInternalSecret && decodedToken?.admin !== true) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Forbidden: Platform SuperAdmin or internal operations secret required to reset quotas.',
        },
        { status: 403 },
      );
    }

    if (!SAFE_DOC_ID_RE.test(orgDocId)) {
      return NextResponse.json({ ok: false, error: 'Invalid organization identifier.' }, { status: 400 });
    }

    if (!requestedScope)
      return NextResponse.json({ error: 'Choose daily, monthly or all.' }, { status: 400 });
    const orgRef = adminDb.collection('organizations').doc(orgDocId);
    const now = new Date();
    const currentDayKey = now.toISOString().slice(0, 10);
    const currentMonthKey = now.toISOString().slice(0, 7);
    const orgScope = requestedScope;

    const txResult = await adminDb.runTransaction(async (tx) => {
      const orgSnap = await tx.get(orgRef);
      if (!orgSnap.exists) {
        return { found: false as const };
      }

      const existingData = orgSnap.data() || {};
      const orgUpdate: Record<string, any> = {
        mailQuotaLastResetAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };

      if (orgScope === 'all' || orgScope === 'daily') {
        orgUpdate.mailDailyResetMs = Date.now();
        orgUpdate.mailDailySent = 0;
        orgUpdate.mailDailyOverageSent = 0;
        orgUpdate.mailHourlyBuckets = {};
        orgUpdate.mailDailyBucket = currentDayKey;
        orgUpdate.mailQuotaSentToday = 0;
      }

      if (orgScope === 'all' || orgScope === 'monthly') {
        orgUpdate.mailMonthlyResetMs = Date.now();
        orgUpdate.mailMonthlySent = 0;
        orgUpdate.mailMonthlyOverageSent = 0;
        orgUpdate.mailDailyBuckets = {};
        orgUpdate.mailMonthlyBucket = currentMonthKey;
      }

      tx.update(orgRef, orgUpdate);
      return {
        found: true as const,
        dailySent: orgScope === 'all' || orgScope === 'daily' ? 0 : (existingData.mailDailySent ?? 0),
        monthlySent: orgScope === 'all' || orgScope === 'monthly' ? 0 : (existingData.mailMonthlySent ?? 0),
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
    return handleApiError(err, {
      action: 'mail/v1/quota/reset',
      fallbackMessage: 'Failed to reset quota.',
      fallbackStatus: 500,
    });
  }
}

export async function GET(req: NextRequest) {
  // Only allow system-wide cron rollovers via internal secret; never allow user-initiated mutations via GET.
  if (!(await verifyInternalServiceSecret(req))) {
    return NextResponse.json({ ok: false, error: 'Method Not Allowed' }, { status: 405 });
  }
  return POST(req);
}
