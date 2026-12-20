import { canRunScheduled } from '@/lib/email/offboarding';
import { matchesScheduledRetry } from '@/lib/email/scheduled-retry';
import { canDispatchMcp } from '@/lib/mail-mcp';
import { handleApiError } from '@/lib/security/api-error';
import { verifyMailInternalSecret } from '@/lib/security/mail-internal-auth';
import { MAX_SES_RECIPIENTS } from '@/lib/ses-submission';
import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';

const SAFE_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_DISPATCH_ATTEMPTS = 5;

function verifyInternalServiceSecret(req: NextRequest): Promise<boolean> {
  return verifyMailInternalSecret(req);
}

export async function GET(req: NextRequest) {
  if (!await verifyInternalServiceSecret(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const mode = (req.nextUrl.searchParams.get('mode') || '').trim();
    if (mode === 'due') {
      const nowIso = new Date().toISOString();
      const queue = adminDb.collectionGroup('mailScheduledMessages');
      const [ready, expired] = await Promise.all([
        queue.where('status', '==', 'scheduled').where('sendAt', '<=', nowIso).limit(8).get(),
        queue.where('status', '==', 'dispatching').where('sendAt', '<=', nowIso).limit(4).get(),
      ]);
      // Reserve at least 4 slots for fresh `ready` jobs so stuck retries cannot starve new sends
      const expiredDocs = expired.docs.slice(0, 4);
      const readyDocs = ready.docs.slice(0, 8 - expiredDocs.length);
      const candidates = [...expiredDocs, ...readyDocs];
      const claimed = (await Promise.all(candidates.map(({ ref }) => adminDb.runTransaction(async (tx) => {
        const fresh = await tx.get(ref);
        const d = fresh.data();
        if (!d || !['scheduled', 'dispatching'].includes(d.status) || d.sendAt > nowIso) return null;
        const tenant = ref.parent.parent;
        const actor = tenant?.id === d.orgId && tenant && SAFE_DOC_ID_RE.test(d.actorUid)
          ? await tx.get(tenant.collection('mailUsers').doc(d.actorUid)) : null;
        if (!canRunScheduled(actor?.data(), d)) {
          tx.update(ref, { status: 'failed', error: 'Mailbox access revoked.', updatedAt: nowIso });
          return null;
        }
        if (d.mcpTokenHash && !await canDispatchMcp(tx, d)) {
          tx.update(ref, { status: 'failed', error: 'MCP send access revoked or expired.', updatedAt: nowIso });
          return null;
        }
        const prevAttempts = Number(d.attempts || 0);
        if (prevAttempts >= MAX_DISPATCH_ATTEMPTS) {
          tx.update(ref, {
            status: 'failed',
            claimId: FieldValue.delete(),
            error: 'Max dispatch attempts exceeded',
            updatedAt: nowIso,
          });
          return null;
        }
        const claimId = crypto.randomUUID();
        const requestedSendAt = d.requestedSendAt || d.sendAt;
        const attempts = prevAttempts + 1;
        tx.update(ref, {
          status: 'dispatching',
          claimId,
          attempts,
          requestedSendAt,
          sendAt: new Date(Date.now() + 5 * 60_000).toISOString(),
          updatedAt: nowIso,
        });
        return { ...d, id: fresh.id, status: 'dispatching', claimId, attempts };
      })))).filter(Boolean);
      return NextResponse.json({ ok: true, jobs: claimed });
    }

    const orgId = (req.nextUrl.searchParams.get('orgId') || '').trim();
    const ownerEmail = (req.nextUrl.searchParams.get('ownerEmail') || '').toLowerCase().trim();
    const actorUid = (req.nextUrl.searchParams.get('actorUid') || '').trim();
    if (!orgId || !SAFE_DOC_ID_RE.test(orgId) || !ownerEmail || !actorUid) {
      return NextResponse.json({ ok: false, error: 'Missing or invalid mailbox identity.' }, { status: 400 });
    }

    const snap = await adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailScheduledMessages')
      .where('ownerEmail', '==', ownerEmail)
      .where('actorUid', '==', actorUid)
      .where('status', 'in', ['scheduled', 'dispatching', 'failed'])
      .orderBy('sendAt')
      .limit(100)
      .get();

    const items = snap.docs
      .map((doc) => {
        const item = doc.data();
        return { ...item, id: doc.id, sendAt: item.requestedSendAt || item.sendAt };
      })
      .sort((a: any, b: any) => String(a.sendAt || '').localeCompare(String(b.sendAt || '')));

    return NextResponse.json({ ok: true, scheduled: items });
  } catch (err: any) {
    return handleApiError(err, { action: 'mail/v1/scheduled', fallbackMessage: 'Failed to query scheduled messages.', fallbackStatus: 500 });
  }
}

export async function POST(req: NextRequest) {
  if (!await verifyInternalServiceSecret(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await req.json();
    const orgId = String(body.orgId || '').trim();
    const ownerEmail = String(body.ownerEmail || '').toLowerCase().trim();
    const submissionId = typeof body.submissionId === 'string' && /^[\w-]{1,128}$/.test(body.submissionId)
      ? body.submissionId
      : crypto.randomUUID();
    const actorUid = String(body.actorUid || '').trim();
    const id = crypto.createHash('sha256').update(JSON.stringify([ownerEmail, actorUid, submissionId])).digest('hex');

    if (!orgId || !SAFE_DOC_ID_RE.test(orgId) || !ownerEmail || !actorUid) {
      return NextResponse.json({ ok: false, error: 'Valid orgId and ownerEmail are required.' }, { status: 400 });
    }

    const nowIso = new Date().toISOString();
    const sendAt = new Date(typeof body.sendAt === 'string' ? body.sendAt : '');
    if (!Number.isFinite(sendAt.getTime()) || sendAt.getTime() <= Date.now()) {
      return NextResponse.json({ ok: false, error: 'Choose a time in the future.' }, { status: 400 });
    }
    const recipients = new Set([body.to, body.cc, body.bcc].flatMap(list => Array.isArray(list) ? list : [])
      .filter((email): email is string => typeof email === 'string').map(email => email.trim().toLowerCase()).filter(Boolean));
    if (!recipients.size || recipients.size > MAX_SES_RECIPIENTS) {
      return NextResponse.json({ ok: false, error: `Use between 1 and ${MAX_SES_RECIPIENTS} recipients per message.` }, { status: 400 });
    }
    const record = {
      id,
      orgId,
      actorUid,
      ...(typeof body.mcpTokenHash === 'string' && /^[a-f0-9]{64}$/.test(body.mcpTokenHash)
        ? { mcpTokenHash: body.mcpTokenHash } : {}),
      ownerEmail,
      fromEmail: String(body.fromEmail || ownerEmail).toLowerCase().trim(),
      fromName: String(body.fromName || ownerEmail),
      to: Array.isArray(body.to) ? body.to : [],
      cc: Array.isArray(body.cc) ? body.cc : [],
      bcc: Array.isArray(body.bcc) ? body.bcc : [],
      subject: String(body.subject || '(No Subject)').slice(0, 500),
      bodyText: String(body.bodyText || ''),
      bodyHtml: String(body.bodyHtml || ''),
      inReplyTo: Array.isArray(body.inReplyTo) ? body.inReplyTo.filter((v: unknown) => typeof v === 'string').slice(0, 40) : [],
      references: Array.isArray(body.references) ? body.references.filter((v: unknown) => typeof v === 'string').slice(0, 80) : [],
      attachments: Array.isArray(body.attachments) ? body.attachments : [],
      sendAt: sendAt.toISOString(),
      timeZone: typeof body.timeZone === 'string' ? body.timeZone.slice(0, 64) : 'UTC',
      submissionId,
      draftId: typeof body.draftId === 'string' && body.draftId.trim() ? body.draftId.trim() : null,
      status: 'scheduled',
      createdAt: nowIso,
      updatedAt: nowIso,
      timestamp: FieldValue.serverTimestamp(),
    };

    const payloadHash = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          sendAt,
          subject: record.subject,
          to: record.to,
          cc: record.cc,
          bcc: record.bcc,
          bodyText: record.bodyText,
          bodyHtml: record.bodyHtml,
          attachments: record.attachments,
        })
      )
      .digest('hex');

    const ref = adminDb.collection('organizations').doc(orgId).collection('mailScheduledMessages').doc(id);
    const txOutcome = await adminDb.runTransaction(async (tx) => {
      const existing = await tx.get(ref);
      if (existing.exists) {
        const prev = existing.data();
        if (!matchesScheduledRetry(prev, record, payloadHash)) {
          return { conflict: true as const };
        }
        return { conflict: false as const, saved: prev };
      }
      const nextRecord = { ...record, payloadHash };
      tx.set(ref, nextRecord);
      return { conflict: false as const, saved: nextRecord };
    });
    if (txOutcome.conflict) {
      return NextResponse.json(
        { ok: false, error: 'This request was already used. Check Scheduled and Sent before sending again.' },
        { status: 409 }
      );
    }
    return NextResponse.json({ ok: true, scheduled: { id: txOutcome.saved?.id || id } });
  } catch (err: any) {
    return handleApiError(err, { action: 'mail/v1/scheduled', fallbackMessage: 'Failed to persist scheduled message.', fallbackStatus: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  if (!await verifyInternalServiceSecret(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await req.json();
    const orgId = String(body.orgId || '').trim();
    const id = String(body.id || '').trim();
    if (!orgId || !SAFE_DOC_ID_RE.test(orgId) || !id || !SAFE_DOC_ID_RE.test(id)) {
      return NextResponse.json({ ok: false, error: 'Valid orgId and id are required.' }, { status: 400 });
    }

    const docRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailScheduledMessages')
      .doc(id);

    const nowIso = new Date().toISOString();

    // Dispatcher status transition (system update)
    if (body.systemTransition === true) {
      const nextStatus = String(body.status || '').trim();
      if (!['scheduled', 'sent', 'failed'].includes(nextStatus)) {
        return NextResponse.json({ ok: false, error: 'Invalid status transition.' }, { status: 400 });
      }
      const accepted = await adminDb.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        const d = snap.data();
        if (!d || d.status !== 'dispatching' || !body.claimId || d.claimId !== body.claimId) return false;
        tx.update(docRef, {
          status: nextStatus,
          claimId: FieldValue.delete(),
          sendAt: nextStatus === 'scheduled'
            ? new Date(Date.now() + Math.min(15, 2 ** Math.min(Number(d.attempts || 1), 4)) * 60_000).toISOString()
            : d.requestedSendAt || d.sendAt,
          error: typeof body.error === 'string' ? 'Scheduled delivery did not complete.' : FieldValue.delete(),
          deliveryState: typeof body.deliveryState === 'string' ? body.deliveryState : FieldValue.delete(),
          ...(nextStatus === 'sent' ? {
            sentAt: nowIso,
            subject: FieldValue.delete(),
            bodyText: FieldValue.delete(),
            bodyHtml: FieldValue.delete(),
            to: FieldValue.delete(),
            cc: FieldValue.delete(),
            bcc: FieldValue.delete(),
            attachments: FieldValue.delete(),
            inReplyTo: FieldValue.delete(),
            references: FieldValue.delete(),
          } : {}),
          updatedAt: nowIso,
        });
        return true;
      });
      return NextResponse.json({ ok: accepted }, { status: accepted ? 200 : 409 });
    }

    const ownerEmail = String(body.ownerEmail || '').toLowerCase().trim();
    const actorUid = String(body.actorUid || '').trim();
    const sendAt = new Date(typeof body.sendAt === 'string' ? body.sendAt : '');
    if (!actorUid || !ownerEmail || !Number.isFinite(sendAt.getTime()) || sendAt.getTime() <= Date.now()) {
      return NextResponse.json({ ok: false, error: 'Choose a time in the future.' }, { status: 400 });
    }
    const updated = await adminDb.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) return { status: 404 as const, error: 'Scheduled message not found.' };
      const d = snap.data() || {};
      if (d.ownerEmail !== ownerEmail || d.actorUid !== actorUid) {
        return { status: 403 as const, error: 'Forbidden' };
      }
      if (d.status !== 'scheduled' && d.status !== 'failed') {
        return { status: 409 as const, error: 'Message is already dispatching or sent and cannot be edited.' };
      }
      if (d.deliveryState === 'unknown') {
        return { status: 409 as const, error: 'Send status is uncertain. Check Sent.' };
      }
      tx.update(docRef, {
        status: 'scheduled',
        sendAt: sendAt.toISOString(),
        requestedSendAt: sendAt.toISOString(),
        attempts: 0,
        deliveryState: FieldValue.delete(),
        error: FieldValue.delete(),
        updatedAt: nowIso,
      });
      return { status: 200 as const };

    });

    if (updated.status !== 200) {
      return NextResponse.json({ ok: false, error: updated.error }, { status: updated.status });
    }
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    return handleApiError(err, { action: 'mail/v1/scheduled', fallbackMessage: 'Failed to update scheduled message.', fallbackStatus: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  if (!await verifyInternalServiceSecret(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const orgId = (req.nextUrl.searchParams.get('orgId') || '').trim();
    const id = (req.nextUrl.searchParams.get('id') || '').trim();
    const ownerEmail = (req.nextUrl.searchParams.get('ownerEmail') || '').toLowerCase().trim();
    const actorUid = (req.nextUrl.searchParams.get('actorUid') || '').trim();
    if (!orgId || !SAFE_DOC_ID_RE.test(orgId) || !id || !SAFE_DOC_ID_RE.test(id) || !ownerEmail || !actorUid) {
      return NextResponse.json({ ok: false, error: 'Valid orgId, id, and ownerEmail are required.' }, { status: 400 });
    }

    const docRef = adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('mailScheduledMessages')
      .doc(id);

    const outcome = await adminDb.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) return { status: 404 as const, error: 'Scheduled message not found.' };
      const d = snap.data() || {};
      if (d.ownerEmail !== ownerEmail || d.actorUid !== actorUid) {
        return { status: 403 as const, error: 'Forbidden' };
      }
      if ((d.status !== 'scheduled' && d.status !== 'failed') || d.deliveryState === 'unknown') {
        return {
          status: 409 as const,
          error: 'Check Sent for this message.',
        };
      }
      tx.delete(docRef);
      return { status: 200 as const };
    });

    if (outcome.status !== 200) {
      return NextResponse.json({ ok: false, error: outcome.error }, { status: outcome.status });
    }
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    return handleApiError(err, { action: 'mail/v1/scheduled', fallbackMessage: 'Failed to cancel scheduled message.', fallbackStatus: 500 });
  }
}
