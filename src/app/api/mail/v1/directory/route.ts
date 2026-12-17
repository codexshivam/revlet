import { sendingLimits } from '@/lib/revenuecat-plans';
import { handleApiError } from '@/lib/security/api-error';
import { verifyMailInternalSecret } from '@/lib/security/mail-internal-auth';
import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';
import { calculateRollingQuota } from '@/lib/mail-internal';
import { buildCanonicalStalwartEmails } from '@/lib/security/mail-crypto';

function verifyInternalServiceSecret(req: NextRequest): Promise<boolean> {
  return verifyMailInternalSecret(req);
}

/**
 * GET /api/mail/v1/directory?domain=example.com
 * Returns the live Principal Directory (active mailboxes, 1-to-1 aliases, catch-all routing,
 * organizational units, and 1-to-Many distribution groups) for a managed organization domain.
 * Never returns passwordHash.
 */
export async function GET(req: NextRequest) {
  if (!await verifyInternalServiceSecret(req)) {
    return NextResponse.json(
      { ok: false, error: 'Unauthorized: Invalid internal service token.' },
      { status: 401 }
    );
  }

  try {
    const domain = (req.nextUrl.searchParams.get('domain') || '').toLowerCase().trim();
    if (!domain) {
      return NextResponse.json(
        { ok: false, error: 'Missing domain query parameter.' },
        { status: 400 }
      );
    }

    let orgDoc: FirebaseFirestore.DocumentSnapshot | null = null;
    const bindingSnap = await adminDb.collection('mailDomainBindings').doc(domain).get();
    if (bindingSnap.exists && typeof bindingSnap.data()?.orgId === 'string') {
      const boundSnap = await adminDb.collection('organizations').doc(bindingSnap.data()!.orgId).get();
      if (boundSnap.exists) orgDoc = boundSnap;
    }
    if (!orgDoc) {
      const orgSnap = await adminDb
        .collection('organizations')
        .where('domain', '==', domain)
        .where('mailServiceActive', '==', true)
        .limit(2)
        .get();
      if (orgSnap.size > 1) {
        return NextResponse.json(
          { ok: false, error: 'Ambiguous domain binding.' },
          { status: 409 }
        );
      }
      if (!orgSnap.empty) orgDoc = orgSnap.docs[0];
    }

    if (!orgDoc || !orgDoc.exists) {
      return NextResponse.json(
        { ok: false, error: 'Organization domain not found.' },
        { status: 404 }
      );
    }

    const expectedOrgId = req.nextUrl.searchParams.get('orgId');
    const orgData = orgDoc.data() || {};
    if ((expectedOrgId && orgDoc.id !== expectedOrgId) || orgData.mailServiceActive !== true ||
        String(orgData.status).toLowerCase() === 'suspended') {
      return NextResponse.json({ ok: false, error: 'Organization directory unavailable.' }, { status: 403 });
    }

    const [usersSnap, groupsSnap, ousSnap, sharedSnap] = await Promise.all([
      orgDoc.ref.collection('mailUsers').get(),
      orgDoc.ref.collection('mailGroups').get(),
      orgDoc.ref.collection('mailOrgUnits').get(),
      orgDoc.ref.collection('mailSharedMailboxes').get(),
    ]);

    type SharedGrant = { id: string; displayName: string; email: string; accessLevel: 'FULL_ACCESS' | 'SEND_AS' | 'READ_ONLY' };
    const sharedMailboxes: Array<Omit<SharedGrant, 'accessLevel'> & { delegates: Array<{ email: string; accessLevel: SharedGrant['accessLevel'] }> }> = [];
    const grantsByEmail = new Map<string, SharedGrant[]>();
    for (const doc of sharedSnap.docs) {
      const data = doc.data();
      const mailboxEmail = String(data.email || '').toLowerCase();
      const seen = new Set<string>();
      const mailbox = { id: doc.id, displayName: String(data.displayName || mailboxEmail), email: mailboxEmail };
      const validDelegates: (typeof sharedMailboxes)[number]['delegates'] = [];
      const delegates: unknown[] = Array.isArray(data.delegates) ? data.delegates : [];
      for (const delegate of delegates) {
        if (!delegate || typeof delegate !== 'object' || !('email' in delegate) || typeof delegate.email !== 'string') continue;
        if (!('accessLevel' in delegate)) continue;
        const { accessLevel } = delegate;
        if (accessLevel !== 'FULL_ACCESS' && accessLevel !== 'SEND_AS' && accessLevel !== 'READ_ONLY') continue;
        const member = delegate.email.trim().toLowerCase();
        if (!member || seen.has(member)) continue;
        seen.add(member);
        const grant: SharedGrant = { ...mailbox, accessLevel };
        validDelegates.push({ email: member, accessLevel });
        const grants = grantsByEmail.get(member);
        if (grants) grants.push(grant);
        else grantsByEmail.set(member, [grant]);
      }
      sharedMailboxes.push({ ...mailbox, delegates: validDelegates });
    }

    const mailboxes = usersSnap.docs
      .map((doc) => {
        const d = doc.data();
        const primaryEmail = (d.primaryEmail || '').toLowerCase();
        const aliases: string[] = Array.isArray(d.aliases) ? d.aliases : [];
        const isCatchAllTarget = orgData.mailCatchAllUserId === doc.id;
        const userSharedMailboxes = grantsByEmail.get(primaryEmail) ?? [];
        return {
          id: doc.id,
          firstName: d.firstName || '',
          lastName: d.lastName || '',
          displayName: d.displayName || `${d.firstName || ''} ${d.lastName || ''}`.trim(),
          primaryEmail: d.primaryEmail || '',
          aliases,
          sharedMailboxes: userSharedMailboxes,
          orgUnitPath: d.orgUnitPath || '/',
          status: d.status || 'active',
          isCatchAllTarget,
          stalwartEmails: buildCanonicalStalwartEmails(
            d.primaryEmail || '',
            aliases,
            domain,
            isCatchAllTarget
          ),
        };
      })
      .filter((u) => u.status === 'active');

    const viewerId = req.nextUrl.searchParams.get('viewerId');
    const viewer = viewerId ? mailboxes.find(mailbox => mailbox.id === viewerId) : undefined;
    if (viewerId && !viewer) {
      return NextResponse.json({ ok: false, error: 'Organization directory unavailable.' }, { status: 403 });
    }
    const viewerAddresses = new Set(viewer
      ? [viewer.primaryEmail, ...viewer.aliases].map(address => String(address).trim().toLowerCase()).filter(Boolean)
      : []);
    const groups = groupsSnap.docs.flatMap((doc) => {
      const d = doc.data();
      if (d.routingStatus === 'failed' || d.routingStatus === 'pending') return [];
      const members = new Set((Array.isArray(d.memberEmails) ? d.memberEmails : [])
        .filter((address: unknown): address is string => typeof address === 'string')
        .map((address: string) => address.trim().toLowerCase()).filter(Boolean));
      return [{
        id: doc.id,
        name: d.name || '',
        groupEmail: d.groupEmail || '',
        orgUnitPath: d.orgUnitPath || '/',
        memberCount: members.size,
        isMember: [...viewerAddresses].some(address => members.has(address)),
      }];
    });

    const orgUnits = ousSnap.docs.map((doc) => {
      const d = doc.data();
      return {
        id: doc.id,
        name: d.name || '',
        path: d.path || `/${d.name || ''}`,
        description: d.description || '',
      };
    });

    const rolling = await calculateRollingQuota(orgData);

    return NextResponse.json({
      ok: true,
      organization: {
        id: orgDoc.id,
        name: orgData.name,
        domain,
        mailServiceActive: Boolean(orgData.mailServiceActive),
        catchAllUserId: orgData.mailCatchAllUserId || null,
        catchAllEmail: orgData.mailCatchAllEmail || null,
        monthlyOutboundLimit: sendingLimits(orgData).monthlyLimit,
        dailyOutboundLimit: sendingLimits(orgData).dailyLimit,
        monthlySentCount: rolling.monthlySentCount,
        dailySentCount: rolling.dailySentCount,
      },
      mailboxes,
      groups,
      sharedMailboxes,
      orgUnits,
    });
  } catch (err: any) {
    return handleApiError(err, { action: 'mail/v1/directory', fallbackMessage: 'Failed to resolve directory.', fallbackStatus: 500 });
  }
}
