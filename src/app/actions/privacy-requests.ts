'use server';

import { FieldValue } from 'firebase-admin/firestore';
import { adminAuth, adminDb } from '@/firebase/admin';
import { verifyTurnstileToken } from '@/lib/turnstile';
import { enforceRateLimit } from '@/lib/security/rate-limit';
import { sendRevletAlertEmail } from '@/lib/revlet-alerts';
import { COMPLIANCE } from '@/lib/compliance';

export type PrivacyRequestType = 'access' | 'erasure' | 'portability' | 'rectification' | 'objection';
export type PrivacyRequestStatus = 'pending' | 'verified' | 'in_progress' | 'completed' | 'rejected';

interface CreatePrivacyRequestInput {
  type: PrivacyRequestType;
  requesterEmail: string;
  turnstileToken?: string;
  clientIp?: string;
  idToken?: string; // optional: for logged-in users
}

export async function createPrivacyRequest(input: CreatePrivacyRequestInput) {
  const { type, requesterEmail, turnstileToken, clientIp, idToken } = input;

  // Validate email
  const emailRe = /^[^\s@,;<>()[\]\\]+@[^\s@,;<>()[\]\\]+\.[^\s@,;<>()[\]\\]{2,}$/;
  if (!emailRe.test(requesterEmail.trim())) {
    return { success: false, error: 'Invalid email address.' };
  }

  const normalizedEmail = requesterEmail.trim().toLowerCase();

  // Identity verification: if logged in, token must match the signed-in user
  let callerUid: string | null = null;
  if (idToken) {
    try {
      const decoded = await adminAuth.verifyIdToken(idToken, true);
      callerUid = decoded.uid;
      if ((decoded.email || '').toLowerCase().trim() !== normalizedEmail) {
        return { success: false, error: 'The email does not match your signed-in account.' };
      }
    } catch {
      return { success: false, error: 'Invalid session. Please sign in again.' };
    }
  }

  // Rate limit: 5 requests per hour per IP hash (public form) or per UID (logged-in)
  const rateKey = callerUid ? `dsar:uid:${callerUid}` : `dsar:ip:${clientIp || 'unknown'}`;
  const rl = await enforceRateLimit({
    key: rateKey,
    limit: COMPLIANCE.DSAR_RATE_LIMIT_PER_HOUR,
    windowSec: 3600,
    bucket: 'dsar',
  });
  if (!rl.allowed) {
    return {
      success: false,
      error: `Rate limited. Retry after ${rl.retryAfterSec} seconds.`,
      retryAfterSec: rl.retryAfterSec,
    };
  }

  // Turnstile verification for public (non-logged-in) requesters
  if (!callerUid && turnstileToken) {
    const turnstileRes = await verifyTurnstileToken({
      token: turnstileToken,
      expectedAction: 'dsar',
      clientIp,
    });
    if (!turnstileRes.ok) {
      return { success: false, error: turnstileRes.error || 'Security verification failed.' };
    }
  }

  // Hash the email for storage (we don't store raw emails in the request log)
  const emailHash = require('crypto')
    .createHash('sha256')
    .update(normalizedEmail)
    .digest('hex')
    .slice(0, 32);

  const now = new Date();
  const dueAt = new Date(now.getTime() + COMPLIANCE.DSAR_RESPONSE_DAYS * 24 * 60 * 60 * 1000);

  const docRef = adminDb.collection('privacyRequests').doc();
  await docRef.set({
    type,
    requesterEmailHash: emailHash,
    status: 'pending' as PrivacyRequestStatus,
    createdAt: now.toISOString(),
    timestamp: FieldValue.serverTimestamp(),
    dueAt: dueAt.toISOString(),
    resolvedAt: null,
    callerUid: callerUid || null,
    turnstileVerified: Boolean(!callerUid && turnstileToken),
    clientIpHash: clientIp
      ? require('crypto').createHash('sha256').update(clientIp).digest('hex').slice(0, 16)
      : null,
  });

  // Auto-acknowledge email (non-fatal)
  void (async () => {
    try {
      await sendRevletAlertEmail({
        to: normalizedEmail,
        subject: '[Revlet] Data Subject Request Received',
        title: 'Data Subject Request Received',
        subtitle: 'Revlet Platform',
        summaryLines: [
          `We have received your ${type} request and will respond within ${COMPLIANCE.DSAR_RESPONSE_DAYS} days.`,
        ],
        details: [
          { label: 'Request type', value: type },
          { label: 'Reference ID', value: docRef.id },
          { label: 'Received at', value: now.toISOString() },
          { label: 'Response due by', value: dueAt.toISOString() },
        ],
      });
    } catch {
      // Non-fatal: request is recorded even if email fails
    }
  })();

  return { success: true, data: { id: docRef.id, dueAt: dueAt.toISOString() } };
}

export async function getPrivacyRequestStatus(
  idToken: string,
  requestId: string
) {
  if (!idToken) return { success: false, error: 'Authentication required.' };
  try {
    const decoded = await adminAuth.verifyIdToken(idToken, true);
    const uid = decoded.uid;

    const snap = await adminDb.collection('privacyRequests').doc(requestId).get();
    if (!snap.exists) {
      return { success: false, error: 'Request not found.' };
    }
    const data = snap.data();
    if (data?.callerUid !== uid) {
      return { success: false, error: 'Not authorized to view this request.' };
    }

    return {
      success: true,
      data: {
        id: requestId,
        type: data.type,
        status: data.status,
        createdAt: data.createdAt,
        dueAt: data.dueAt,
        resolvedAt: data.resolvedAt,
      },
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to fetch request status.' };
  }
}

/**
 * Resolve a privacy request (super-admin / Compliance Admin only).
 * Sets expireAt = resolvedAt + 30 days so Firestore TTL can purge the record.
 */
export async function resolvePrivacyRequest(
  idToken: string,
  requestId: string,
  status: 'completed' | 'rejected'
) {
  if (!idToken) return { success: false, error: 'Authentication required.' };
  try {
    const decoded = await adminAuth.verifyIdToken(idToken, true);
    const uid = decoded.uid;

    const snap = await adminDb.collection('privacyRequests').doc(requestId).get();
    if (!snap.exists) {
      return { success: false, error: 'Request not found.' };
    }
    const data = snap.data();
    if (data?.callerUid !== uid) {
      return { success: false, error: 'Not authorized to resolve this request.' };
    }

    const now = new Date();
    const expireAt = new Date(now.getTime() + COMPLIANCE.DSAR_RESPONSE_DAYS * 24 * 60 * 60 * 1000);

    await adminDb.collection('privacyRequests').doc(requestId).set(
      {
        status,
        resolvedAt: now.toISOString(),
        expireAt,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return {
      success: true,
      data: {
        id: requestId,
        status,
        resolvedAt: now.toISOString(),
        expireAt: expireAt.toISOString(),
      },
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to resolve request.' };
  }
}
