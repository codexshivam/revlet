import { isMailRouteAvailable, sharedInboxAccess } from '@/lib/email/shared-inbox-access';
import { activeAccountDomains, emailDomain, primaryMailDomain, resolveActiveMailAccount } from '@/lib/email/account-domains';
import { verifyMailInternalSecret } from '@/lib/security/mail-internal-auth';
import { readBoundedJson } from '@/lib/security/request-json';
import { resolveMailRole } from '@/lib/mail-role';
import { mailboxMfa } from '@/lib/mail-mfa-record';
import crypto from 'crypto';
import { z } from 'zod';
import { calculateRollingQuota } from '@/lib/mail-internal';
import { NextRequest, NextResponse } from 'next/server';
import { adminDb } from '@/firebase/admin';
import { enforceRateLimit } from '@/lib/security/rate-limit-upstash';
import {
  verifyMailPasswordHash,
  buildCanonicalStalwartEmails,
} from '@/lib/security/mail-crypto';

function verifyInternalServiceSecret(req: NextRequest): Promise<boolean> {
  return verifyMailInternalSecret(req);
}

/**
 * POST /api/mail/v1/auth
 * Internal control-plane authentication endpoint for Revlet Mail (mail.revlet.me) & Stalwart JMAP.
 * Verifies a mailbox user's email (or alias) and password against the organization's
 * scrypt passwordHash in Firestore and returns canonical JMAP Send-As identities
 * with primaryEmail guaranteed at index 0.
 */
