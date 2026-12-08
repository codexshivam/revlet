import { loadRuntimeSecret } from '@/lib/security/secret-loader';
import { handleApiError } from '@/lib/security/api-error';
import { retryDeviceSyncJobs } from '@/lib/mail-app-passwords';
import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { purgeExpiredMailData } from '@/lib/mail-internal';
import { reconcileEphemeralMail } from '@/lib/mail-ephemeral-retention';
import { reconcileSpamAndTrashMail } from '@/lib/mail-spam-trash-retention';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

async function verifyCronSecret(req: NextRequest): Promise<boolean> {
  const token = Buffer.from((req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim());
  if (!token.length) return false;
  const [cron, mail] = await Promise.all([loadRuntimeSecret('CRON_SECRET'), loadRuntimeSecret('REVLET_MAIL_INTERNAL_SECRET')]);
  return [cron.current, cron.previous, mail.current, mail.previous].some((secret) => {
    const expected = Buffer.from((secret || '').trim());
    return expected.length === token.length && crypto.timingSafeEqual(token, expected);
  });
}

/**
 * POST /api/mail/v1/purge-expired
 * Scheduled retention-enforcement endpoint (run daily via Cloud Scheduler / cron).
 * Deletes all email accounts & deactivated org mail data past their 14-day retention window
 * and notifies organization owners from alerts@revlet.me.
 */
export async function POST(req: NextRequest) {
  if (!await verifyCronSecret(req)) {
    return NextResponse.json(
      { ok: false, error: 'Unauthorized: Invalid cron or internal secret.' },
      { status: 401 }
    );
  }

  try {
    const devicesSynced = await retryDeviceSyncJobs().then(() => true, () => false);
    const ephemeralOnly = req.nextUrl.searchParams.get('mode') === 'ephemeral';
    const result = ephemeralOnly ? {} : await purgeExpiredMailData();
    const spamTrash = ephemeralOnly ? undefined : await reconcileSpamAndTrashMail();
    const ephemeral = await reconcileEphemeralMail();
    const ok = devicesSynced && ephemeral.failedMailboxes === 0 && (spamTrash?.failedMailboxes ?? 0) === 0;
    return NextResponse.json({
      ok,
      ...result,
      ...(spamTrash ? { spamTrash } : {}),
      ephemeral,
      devicesSynced,
      executedAt: new Date().toISOString(),
    }, { status: ok ? 200 : 503 });
  } catch (error: any) {
    return handleApiError(error, { action: 'mail/v1/purge-expired', fallbackMessage: 'Failed to purge expired mail data.', fallbackStatus: 500 });
  }
}

export async function GET(req: NextRequest) {
  return POST(req);
}
