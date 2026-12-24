'use server';

import crypto from 'crypto';
import { headers } from 'next/headers';
import { FieldValue } from 'firebase-admin/firestore';
import { adminAuth, adminDb } from '@/firebase/admin';
import { verifyTurnstileToken } from '@/lib/turnstile';
import { enforceRateLimit } from '@/lib/security/rate-limit';
import { sendRevletAlertEmail } from '@/lib/revlet-alerts';
import { COMPLIANCE } from '@/lib/compliance';
import { loadRuntimeSecret } from '@/lib/security/secret-loader';
import { assertStepUpMfa } from './auth-helper';

export type PrivacyRequestType = 'access' | 'erasure' | 'portability' | 'rectification' | 'objection';
export type PrivacyRequestStatus = 'pending' | 'verified' | 'in_progress' | 'completed' | 'rejected';

const ALLOWED_PRIVACY_TYPES = new Set<PrivacyRequestType>([
  'access',
  'erasure',
  'portability',
  'rectification',
  'objection',
]);
const ALLOWED_RESOLUTION_STATUSES = new Set<'completed' | 'rejected'>(['completed', 'rejected']);
const SAFE_DOC_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

async function getTrustedClientIp(): Promise<string> {
  try {
    const hdrs = await headers();
    const cfIp = hdrs.get('cf-connecting-ip')?.trim();
    if (cfIp) return cfIp;
    const xff = hdrs.get('x-forwarded-for');
    if (xff) {
      const parts = xff.split(',').map((p) => p.trim()).filter(Boolean);
      if (parts.length > 0) return parts[parts.length - 1];
    }
    const realIp = hdrs.get('x-real-ip')?.trim();
    if (realIp) return realIp;
  } catch {
    // Non-request context fallback
  }
  return 'unknown';
}

interface CreatePrivacyRequestInput {
  type: PrivacyRequestType;
  requesterEmail: string;
  turnstileToken?: string;
  idToken?: string; // optional: for logged-in users
}

export async function createPrivacyRequest(input: CreatePrivacyRequestInput) {
  const { type, requesterEmail, turnstileToken, idToken } = input;

  if (!ALLOWED_PRIVACY_TYPES.has(type)) {
    return { success: false, error: 'Invalid privacy request type.' };
  }

  // Validate email
  const emailRe = /^[^\s@,;<>()[\]\\]+@[^\s@,;<>()[\]\\]+\.[^\s@,;<>()[\]\\]{2,}$/;
  if (typeof requesterEmail !== 'string' || !emailRe.test(requesterEmail.trim())) {
    return { success: false, error: 'Invalid email address.' };
  }

  const normalizedEmail = requesterEmail.trim().toLowerCase();
  const clientIp = await getTrustedClientIp();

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
  const rateKey = callerUid ? `dsar:uid:${callerUid}` : `dsar:ip:${clientIp}`;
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

  // Mandatory Turnstile verification for public (non-logged-in) requesters — fail closed
  if (!callerUid) {
    if (!turnstileToken || typeof turnstileToken !== 'string' || !turnstileToken.trim()) {
      return { success: false, error: 'Security verification is required.' };
    }
    const turnstileRes = await verifyTurnstileToken({
      token: turnstileToken.trim(),
      expectedAction: 'dsar',
      clientIp: clientIp !== 'unknown' ? clientIp : undefined,
    });
    if (!turnstileRes.ok) {
      return { success: false, error: turnstileRes.error || 'Security verification failed.' };
    }
  }

  // Hash the email for storage (we don't store raw emails in the request log)
  const emailHash = crypto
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
    turnstileVerified: Boolean(!callerUid),
    clientIpHash: clientIp !== 'unknown'
      ? crypto.createHash('sha256').update(clientIp).digest('hex').slice(0, 16)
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
  if (!SAFE_DOC_ID_RE.test(String(requestId || ''))) {
    return { success: false, error: 'Invalid request ID.' };
  }
  try {
    const decoded = await adminAuth.verifyIdToken(idToken, true);
    const uid = decoded.uid;

    const snap = await adminDb.collection('privacyRequests').doc(requestId).get();
    if (!snap.exists) {
      return { success: false, error: 'Request not found.' };
    }
    const data = snap.data();
    if (decoded.admin !== true && data?.callerUid !== uid) {
      return { success: false, error: 'Not authorized to view this request.' };
    }

    return {
      success: true,
      data: {
        id: requestId,
        type: data?.type,
        status: data?.status,
        createdAt: data?.createdAt,
        dueAt: data?.dueAt,
        resolvedAt: data?.resolvedAt,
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
  status: 'completed' | 'rejected',
  stepUpToken?: string
) {
  if (!idToken) return { success: false, error: 'Authentication required.' };
  if (!SAFE_DOC_ID_RE.test(String(requestId || ''))) {
    return { success: false, error: 'Invalid request ID.' };
  }
  if (!ALLOWED_RESOLUTION_STATUSES.has(status)) {
    return { success: false, error: 'Invalid resolution status.' };
  }
  try {
    const decoded = await adminAuth.verifyIdToken(idToken, true);
    if (decoded.admin !== true) {
      return { success: false, error: 'Not authorized to resolve privacy requests.' };
    }
    await loadRuntimeSecret('MFA_SIGNING_SECRET');
    assertStepUpMfa(decoded.uid, stepUpToken);

    const docRef = adminDb.collection('privacyRequests').doc(requestId);
    const snap = await docRef.get();
    if (!snap.exists) {
      return { success: false, error: 'Request not found.' };
    }

    const now = new Date();
    const expireAt = new Date(now.getTime() + COMPLIANCE.DSAR_RESPONSE_DAYS * 24 * 60 * 60 * 1000);

    await docRef.set(
      {
        status,
        resolvedAt: now.toISOString(),
        resolvedBy: decoded.uid,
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