export async function POST(req: NextRequest) {
  if (!await verifyInternalServiceSecret(req)) {
    return NextResponse.json(
      { ok: false, error: 'Unauthorized: Invalid internal service token.' },
      { status: 401 }
    );
  }

  try {
    const json = await readBoundedJson(req, 8 * 1024);
    if (!json.ok) return json.response;
    const parsed = z
      .object({
        email: z.string().trim().max(254).email().transform((v) => v.toLowerCase()),
        password: z.string().min(1).max(1024),
        webmail: z.boolean().optional(),
      })
      .safeParse(json.data);

    if (!parsed.success) {
      return NextResponse.json(
        { ok: false, error: 'Valid email and password are required.' },
        { status: 400 }
      );
    }

    const emailInput = parsed.data.email;
    const passwordInput = parsed.data.password;
    const atIndex = emailInput.lastIndexOf('@');
    const domain = emailInput.slice(atIndex + 1);

    const orgDoc = await resolveActiveMailAccount(domain);

    if (!orgDoc || !orgDoc.exists) {
      return NextResponse.json(
        { ok: false, error: 'Invalid email or password.' },
        { status: 401 }
      );
    }

    const orgData = orgDoc.data() || {};

    if (!orgData.mailServiceActive || String(orgData.status).toLowerCase() === 'suspended') {
      return NextResponse.json(
        { ok: false, error: 'Invalid email or password.' },
        { status: 401 }
      );
    }

    // Check both address forms so a stale or duplicated route cannot choose the wrong principal.
    const mailboxes = orgDoc.ref.collection('mailUsers');
    const [primaryMatches, aliasMatches] = await Promise.all([
      mailboxes.where('primaryEmail', '==', emailInput).limit(2).get(),
      mailboxes.where('aliases', 'array-contains', emailInput).limit(2).get(),
    ]);
    const candidates = new Map([...primaryMatches.docs, ...aliasMatches.docs].map(doc => [doc.id, doc]));
    const matchedDoc = candidates.size === 1 ? candidates.values().next().value : null;

    if (!matchedDoc) {
      return NextResponse.json({ ok: false, error: 'Invalid email or password.' }, { status: 401 });
    }

    const userData = matchedDoc.data();
    const accountDomains = await activeAccountDomains(orgDoc);
    if (!accountDomains.has(domain) || !accountDomains.has(emailDomain(String(userData.primaryEmail || '')))) {
      return NextResponse.json({ ok: false, error: 'Invalid email or password.' }, { status: 401 });
    }
    const activeAddress = (address: unknown): address is string =>
      typeof address === 'string' && accountDomains.has(emailDomain(address));
    if (parsed.data.webmail) {
      const limit = await enforceRateLimit({
        key: JSON.stringify([orgDoc.id, matchedDoc.id]),
        bucket: 'webmail-mailbox-login',
        limit: 8,
        windowSec: 900,
      });
      if (!limit.allowed) {
        return NextResponse.json({ ok: false, error: 'Too many sign-in attempts. Please wait and try again.' }, {
          status: 429,
          headers: { 'Retry-After': String(Math.max(1, limit.retryAfterSec)) },
        });
      }
    }
    const isPasswordValid = await verifyMailPasswordHash(passwordInput, userData.passwordHash);
    if (!isPasswordValid || userData.status !== 'active') {
      return NextResponse.json({ ok: false, error: 'Invalid email or password.' }, { status: 401 });
    }

    const aliases: string[] = Array.isArray(userData.aliases) ? userData.aliases.filter(activeAddress) : [];
    const isCatchAllTarget = orgData.mailCatchAllUserId === matchedDoc.id;
    const canonicalEmails = buildCanonicalStalwartEmails(
      userData.primaryEmail,
      aliases,
      primaryMailDomain(orgData),
      isCatchAllTarget
    );

    const identities = [
      {
        id: `id-primary-${matchedDoc.id}`,
        name: userData.displayName || `${userData.firstName || ''} ${userData.lastName || ''}`.trim(),
        email: userData.primaryEmail,
        isPrimary: true,
        mayDelete: false,
      },
      ...aliases.map((aliasEmail, idx) => ({
        id: `id-alias-${matchedDoc.id}-${idx}`,
        name: userData.displayName || `${userData.firstName || ''} ${userData.lastName || ''}`.trim(),
        email: aliasEmail,
        isPrimary: false,
        mayDelete: true,
      })),
    ];

    const rolling = await calculateRollingQuota(orgData);

    // Derive granular RBAC role from orgData.memberPermissions or mailbox record
    const primaryLower = (userData.primaryEmail || '').toLowerCase();
    const derivedRole = resolveMailRole(primaryLower, userData.role, orgData);

    // Fetch delegated shared mailboxes for this user
    const sharedSnap = await orgDoc.ref.collection('mailSharedMailboxes').get();
    const sharedMailboxes = sharedSnap.docs.flatMap(doc => {
      const mailbox = doc.data();
      const accessLevel = sharedInboxAccess(mailbox.delegates, primaryLower);
      if (!isMailRouteAvailable(mailbox.routingStatus) || !activeAddress(mailbox.email) || !accessLevel) return [];
      return [{
        id: doc.id, displayName: mailbox.displayName, email: mailbox.email,
        aliases: Array.isArray(mailbox.aliases) ? mailbox.aliases.filter(activeAddress) : [],
        accessLevel,
      }];
    });

    const sendAsIdentities = [...new Set([
      ...identities.map(identity => String(identity.email)),
      ...sharedMailboxes.flatMap(mailbox => mailbox.accessLevel === 'READ_ONLY' ? [] : [String(mailbox.email), ...mailbox.aliases]),
    ])];

    const mfaData = await mailboxMfa(orgDoc.ref, matchedDoc.id, primaryLower) || {};
    const enrolledMethods: string[] = [];
    if (mfaData.totpEnabled && mfaData.totpSecret) enrolledMethods.push('totp');
    if (Array.isArray(mfaData.passkeys) && mfaData.passkeys.length > 0) enrolledMethods.push('passkey');
    if (mfaData.secondaryEmailVerified && mfaData.secondaryEmail) enrolledMethods.push('secondary_email');

    return NextResponse.json({
      ok: true,
      organization: {
        id: orgDoc.id,
        name: orgData.name,
        domain: primaryMailDomain(orgData),
        accountDomains: [...accountDomains].sort(),
        enforceMfa: Boolean(orgData.enforceMfa),
        monthlyOutboundLimit: orgData.mailMonthlyLimit ?? 1000,
        dailyOutboundLimit: orgData.mailDailyLimit ?? 100,
        monthlySentCount: rolling.monthlySentCount,
        dailySentCount: rolling.dailySentCount,
      },
      mfa: {
        enabled: enrolledMethods.length > 0,
        methods: enrolledMethods,
      },
      mailbox: {
        sessionsRevokedAt: Math.max(userData.sessionsRevokedAt || 0, userData.sessionRevokedAt || 0),
        id: matchedDoc.id,
        firstName: userData.firstName,
        lastName: userData.lastName,
        displayName: userData.displayName,
        primaryEmail: userData.primaryEmail,
        role: derivedRole,
        aliases,
        sharedMailboxes,
        orgUnitPath: userData.orgUnitPath || '/',
        isCatchAllTarget,
        stalwartAccountId:
          typeof userData.stalwartAccountId === 'string' && userData.stalwartAccountId.trim()
            ? userData.stalwartAccountId.trim()
            : null,
        canonicalStalwartEmails: canonicalEmails,
        sendAsIdentities,
        identities,
      },
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: 'Internal authentication error.' },
      { status: 500 }
    );
  }
}
