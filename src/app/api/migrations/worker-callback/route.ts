import { archiveCheckpoint, exhaustedDelivery } from '@/lib/migrations/delivery';
import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { getStorage } from 'firebase-admin/storage';
import { adminDb } from '@/firebase/admin';
import { decryptToken } from '@/lib/security/encryption';

import { findStalwartAccountByEmail } from '@/lib/mail-internal';
import { validDocumentId } from '@/lib/migrations/access';
import { prepareCryptoSecrets } from '@/lib/security/secret-loader';

const MAX_SKEW_MS = 5 * 60 * 1000;

function verifyWorkerSignature(
  rawBody: string,
  timestampHeader: string | null,
  nonceHeader: string | null,
  sigHeader: string | null
): boolean {
  const secret = (process.env.MIGRATION_WORKER_HMAC_SECRET || '').trim();
  if (!secret || !timestampHeader || !nonceHeader || !sigHeader || !/^[a-f0-9]{64}$/.test(sigHeader)) return false;
  if (nonceHeader.length < 16 || nonceHeader.length > 128) return false;

  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > MAX_SKEW_MS) return false;

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${ts}.${nonceHeader}.${rawBody}`, 'utf8')
    .digest('hex');

  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(sigHeader.trim(), 'hex');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function sanitizeProgress(raw: unknown, previous: Record<string, any>) {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : previous;
  const nonNegInt = (v: unknown, fallback = 0) => {
    const n = Number(v ?? fallback);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  };
  const totalFolders = nonNegInt(src.totalFolders, Number(previous.totalFolders || 0));
  const completedFolders = nonNegInt(src.completedFolders, Number(previous.completedFolders || 0));
  const estimatedMessages = nonNegInt(src.estimatedMessages, Number(previous.estimatedMessages || 0));
  const migratedMessages = nonNegInt(src.migratedMessages, Number(previous.migratedMessages || 0));
  const skippedDuplicates = nonNegInt(src.skippedDuplicates, Number(previous.skippedDuplicates || 0));
  const failedMessages = nonNegInt(src.failedMessages, Number(previous.failedMessages || 0));
  const migratedBytes = nonNegInt(src.migratedBytes, Number(previous.migratedBytes || 0));
  if (
    totalFolders === null ||
    completedFolders === null ||
    estimatedMessages === null ||
    migratedMessages === null ||
    skippedDuplicates === null ||
    failedMessages === null ||
    migratedBytes === null
  ) {
    return null;
  }
  const rawPct = Number(src.percent ?? previous.percent ?? 0);
  const percent = Number.isFinite(rawPct) ? Math.min(100, Math.max(0, Math.round(rawPct))) : 0;
  const currentFolder =
    typeof src.currentFolder === 'string' && src.currentFolder.length > 0
      ? src.currentFolder.slice(0, 256)
      : null;
  return {
    totalFolders,
    completedFolders,
    currentFolder,
    estimatedMessages,
    migratedMessages,
    skippedDuplicates,
    failedMessages,
    migratedBytes,
    percent,
  };
}

function sanitizeWatermark(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const archive = archiveCheckpoint(src.archive);
  if (archive) out.archive = archive;
  if (typeof src.gmailHistoryId === 'string' && src.gmailHistoryId.length <= 128) {
    out.gmailHistoryId = src.gmailHistoryId;
  }
  if (typeof src.dedupIndexR2Key === 'string' && src.dedupIndexR2Key.length <= 512) {
    out.dedupIndexR2Key = src.dedupIndexR2Key;
  }
  if (src.graphDeltaLinks && typeof src.graphDeltaLinks === 'object' && !Array.isArray(src.graphDeltaLinks)) {
    const links: Record<string, string> = {};
    for (const [k, v] of Object.entries(src.graphDeltaLinks as Record<string, unknown>).slice(0, 500)) {
      if (typeof v === 'string' && k.length <= 256 && v.length <= 2048) {
        links[k] = v;
      }
    }
    out.graphDeltaLinks = links;
  }
  if (src.imapFolderUids && typeof src.imapFolderUids === 'object' && !Array.isArray(src.imapFolderUids)) {
    const uids: Record<string, { uidValidity: number; lastUid: number }> = {};
    for (const [k, v] of Object.entries(src.imapFolderUids as Record<string, unknown>).slice(0, 500)) {
      if (v && typeof v === 'object' && k.length <= 256) {
        const entry = v as Record<string, unknown>;
        const uidValidity = Number(entry.uidValidity);
        const lastUid = Number(entry.lastUid);
        if (Number.isSafeInteger(uidValidity) && uidValidity >= 0 && Number.isSafeInteger(lastUid) && lastUid >= 0) {
          uids[k] = { uidValidity, lastUid };
        }
      }
    }
    out.imapFolderUids = uids;
  }
  return out;
}

export async function POST(req: NextRequest) {
  try {
    const reader = req.body?.getReader();
    if (!reader) return NextResponse.json({ ok: false }, { status: 400 });
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1024 * 1024) {
        await reader.cancel();
        return NextResponse.json({ ok: false }, { status: 413 });
      }
      chunks.push(value);
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const tsHeader = req.headers.get('x-revlet-timestamp');
    const nonceHeader = req.headers.get('x-revlet-nonce');
    const sigHeader = req.headers.get('x-revlet-signature');

    if (!verifyWorkerSignature(rawBody, tsHeader, nonceHeader, sigHeader)) {
      return NextResponse.json({ ok: false, error: 'Unauthorized worker signature' }, { status: 401 });
    }

    // Enforce single-use nonce using canonical numeric timestamp and distinguish duplicate vs DB failure
    const canonicalTs = Number(tsHeader);
    const nonceHash = crypto.createHash('sha256').update(`${canonicalTs}:${nonceHeader}`).digest('hex').slice(0, 40);
    try {
      await adminDb
        .collection('system')
        .doc('migrationCallbackNonces')
        .collection('seen')
        .doc(nonceHash)
        .create({ expireAt: new Date(canonicalTs + MAX_SKEW_MS + 60_000) });
    } catch (err: any) {
      if (err?.code === 6 || /already exists/i.test(String(err?.message || ''))) {
        return NextResponse.json({ ok: false, error: 'Replayed worker callback' }, { status: 409 });
      }
      return NextResponse.json({ ok: false, error: 'Temporary callback replay store error' }, { status: 503 });
    }

    let body: any;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ ok: false, error: 'Invalid JSON' }, { status: 400 });
    }

    const { action, orgId, batchId, taskId, workerLeaseId } = body ?? {};
    if (![orgId, batchId, taskId, workerLeaseId].every(validDocumentId)) {
      return NextResponse.json({ ok: false, error: 'Invalid identifiers' }, { status: 400 });
    }

    const orgRef = adminDb.collection('organizations').doc(orgId);
    const batchRef = orgRef.collection('migrationBatches').doc(batchId);
    const taskRef = batchRef.collection('mailboxes').doc(taskId);
    const denied = () => NextResponse.json({ ok: false, error: 'Inactive lease' }, { status: 409 });
    const skip = () => NextResponse.json({ ok: true, skip: true });
    if (action === 'exhausted') {
      if (!Number.isFinite(Date.parse(body.enqueuedAt))) return denied();
      return await adminDb.runTransaction(async tx => {
        const [batch, task] = await tx.getAll(batchRef, taskRef);
        if (!batch.exists || !task.exists) return skip();
        const result = exhaustedDelivery(batch.data()!, task.data()!, body.enqueuedAt, Date.now());
        if (result === 'skip') return skip();
        if (result === 'busy') return denied();
        tx.update(taskRef, result.task);
        tx.update(batchRef, result.batch);
        return NextResponse.json({ ok: true });
      });
    }
    if (action === 'lease') {
      await prepareCryptoSecrets();
      const initial = await taskRef.get();
      if (!initial.exists || !validDocumentId(initial.get('targetUserId'))) return skip();
      const targetEmail = initial.get('targetEmail');
      const account = await findStalwartAccountByEmail(targetEmail);
      if (!account?.id) return denied();

      return await adminDb.runTransaction(async tx => {
        const [batch, task, org, user, secret] = await tx.getAll(batchRef, taskRef, orgRef,
          orgRef.collection('mailUsers').doc(initial.get('targetUserId')),
          orgRef.collection('secrets').doc(`migration_${batchId}`));
        if (!batch.exists || !task.exists || !secret.exists ||
            !['queued', 'running', 'delta_running'].includes(batch.get('status')) ||
            !['queued', 'syncing', 'delta_syncing'].includes(task.get('status'))) return skip();
        // Older workers omit the timestamp until the rolling upgrade completes.
        if (body.enqueuedAt && task.get('enqueuedAt') && task.get('enqueuedAt') !== body.enqueuedAt) return skip();
        // The Redis delivery becomes visible after 180 seconds without renewal.
        if (task.get('workerLeaseId') && Date.parse(task.get('workerHeartbeatAt')) > Date.now() - 120_000) {
          return denied();
        }

        const data = task.data()!;
        const orgStatus = String(org.get('status') || '').toLowerCase();
        if (org.get('mailServiceActive') !== true || orgStatus === 'suspended' || orgStatus === 'pending deletion' ||
            !user.exists || user.get('status') !== 'active' || user.get('primaryEmail') !== targetEmail ||
            data.targetEmail !== targetEmail || data.targetUserId !== user.id ||
            (user.get('stalwartAccountId') && user.get('stalwartAccountId') !== account.id)) return denied();

        const envelope = secret.data()!;
        const credentials = JSON.parse(decryptToken({ ciphertext: envelope.ciphertext,
          iv: envelope.iv, tag: envelope.tag, keyVersion: envelope.keyVersion }));
        const domains = new Set<string>([targetEmail.split('@')[1]]);
        if (['google_workspace', 'google_oauth'].includes(batch.get('sourceType')) &&
            !credentials.serviceAccountJson &&
            !(batch.get('sourceConfig.googleAuthMode') === 'single_oauth' && credentials.oauthRefreshToken)) {
          domains.add(data.sourceEmail.split('@')[1]);
        }
        for (const domain of domains) {
          const binding = await tx.get(adminDb.collection('mailDomainBindings').doc(domain));
          if (!binding.exists || binding.get('orgId') !== orgId) return denied();
        }
        if (credentials.perUserPasswords) {
          credentials.perUserPasswords = { [data.sourceEmail]: credentials.perUserPasswords[data.sourceEmail] };
        }
        if (batch.get('sourceType') === 'archive' && data.archiveStoragePath) {
          const bucketName =
            process.env.FIREBASE_STORAGE_BUCKET ||
            process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ||
            `${process.env.FIREBASE_PROJECT_ID || 'revlet'}.firebasestorage.app`;
          const [signedUrl] = await getStorage()
            .bucket(bucketName)
            .file(String(data.archiveStoragePath))
            .getSignedUrl({ action: 'read', expires: Date.now() + 15 * 60 * 1000 });
          credentials.archiveDownloadUrl = signedUrl;
          credentials.archiveExt = data.archiveExt || 'mbox';
        }

        const now = new Date().toISOString();
        tx.update(taskRef, {
          status: data.status === 'delta_syncing' ? 'delta_syncing' : 'syncing',
          leasedAccountId: account.id, workerLeaseId, workerHeartbeatAt: now, startedAt: data.startedAt || now,
        });
        if (batch.get('status') === 'queued') tx.update(batchRef, { status: 'running', updatedAt: now });
        return NextResponse.json({
          ok: true, skip: false,
          batch: { id: batchId, sourceType: batch.get('sourceType'), sourceConfig: batch.get('sourceConfig'), options: batch.get('options') },
          task: { ...data, id: taskId, targetAccountId: account.id },
          credentials,
        }, { headers: { 'Cache-Control': 'no-store' } });
      });
    }

    return await adminDb.runTransaction(async tx => {
      const [batch, task] = await tx.getAll(batchRef, taskRef);
      if (!batch.exists || !task.exists || task.get('workerLeaseId') !== workerLeaseId ||
          !['running', 'delta_running'].includes(batch.get('status')) ||
          !['syncing', 'delta_syncing'].includes(task.get('status'))) return denied();
      const nowIso = new Date().toISOString();
      if (action === 'heartbeat') {
        // A valid lease cannot outlive a suspended or reassigned destination.
        const uid = task.get('targetUserId');
        if (!validDocumentId(uid)) return denied();
        const [org, user] = await tx.getAll(orgRef, orgRef.collection('mailUsers').doc(uid));
        const account = task.get('leasedAccountId');
        const hbOrgStatus = String(org.get('status') || '').toLowerCase();
        if (org.get('mailServiceActive') !== true || hbOrgStatus === 'suspended' || hbOrgStatus === 'pending deletion' ||
            user.get('status') !== 'active' || user.get('primaryEmail') !== task.get('targetEmail') ||
            (account && user.get('stalwartAccountId') && user.get('stalwartAccountId') !== account) ||
            (body.targetAccountId && body.targetAccountId !== account)) return denied();
        tx.update(taskRef, { workerHeartbeatAt: nowIso });
        return NextResponse.json({ ok: true });
      }
      if (action === 'progress') {
        if (!['syncing', 'delta_syncing', 'synced', 'failed'].includes(body.status)) return denied();
        const previous = task.get('progress') || {};
        const progress = sanitizeProgress(body.progress, previous);
        if (!progress) return denied();
        const terminal = ['synced', 'failed'].includes(body.status);
        const status = terminal && progress.failedMessages > 0 ? 'failed' : body.status;
        const updates: Record<string, string | number> = { updatedAt: nowIso };
        for (const key of ['estimatedMessages', 'migratedMessages', 'skippedDuplicates', 'failedMessages', 'migratedBytes'] as const) {
          const value = progress[key];
          updates[`stats.${key}`] = Number(batch.get(`stats.${key}`) || 0) + value - Number(previous[key] || 0);
        }
        if (body.throughputMsgsPerMin !== undefined && body.throughputMsgsPerMin !== null) {
          const tput = Number(body.throughputMsgsPerMin);
          if (Number.isFinite(tput) && tput >= 0 && tput <= 1_000_000) {
            updates['stats.throughputMsgsPerMin'] = Math.round(tput);
          }
        }
        if (terminal) {
          const completed = Number(batch.get('stats.completedMailboxes')) + Number(status === 'synced');
          const failed = Number(batch.get('stats.failedMailboxes')) + Number(status === 'failed');
          updates['stats.completedMailboxes'] = completed;
          updates['stats.failedMailboxes'] = failed;
          if (completed + failed === batch.get('stats.totalMailboxes')) {
            updates.status = failed ? 'completed_with_errors' : 'synced_awaiting_cutover';
          }
        }
        const sanitizedWatermark = body.watermark ? sanitizeWatermark(body.watermark) : null;
        tx.update(taskRef, {
          status,
          progress,
          ...(sanitizedWatermark ? { watermark: sanitizedWatermark } : {}),
          lastError: typeof body.lastError === 'string' ? body.lastError.slice(0, 500) : null,
          workerHeartbeatAt: nowIso,
          lastSyncedAt: nowIso,
          ...(terminal ? { workerLeaseId: null, completedAt: nowIso } : {}),
        });
        tx.update(batchRef, updates);
        return NextResponse.json({ ok: true });
      }
      if (action === 'errors') {
        const errors: any[] = Array.isArray(body.errors) ? body.errors.slice(0, 100) : [];

        for (const e of errors) {
          const errRef = batchRef.collection('errors').doc();
          tx.set(errRef, {
            mailboxTaskId: taskId || '',
            sourceEmail: String(e.sourceEmail || ''),
            folder: String(e.folder || ''),
            sourceMessageId: String(e.sourceMessageId || ''),
            subject: null,
            receivedAt: e.receivedAt || null,
            errorCode: String(e.errorCode || 'UNKNOWN'),
            errorMessage: String(e.errorMessage || 'Message failed to migrate').slice(0, 500),
            retryable: Boolean(e.retryable),
            retriedAt: null,
            createdAt: nowIso,
          });
        }

        return NextResponse.json({ ok: true, recorded: errors.length });
      }

      return NextResponse.json({ ok: false, error: 'Unsupported action' }, { status: 400 });
    });
  } catch (err) {
    console.error('[worker-callback] unhandled error:', err);
    return NextResponse.json({ ok: false, error: 'Internal server error' }, { status: 500 });
  }
}
