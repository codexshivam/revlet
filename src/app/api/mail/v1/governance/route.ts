import { acceptSecurityEvent } from '@/lib/mail-incidents';
import { handleApiError } from '@/lib/security/api-error';
import { verifyMailInternalSecret } from '@/lib/security/mail-internal-auth';
import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { persistQuarantine } from '@/lib/mail-quarantine';
import { adminDb } from '@/firebase/admin';
import { logMailAuditEvent } from '@/lib/mail-internal';
import { resolveOrgPlanTier } from '@/lib/revenuecat-plans';

function verifyInternalServiceSecret(req: NextRequest): Promise<boolean> {
  return verifyMailInternalSecret(req);
}

export async function GET(req: NextRequest) {
  if (!await verifyInternalServiceSecret(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const orgId = (req.nextUrl.searchParams.get('orgId') || '').trim();
    const domain = (req.nextUrl.searchParams.get('domain') || '').toLowerCase().trim();
    const allHolds = req.nextUrl.searchParams.get('allHolds') === '1';

    if (allHolds) {
      const orgsSnap = await adminDb.collection('organizations').where('mailServiceActive', '==', true).get();
      const heldOrgs: string[] = [];
      const heldCustodians: string[] = [];
      for (const orgDoc of orgsSnap.docs) {
        if (resolveOrgPlanTier(orgDoc.data()) !== 'pro') continue;
        const holdsSnap = await orgDoc.ref.collection('mailLegalHolds').where('status', '==', 'active').get();
        for (const h of holdsSnap.docs) {
          const data = h.data();
          if (data.holdAllMailboxes) heldOrgs.push(orgDoc.id);
          if (Array.isArray(data.custodianEmails)) {
            heldCustodians.push(...data.custodianEmails.map((e: string) => e.toLowerCase()));
          }
        }
      }
      return NextResponse.json({
        ok: true,
        heldOrgIds: Array.from(new Set(heldOrgs)),
        heldCustodianEmails: Array.from(new Set(heldCustodians)),
      });
    }

    let orgDoc;
    if (orgId) {
      const snap = await adminDb.collection('organizations').doc(orgId).get();
      if (snap.exists) orgDoc = snap;
    } else if (domain) {
      const bindingSnap = await adminDb.collection('mailDomainBindings').doc(domain).get();
      if (bindingSnap.exists && typeof bindingSnap.data()?.orgId === 'string') {
        const boundSnap = await adminDb.collection('organizations').doc(bindingSnap.data()!.orgId).get();
        if (boundSnap.exists) orgDoc = boundSnap;
      }
      if (!orgDoc) {
        const snap = await adminDb
          .collection('organizations')
          .where('domain', '==', domain)
          .where('mailServiceActive', '==', true)
          .limit(2)
          .get();
        if (snap.size > 1) {
          return NextResponse.json({ ok: false, error: 'Ambiguous domain binding.' }, { status: 409 });
        }
        if (!snap.empty) orgDoc = snap.docs[0];
      }
    }

    if (!orgDoc) {
      return NextResponse.json({ ok: false, error: 'Organization not found.' }, { status: 404 });
    }

    const isPaidPlan = resolveOrgPlanTier(orgDoc.data()) === 'pro';

    if (req.nextUrl.searchParams.get('auditLogs') === '1') {
      if (!isPaidPlan) {
        return NextResponse.json({ ok: true, orgId: orgDoc.id, auditLogs: [] });
      }
      const auditSnap = await orgDoc.ref
        .collection('mailAuditLogs')
        .orderBy('createdAt', 'desc')
        .limit(500)
        .get();
      return NextResponse.json({
        ok: true,
        orgId: orgDoc.id,
        auditLogs: auditSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
      });
    }

    const [holdsSnap, dlpSnap, transportSnap, sharedSnap] = await Promise.all([
      isPaidPlan
        ? orgDoc.ref.collection('mailLegalHolds').where('status', '==', 'active').get()
        : Promise.resolve(null),
      isPaidPlan
        ? orgDoc.ref.collection('mailDlpRules').where('enabled', '==', true).get()
        : Promise.resolve(null),
      orgDoc.ref.collection('mailTransportRules').where('enabled', '==', true).get(),
      orgDoc.ref.collection('mailSharedMailboxes').get(),
    ]);

    return NextResponse.json({
      ok: true,
      orgId: orgDoc.id,
      legalHolds: (holdsSnap?.docs || []).map((d) => ({ id: d.id, ...d.data() })),
      dlpRules: (dlpSnap?.docs || []).map((d) => ({ id: d.id, ...d.data() })),
      transportRules: transportSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
      sharedMailboxes: sharedSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
    });
  } catch (err: any) {
    return handleApiError(err, { action: 'mail/v1/governance', fallbackMessage: 'Internal error', fallbackStatus: 500 });
  }
}

export async function POST(req: NextRequest) {
  if (!await verifyInternalServiceSecret(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const orgId = typeof body.orgId === 'string' ? body.orgId.trim() : '';
    const type = body.type as 'audit' | 'quarantine' | 'security';
    if (!orgId || !/^[a-zA-Z0-9_-]{1,128}$/.test(orgId) || !type) {
      return NextResponse.json({ ok: false, error: 'Valid orgId and type are required.' }, { status: 400 });
    }

    if (type === 'security') {
      const result = await acceptSecurityEvent(body);
      return result ? NextResponse.json({ok:true,...result}) : NextResponse.json({ok:false},{status:403});
    }
    if (type === 'audit') {
      await logMailAuditEvent({
        orgId,
        actorUid: body.actorUid || 'webmail-user',
        actorEmail: body.actorEmail,
        action: body.action || 'MAIL_EVENT',
        target: body.target || orgId,
        metadata: body.metadata || {},
      });
      return NextResponse.json({ ok: true });
    }

    if (type === 'quarantine') {
      const id = await persistQuarantine({...body,original:undefined});
      return NextResponse.json({ ok: true, id });
    }

    return NextResponse.json({ ok: false, error: 'Invalid type' }, { status: 400 });
  } catch (err: any) {
    return handleApiError(err, { action: 'mail/v1/governance', fallbackMessage: 'Internal error', fallbackStatus: 500 });
  }
}
