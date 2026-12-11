import { isMailRouteAvailable, sharedInboxAccess } from '@/lib/email/shared-inbox-access';
import { activeAccountDomains, emailDomain, isMailAccountActive, primaryMailDomain } from '@/lib/email/account-domains';
import { verifyMailInternalSecret } from '@/lib/security/mail-internal-auth';
import { resolveMailRole } from '@/lib/mail-role';
import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';

function verifyInternalServiceSecret(req: NextRequest): Promise<boolean> {
  return verifyMailInternalSecret(req);
}

/**
 * GET /api/mail/v1/session?orgId=<id>&userId=<id>&email=<email>
 * O(1) direct session & mailbox verification keyed by organization ID and user ID.
 * Avoids scanning the organization's full mailUsers, mailGroups, and mailOrgUnits collections.
 */
export async function GET(req: NextRequest) {
  if (!await verifyInternalServiceSecret(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const orgId = (req.nextUrl.searchParams.get('orgId') || '').trim();
    const userId = (req.nextUrl.searchParams.get('userId') || '').trim();
    const jti = req.nextUrl.searchParams.get('jti');
    const emailParam = (req.nextUrl.searchParams.get('email') || '').toLowerCase().trim();

    const validId = /^[A-Za-z0-9_-]{1,128}$/;
    if (!validId.test(orgId) || (userId ? !validId.test(userId) : !emailParam) ||
        (jti !== null && (!userId || !validId.test(jti)))) {
      return NextResponse.json(
        { ok: false, error: 'orgId and userId (or email) are required.' },
        { status: 400 }
      );
    }

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const [orgSnap, userSnapDirect, sharedSnap, revokedSession] = await Promise.all([
      orgRef.get(),
      userId ? orgRef.collection('mailUsers').doc(userId).get() : Promise.resolve(null),
      orgRef.collection('mailSharedMailboxes').get(),
      jti && userId ? orgRef.collection('mailUsers').doc(userId).collection('revokedMailSessions').doc(jti).get() : null,
    ]);

    if (!orgSnap.exists) {
      return NextResponse.json({ ok: false, error: 'Organization not found.' }, { status: 404 });
    }

    const orgData = orgSnap.data() || {};
    if (orgData.status && String(orgData.status).toLowerCase() === 'suspended') {
      return NextResponse.json({ ok: false, active: false, status: 'suspended', error: 'Organization is suspended.' }, { status: 403 });
    }
    if (!isMailAccountActive(orgData)) {
      return NextResponse.json(
        { ok: false, active: false, status: 'paused', error: 'Organization Email Service is paused.' },
        { status: 403 }
      );
    }

    let userDoc = userSnapDirect && userSnapDirect.exists ? userSnapDirect : null;
    if (!userId && !userDoc && emailParam) {
      const byEmail = await orgRef
        .collection('mailUsers')
        .where('primaryEmail', '==', emailParam)
        .limit(1)
        .get();
      if (!byEmail.empty) {
        userDoc = byEmail.docs[0];
      }
    }

    if (!userDoc || !userDoc.exists) {
      return NextResponse.json({ ok: false, active: false, error: 'Mailbox not found.' }, { status: 404 });
    }

    if (revokedSession?.exists) {
      return NextResponse.json({ ok: false, active: false, status: 'revoked' }, { status: 403 });
    }

    const d = userDoc.data() || {};
    const status = String(d.status || 'active').toLowerCase();
    if (status !== 'active' || d.deleted === true) {
      return NextResponse.json(
        { ok: false, active: false, status: d.deleted === true ? 'deleted' : status, error: 'Mailbox is suspended or inactive.' },
        { status: 403 }
      );
    }

    const primaryEmail = String(d.primaryEmail || '').toLowerCase().trim();
    const accountDomains = await activeAccountDomains(orgSnap);
    const activeAddress = (address: unknown): address is string =>
      typeof address === 'string' && accountDomains.has(emailDomain(address));
    if (!activeAddress(primaryEmail)) {
      return NextResponse.json({ ok: false, active: false, status: 'inactive_domain', error: 'Mailbox domain is inactive.' }, { status: 403 });
    }
    const aliases: string[] = Array.isArray(d.aliases) ? d.aliases.filter(activeAddress) : [];
    const isCatchAllTarget = orgData.mailCatchAllUserId === userDoc.id;

    const sharedMailboxes = sharedSnap.docs.flatMap(doc => {
      const mailbox = doc.data();
      const accessLevel = sharedInboxAccess(mailbox.delegates, primaryEmail);
      if (!isMailRouteAvailable(mailbox.routingStatus) || !activeAddress(mailbox.email) || !accessLevel) return [];
      return [{
        id: doc.id, displayName: String(mailbox.displayName || mailbox.email), email: mailbox.email.trim().toLowerCase(),
        aliases: Array.isArray(mailbox.aliases) ? mailbox.aliases.filter(activeAddress) : [],
        accessLevel,
      }];
    });

    return NextResponse.json({
      ok: true,
      active: true,
      organization: {
        id: orgSnap.id,
        name: String(orgData.name || ''),
        domain: primaryMailDomain(orgData),
        accountDomains: [...accountDomains].sort(),
        mailServiceActive: Boolean(orgData.mailServiceActive),
        enforceMfa: Boolean(orgData.enforceMfa),
      },
      mailbox: {
        id: userDoc.id,
        firstName: String(d.firstName || ''),
        lastName: String(d.lastName || ''),
        displayName: String(d.displayName || `${d.firstName || ''} ${d.lastName || ''}`.trim() || primaryEmail),
        primaryEmail,
        role: resolveMailRole(primaryEmail, d.role, orgData),
        aliases,
        sharedMailboxes,
        sharedMailboxAddresses: [...new Set(sharedSnap.docs.flatMap(doc => {
          const mailbox = doc.data();
          return [mailbox.email, ...(Array.isArray(mailbox.aliases) ? mailbox.aliases : [])]
            .filter(activeAddress).map(address => address.trim().toLowerCase());
        }))],
        orgUnitPath: String(d.orgUnitPath || '/'),
        status,
        isCatchAllTarget,
        stalwartAccountId: typeof d.stalwartAccountId === 'string' && d.stalwartAccountId.trim()
          ? d.stalwartAccountId.trim()
          : null,
        sessionsRevokedAt:
          Math.max(
            typeof d.sessionsRevokedAt === 'number' ? d.sessionsRevokedAt : 0,
            typeof d.sessionRevokedAt === 'number' ? d.sessionRevokedAt : 0
          ) || null,
      },
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: 'Failed to verify session.' },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/mail/v1/session
 * Persists or invalidates the immutable Stalwart account ID on a verified tenant mailbox document.
 */
export async function PATCH(req: NextRequest) {
  if (!await verifyInternalServiceSecret(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const orgId = typeof body.orgId === 'string' ? body.orgId.trim() : '';
    const userId = typeof body.userId === 'string' ? body.userId.trim() : '';
    const stalwartAccountId =
      body.stalwartAccountId === null
        ? null
        : typeof body.stalwartAccountId === 'string' && body.stalwartAccountId.trim()
          ? body.stalwartAccountId.trim()
          : undefined;

    if (!orgId || !userId || stalwartAccountId === undefined) {
      return NextResponse.json(
        { ok: false, error: 'orgId, userId, and stalwartAccountId (string | null) are required.' },
        { status: 400 }
      );
    }

    const expectedEmail = typeof body.expectedEmail === 'string' ? body.expectedEmail.trim().toLowerCase() : '';
    const checkBinding = Object.hasOwn(body, 'expectedEmail') || Object.hasOwn(body, 'expectedAccountId');
    if (checkBinding && (!expectedEmail || (body.expectedAccountId !== null && typeof body.expectedAccountId !== 'string'))) {
      return NextResponse.json({ ok: false, error: 'Invalid expected mailbox binding.' }, { status: 400 });
    }
    const orgRef = adminDb.collection('organizations').doc(orgId);
    const userRef = orgRef.collection('mailUsers').doc(userId);
    const updated = await adminDb.runTransaction(async tx => {
      const [org, user] = await tx.getAll(orgRef, userRef);
      if (!user.exists || user.get('status') !== 'active' || user.get('deleted') ||
          org.get('mailServiceActive') !== true || String(org.get('status')).toLowerCase() === 'suspended') return false;
      if (checkBinding && (String(user.get('primaryEmail') || '').trim().toLowerCase() !== expectedEmail ||
          (user.get('stalwartAccountId') || null) !== body.expectedAccountId)) return 'conflict';
      tx.update(userRef, { stalwartAccountId, stalwartAccountSyncedAt: new Date().toISOString() });
      return true;
    });
    if (!updated) return NextResponse.json({ ok: false, error: 'Active mailbox not found.' }, { status: 404 });
    if (updated === 'conflict') return NextResponse.json({ ok: false, error: 'Mailbox binding changed.' }, { status: 409 });

    return NextResponse.json({ ok: true, stalwartAccountId });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: 'Failed to update stalwartAccountId.' },
      { status: 500 }
    );
  }
}
