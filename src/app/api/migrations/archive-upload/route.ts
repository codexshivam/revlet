import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { getStorage } from 'firebase-admin/storage';
import { adminDb } from '@/firebase/admin';
import { verifyUserOrgAccess } from '@/app/actions/auth-helper';
import { enforceRateLimit } from '@/lib/security/rate-limit';
import { handleApiError, AppError } from '@/lib/security/api-error';

const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024; // 50 MB per archive upload

function looksLikeMailArchive(buf: Buffer, ext: 'mbox' | 'eml'): boolean {
  if (buf.length === 0) return false;
  const sample = buf.subarray(0, Math.min(buf.length, 8192)).toString('latin1');
  const hasRfcHeader = /^(From|To|Subject|Date|Message-ID|MIME-Version):/im.test(sample);
  if (ext === 'mbox') {
    // Must contain at least one MBOX separator AND at least one RFC 5322 header (rejects separator-only files)
    return /^From\s+\S+/m.test(sample) && hasRfcHeader;
  }
  return hasRfcHeader;
}

export async function POST(req: NextRequest) {
  try {
    const authHeader = req.headers.get('authorization') || '';
    const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const orgId = String(req.headers.get('x-revlet-org-id') || '').trim();

    if (!idToken || !orgId) {
      throw new AppError('UNAUTHORIZED', 401, 'Missing authentication or organization ID.');
    }

    const contentLength = Number(req.headers.get('content-length') || 0);
    if (contentLength > MAX_ARCHIVE_BYTES + 256 * 1024) {
      throw new AppError('PAYLOAD_TOO_LARGE', 413, 'Archive upload exceeds the 50 MB maximum size.');
    }

    const { uid, email } = await verifyUserOrgAccess(idToken, orgId, undefined, ['Migration: Manage']);
    const rl = await enforceRateLimit({ key: uid, bucket: 'migration_archive_upload', limit: 10, windowSec: 60 });
    if (!rl.allowed) {
      throw new AppError('RATE_LIMITED', 429, `Too many uploads. Retry in ${rl.retryAfterSec}s.`);
    }

    // Stream-cap request body before multipart parsing even when Content-Length is absent
    const contentType = req.headers.get('content-type') || '';
    const reader = req.body?.getReader();
    if (!reader) {
      throw new AppError('INVALID_INPUT', 400, 'Empty upload body.');
    }
    const bodyChunks: Uint8Array[] = [];
    let bodyBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bodyBytes += value.byteLength;
      if (bodyBytes > MAX_ARCHIVE_BYTES + 256 * 1024) {
        await reader.cancel();
        throw new AppError('PAYLOAD_TOO_LARGE', 413, 'Archive upload exceeds the 50 MB maximum size.');
      }
      bodyChunks.push(value);
    }
    const boundedReq = new Request(req.url, {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: Buffer.concat(bodyChunks),
    });
    const formData = await boundedReq.formData().catch(() => null);
    const file = formData?.get('file');

    if (!(file instanceof File)) {
      throw new AppError('INVALID_INPUT', 400, 'Please select an .mbox or .eml file.');
    }
    if (file.size <= 0 || file.size > MAX_ARCHIVE_BYTES) {
      throw new AppError('INVALID_INPUT', 400, 'Archive file must be between 1 byte and 50 MB.');
    }

    const lowerName = file.name.toLowerCase();
    const ext = lowerName.endsWith('.mbox') ? 'mbox' : lowerName.endsWith('.eml') ? 'eml' : null;
    if (!ext) {
      throw new AppError('INVALID_INPUT', 400, 'Only .mbox and .eml archive files are supported.');
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    if (!looksLikeMailArchive(buffer, ext)) {
      throw new AppError('INVALID_INPUT', 400, `The uploaded file does not appear to be a valid .${ext} email archive.`);
    }

    const bucketName =
      process.env.FIREBASE_STORAGE_BUCKET ||
      process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ||
      `${process.env.FIREBASE_PROJECT_ID || 'revlet'}.firebasestorage.app`;

    const archiveId = crypto.randomUUID();
    const storagePath = `migrations/${orgId}/${archiveId}.${ext}`;
    const bucket = getStorage().bucket(bucketName);
    await bucket.file(storagePath).save(buffer, {
      contentType: ext === 'mbox' ? 'application/mbox' : 'message/rfc822',
      metadata: {
        metadata: { orgId, archiveId, uploadedByUid: uid },
      },
    });

    const nowIso = new Date().toISOString();
    await adminDb
      .collection('organizations')
      .doc(orgId)
      .collection('migrationArchives')
      .doc(archiveId)
      .set({
        id: archiveId,
        orgId,
        fileName: file.name.slice(0, 180),
        ext,
        sizeBytes: file.size,
        storagePath,
        uploadedByUid: uid,
        uploadedByEmail: email || '',
        claimedByBatchId: null,
        createdAt: nowIso,
        expireAt: new Date(Date.now() + 7 * 86400_000),
      });

    return NextResponse.json({
      ok: true,
      archive: {
        archiveId,
        fileName: file.name,
        ext,
        sizeBytes: file.size,
      },
    });
  } catch (error) {
    return handleApiError(error, { action: 'migration-archive-upload', fallbackMessage: 'Failed to upload archive.' });
  }
}
