import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';
import {
  verifyMailPasswordHash,
  hashMailPasswordAsync,
} from '@/lib/security/mail-crypto';
import { logMailAuditEvent, syncStalwartUserPrincipal } from '@/lib/mail-internal';
import { sendRevletAccountEmail } from '@/lib/revlet-alerts';

function verifyInternalServiceSecret(req: NextRequest): boolean {
  const configuredSecret = (process.env.REVLET_MAIL_INTERNAL_SECRET || '').trim();
  if (!configuredSecret) return false;

  const authHeader = req.headers.get('authorization') || '';
  const bearerToken = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!bearerToken) return false;

  try {
    const a = Buffer.from(configuredSecret, 'utf8');
    const b = Buffer.from(bearerToken, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/**
 * POST /api/mail/v1/password
 * Internal control-plane endpoint to update a mailbox user's password.
 * Verifies current password against Firestore scrypt hash, updates hash,
 * and synchronizes new credentials to Stalwart Mail Server.
 */
export const maxDuration = 60;
const PASSWORD_CHANGE_LEASE_MS = 5 * 60_000;

export async function POST(req: NextRequest) {
  if (!verifyInternalServiceSecret(req)) {
    return NextResponse.json(
      { ok: false, error: 'Unauthorized: Invalid internal service token.' },
      { status: 401 }
    );
  }

  try {
    const body = await req.json().catch(() => ({}));
    const orgId = typeof body.orgId === 'string' ? body.orgId.trim() : '';
    const userId = typeof body.userId === 'string' ? body.userId.trim() : '';
    const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';

    if (!orgId || !userId || !currentPassword || currentPassword.length > 1024 || !newPassword) {
      return NextResponse.json(
        { ok: false, error: 'Missing required parameters.' },
        { status: 400 }
      );
    }

    if (newPassword.length < 8) {
      return NextResponse.json(
        { ok: false, error: 'New password must be at least 8 characters long.' },
        { status: 400 }
      );
    }

    if (newPassword.length > 128) {
      return NextResponse.json(
        { ok: false, error: 'New password must not exceed 128 characters.' },
        { status: 400 }
      );
    }

    if (!/[A-Za-z]/.test(newPassword) || !/[\d\W_]/.test(newPassword)) {
      return NextResponse.json(
        { ok: false, error: 'New password must include at least one letter and one number or symbol.' },
        { status: 400 }
      );
    }

    if (newPassword === currentPassword) {
      return NextResponse.json(
        { ok: false, error: 'New password must be different from your current password.' },
        { status: 400 }
      );
    }

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const orgDoc = await orgRef.get();
    if (!orgDoc.exists) {
      return NextResponse.json(
        { ok: false, error: 'Organization not found.' },
        { status: 404 }
      );
    }

    if (String(orgDoc.get('status')).toLowerCase() === 'suspended' || orgDoc.get('mailServiceActive') !== true) {
      return NextResponse.json({ ok: false, error: 'Organization mail service is unavailable.' }, { status: 403 });
    }
    const userRef = orgRef.collection('mailUsers').doc(userId);
    const userDoc = await userRef.get();

    if (!userDoc.exists) {
      return NextResponse.json(
        { ok: false, error: 'Email account not found.' },
        { status: 404 }
      );
    }

    const userData = userDoc.data()!;
    if (userData.status !== 'active') {
      return NextResponse.json(
        {
          ok: false,
          error:
            userData.status === 'suspended'
              ? 'This email account is suspended.'
              : 'This email account is unavailable.',
        },
        { status: 403 }
      );
    }

    // Verify current password
    const isCurrentValid = await verifyMailPasswordHash(currentPassword, userData.passwordHash);
    const audit = { orgId, actorUid: userId, actorEmail: userData.primaryEmail, target: userId };
    if (!isCurrentValid) {
      await logMailAuditEvent({ ...audit, action: 'MAIL_PASSWORD_CHANGE_FAILED' });
      return NextResponse.json(
        { ok: false, error: 'Current password is incorrect.' },
        { status: 400 }
      );
    }

    // Synchronize new credentials to Stalwart Mail Server FIRST so Firestore and Stalwart never diverge
    const orgData = orgDoc.data() || {};
    const domain = (orgData.domain || '').toLowerCase().trim();

    const newHash = await hashMailPasswordAsync(newPassword);
    const writer = crypto.randomUUID();
    const acquired = await adminDb.runTransaction(async tx => {
      const fresh = await tx.get(userRef);
      if (!fresh.exists || fresh.get('status') !== 'active' || fresh.get('passwordHash') !== userData.passwordHash ||
          (fresh.get('passwordChangeWriter') && Number(fresh.get('passwordChangeExpiresAt') || 0) > Date.now())) return false;
      tx.update(userRef, { passwordChangeWriter: writer, passwordChangeExpiresAt: Date.now() + PASSWORD_CHANGE_LEASE_MS });
      return true;
    });
    if (!acquired) return NextResponse.json({ ok: false, error: 'A password update is already in progress.' }, { status: 409 });

    const providerMailbox = {
      primaryEmail: userData.primaryEmail,
      displayName: userData.displayName || userData.firstName,
      orgUnitPath: userData.orgUnitPath || '/',
      aliases: Array.isArray(userData.aliases) ? userData.aliases : [],
      domain,
      isCatchAllTarget: orgData.mailCatchAllUserId === userId,
      requireExisting: true,
      expectedPrincipalId: userData.stalwartAccountId || null,
    };
    let nowMs = Date.now();
    let nowIso = new Date(nowMs).toISOString();
    let safeToRelease = false;
    try {
      const updatedPrincipal = await syncStalwartUserPrincipal({ ...providerMailbox, plainPassword: newPassword });
      if (!updatedPrincipal) throw new Error('Mail server did not confirm the password update.');
      nowMs = Date.now();
      nowIso = new Date(nowMs).toISOString();
      await adminDb.runTransaction(async tx => {
        const fresh = await tx.get(userRef);
        if (fresh.get('passwordChangeWriter') !== writer || fresh.get('passwordChangeExpiresAt') <= Date.now() || fresh.get('passwordHash') !== userData.passwordHash)
          throw new Error('Mailbox credentials changed while updating the password.');
        tx.update(userRef, {
          passwordHash: newHash, updatedAt: nowIso, passwordUpdatedAt: nowIso,
          sessionRevokedAt: nowMs, sessionsRevokedAt: nowMs, passwordChangeWriter: FieldValue.delete(), passwordChangeExpiresAt: FieldValue.delete(),
        });
      });
    } catch {
      // A failed response may follow a successful commit. Read the authoritative
      // hash before attempting to restore the provider password.
      const fresh = await userRef.get().catch(() => null);
      if (fresh?.get('passwordHash') !== newHash) {
        if (fresh?.get('passwordHash') === userData.passwordHash && fresh?.get('passwordChangeWriter') === writer && fresh.get('passwordChangeExpiresAt') > Date.now()) {
          try {
            safeToRelease = Boolean(await syncStalwartUserPrincipal({ ...providerMailbox, plainPassword: currentPassword }));
          } catch {
            console.error('[Mail password] Provider rollback requires reconciliation.', { orgId, userId });
          }
        }
        await logMailAuditEvent({ ...audit, action: 'MAIL_PASSWORD_CHANGE_FAILED', metadata: { rollbackConfirmed: safeToRelease } });
        return NextResponse.json({ ok: false, error: safeToRelease ? 'Password change failed. Your previous password was restored.' : 'Password change requires reconciliation.' }, { status: 502 });
      }
    } finally {
      if (safeToRelease) await adminDb.runTransaction(async tx => {
        const fresh = await tx.get(userRef);
        if (fresh.get('passwordChangeWriter') === writer) tx.update(userRef, { passwordChangeWriter: FieldValue.delete(), passwordChangeExpiresAt: FieldValue.delete() });
      }).catch(() => console.error('[Mail password] Could not clear password writer.', { orgId, userId }));
    }

    await logMailAuditEvent({ ...audit, action: 'MAIL_PASSWORD_CHANGED' });

    // Send branded security notification email from accounts@revlet.me
    const targetEmail = (userData.primaryEmail || '').trim().toLowerCase();
    if (targetEmail) {
      await sendRevletAccountEmail({
        from: 'Revlet Accounts <accounts@revlet.me>',
        senderBadge: 'accounts@revlet.me',
        to: targetEmail,
        subject: 'Your RevletMail password was updated',
        title: 'Password Updated',
        subtitle: 'Your RevletMail account password was recently changed.',
        summaryLines: [
          'The password for your RevletMail account has been updated. Your new password is active immediately across RevletMail webmail, IMAP, and SMTP.',
          'All previous active sessions have been signed out for your security.',
        ],
        details: [
          { label: 'Mailbox Account', value: targetEmail },
          { label: 'Changed Via', value: 'RevletMail (mail.revlet.me)' },
          { label: 'Status', value: 'Active' },
          { label: 'Updated At', value: new Date(nowIso).toUTCString() },
        ],
        ctaUrl: 'https://mail.revlet.me',
        ctaLabel: 'Open RevletMail',
        securityNote:
          'If you did not make this password change, contact your organization administrator or hello@revlet.me immediately to secure your account.',
      }).catch((mailErr) => {
        console.warn('Failed to send password updated notification email:', mailErr);
      });
    }

    return NextResponse.json({
      ok: true,
      sessionsRevokedAt: nowMs,
      message: 'Password updated successfully.',
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: 'Failed to update password.' },
      { status: 500 }
    );
  }
}
