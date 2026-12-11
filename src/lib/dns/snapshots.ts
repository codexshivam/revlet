import { actionFailure } from '@/lib/security/api-error';
import { assertStepUpMfa, verifyUserOrgAccess } from '@/app/actions/auth-helper';
import { cfFetch } from './cloudflare-client';
import { adminDb } from '@/firebase/admin';
import { enforceRateLimit } from '@/lib/security/rate-limit';
import { FieldValue } from 'firebase-admin/firestore';
import { fetchAllZoneRecords, logDnsAuditEvent } from './shared';
import { PROXIABLE_RECORD_TYPES } from './records';

export function sanitizeDNSRecordsForFirestore(records: any[]) {
  if (!Array.isArray(records)) return [];
  return records.map((r: any) => {
    const item: any = {
      id: String(r.id || ''),
      type: String(r.type || 'A'),
      name: String(r.name || ''),
      content: String(r.content || ''),
      ttl: r.ttl === 1 ? 'Auto' : String(r.ttl ?? 'Auto'),
      proxied: Boolean(r.proxied),
    };
    if (typeof r.priority === 'number' && !isNaN(r.priority)) {
      item.priority = r.priority;
    }
    if (r.data && typeof r.data === 'object' && !Array.isArray(r.data)) {
      // Preserve provider-specific structured fields (SRV, CAA, HTTPS, SVCB, TLSA, NAPTR, LOC, URI)
      const cleanData: Record<string, any> = {};
      for (const [k, v] of Object.entries(r.data)) {
        if (v !== undefined) cleanData[k] = v;
      }
      if (Object.keys(cleanData).length > 0) {
        item.data = cleanData;
      }
    }
    if (typeof r.comment === 'string' && r.comment.trim()) {
      item.comment = r.comment.trim();
    }
    return item;
  });
}

export async function createZoneSnapshot(idToken: string, orgId: string, zoneId: string, reason: string = 'Manual snapshot') {
  if (!zoneId) return { success: false, error: 'No Zone ID provided' };
  try {
    const verified = await verifyUserOrgAccess(idToken, orgId, zoneId, ['DNS: Edit', 'DNS: Admin']);
    const { records: rawRecords, isComplete } = await fetchAllZoneRecords(zoneId, verified.cfToken);

    const records = sanitizeDNSRecordsForFirestore(rawRecords);
    const createdAt = new Date().toISOString();
    const snapshotDoc = await adminDb.collection('organizations').doc(orgId).collection('dns_snapshots').add({
      createdAt,
      reason,
      zoneId,
      domain: verified.orgData?.cloudflareZoneName || verified.orgData?.domain || '',
      schemaVersion: 2,
      isComplete,
      recordCount: records.length,
      records,
      createdById: verified.uid
    });

    await logDnsAuditEvent({
      orgId,
      actorUid: verified.uid,
      actorEmail: verified.email,
      action: 'DNS_SNAPSHOT_CREATED',
      zoneId,
      target: snapshotDoc.id,
      metadata: { reason, recordCount: records.length, isComplete },
    });

    return { success: true, data: { id: snapshotDoc.id, recordCount: records.length, isComplete, createdAt } };
  } catch (error: any) {
    return actionFailure(error, 'Failed to create snapshot.', 'dns-service');
  }
}

export async function listZoneSnapshots(idToken: string, orgId: string) {
  try {
    const verified = await verifyUserOrgAccess(idToken, orgId, undefined, ['DNS: Read', 'DNS: Edit', 'DNS: Admin']);
    const activeZoneId = verified.orgData?.cloudflareZoneId || null;
    const snap = await adminDb.collection('organizations').doc(orgId).collection('dns_snapshots')
      .orderBy('createdAt', 'desc')
      .limit(25)
      .get();

    const snapshots = snap.docs
      .map(d => {
        const data = d.data();
        return {
          id: d.id,
          createdAt: data.createdAt,
          reason: data.reason || 'Snapshot',
          zoneId: data.zoneId || null,
          isComplete: data.isComplete !== false,
          recordCount: data.recordCount || (data.records ? data.records.length : 0)
        };
      })
      .filter((s) => !activeZoneId || !s.zoneId || s.zoneId === activeZoneId)
      .slice(0, 10);

    return { success: true, data: snapshots };
  } catch (error: any) {
    return actionFailure(error, 'Failed to list snapshots.', 'dns-service');
  }
}

function canonicalizeRecordData(data: any): string {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return '';
  const sortedKeys = Object.keys(data).sort();
  const normalized: Record<string, unknown> = {};
  for (const k of sortedKeys) {
    if (data[k] !== undefined) normalized[k] = data[k];
  }
  return JSON.stringify(normalized);
}

export function recordSignature(r: any): string {
  const ttlRaw = r.ttl === 'Auto' || r.ttl === 1 || r.ttl === '1' ? 1 : parseInt(String(r.ttl ?? 1), 10);
  const ttlNorm = Number.isNaN(ttlRaw) || ttlRaw < 1 ? 1 : ttlRaw;
  let prioNorm = '';
  if (r.type === 'MX' || r.type === 'SRV') {
    const parsedPrio = parseInt(String(r.priority ?? 10), 10);
    prioNorm = String(Number.isNaN(parsedPrio) ? 10 : parsedPrio);
  }
  return JSON.stringify([
    String(r.type || '').toUpperCase(),
    String(r.name || '').toLowerCase(),
    String(r.content || ''),
    String(ttlNorm),
    r.proxied ? '1' : '0',
    prioNorm,
    canonicalizeRecordData(r.data),
  ]);
}

export async function rollbackZoneSnapshot(
  idToken: string,
  orgId: string,
  zoneId: string,
  snapshotId: string,
  stepUpToken?: string
) {
  if (!zoneId || !snapshotId) return { success: false, error: 'Missing parameters' };
  try {
    const verified = await verifyUserOrgAccess(idToken, orgId, zoneId, ['DNS: Admin']);

    // Rate limit: 5 rollback operations per minute per UID
    const rbRl = await enforceRateLimit({ key: `dns-rollback:${verified.uid}`, limit: 5, windowSec: 60, bucket: 'dns-rollback' });
    if (!rbRl.allowed) {
      return { success: false, error: `Rate limited. Retry after ${rbRl.retryAfterSec} seconds.` };
    }

    assertStepUpMfa(verified.uid, stepUpToken);

    // 1. Fetch & validate snapshot (completeness + zone ownership)
    const snapDoc = await adminDb.collection('organizations').doc(orgId).collection('dns_snapshots').doc(snapshotId).get();
    if (!snapDoc.exists) {
      return { success: false, error: 'Snapshot not found' };
    }
    const snapData = snapDoc.data();
    if (snapData?.isComplete === false) {
      return {
        success: false,
        error: 'This snapshot is incomplete (exceeded the 1,000-record capture cap) and cannot be used for a destructive restore.',
      };
    }
    if (!snapData?.zoneId || snapData.zoneId !== zoneId) {
      return {
        success: false,
        error: 'This snapshot is missing a matching zone ID or belongs to a different Cloudflare zone and cannot be restored here.',
      };
    }
    const targetRecords: any[] = snapData?.records || [];

    // Acquire per-org rollback lease to prevent concurrent rollbacks from colliding
    const orgRef = adminDb.collection('organizations').doc(orgId);
    const leaseMs = Date.now();
    await adminDb.runTransaction(async (tx) => {
      const orgSnap = await tx.get(orgRef);
      const activeLockUntil = Number(orgSnap.data()?.dnsRollbackLockUntil || 0);
      if (activeLockUntil > leaseMs) {
        throw new Error('Another DNS rollback is currently in progress for this organization. Please wait and try again.');
      }
      tx.update(orgRef, { dnsRollbackLockUntil: leaseMs + 60_000 });
    });

    try {
      // 2. Fetch complete live records directly from Cloudflare
      const { records: currentRecords, isComplete: liveIsComplete } = await fetchAllZoneRecords(zoneId, verified.cfToken);
      if (!liveIsComplete) {
        return {
          success: false,
          error: 'Live zone exceeds the 1,000-record safety cap for automated rollback. Perform targeted updates instead.',
        };
      }

      // 3. Pre-rollback safety backup of current state (with zoneId + completeness)
      const cleanCurrentRecords = sanitizeDNSRecordsForFirestore(currentRecords);
      await orgRef.collection('dns_snapshots').add({
        createdAt: new Date().toISOString(),
        reason: `Pre-rollback backup before restoring snapshot (${snapData?.reason || snapshotId.slice(0, 6)})`,
        zoneId,
        domain: verified.orgData?.cloudflareZoneName || verified.orgData?.domain || '',
        schemaVersion: 2,
        isComplete: true,
        recordCount: cleanCurrentRecords.length,
        records: cleanCurrentRecords,
        createdById: verified.uid
      });

      // 4. Compute exact full-field diff (type, name, content, TTL, proxied, priority, data)
      const targetSigCounts = new Map<string, number>();
      for (const t of targetRecords) {
        const sig = recordSignature(t);
        targetSigCounts.set(sig, (targetSigCounts.get(sig) || 0) + 1);
      }

      const deletes: Array<{ id: string }> = [];
      const matchedSigCounts = new Map<string, number>();
      for (const cur of currentRecords) {
        const sig = recordSignature(cur);
        const needed = targetSigCounts.get(sig) || 0;
        const alreadyMatched = matchedSigCounts.get(sig) || 0;
        if (alreadyMatched < needed) {
          matchedSigCounts.set(sig, alreadyMatched + 1);
        } else if (cur.id) {
          deletes.push({ id: cur.id });
        }
      }

      const posts: any[] = [];
      const createdSigCounts = new Map<string, number>(matchedSigCounts);
      for (const target of targetRecords) {
        const sig = recordSignature(target);
        const have = createdSigCounts.get(sig) || 0;
        const needed = targetSigCounts.get(sig) || 0;
        if (have < needed) {
          createdSigCounts.set(sig, have + 1);
          const ttlParsed = target.ttl === 'Auto' || target.ttl === 1 || target.ttl === '1'
            ? 1
            : parseInt(String(target.ttl), 10);
          const payload: any = {
            type: target.type,
            name: target.name,
            ttl: Number.isNaN(ttlParsed) || ttlParsed < 1 ? 1 : ttlParsed,
            proxied: PROXIABLE_RECORD_TYPES.has(String(target.type || '').toUpperCase())
              ? Boolean(target.proxied)
              : false,
          };
          if (target.data && typeof target.data === 'object' && !Array.isArray(target.data)) {
            payload.data = target.data;
          } else {
            payload.content = target.content;
          }
          if (target.type === 'MX' || target.type === 'SRV') {
            const p = parseInt(String(target.priority ?? 10), 10);
            payload.priority = Number.isNaN(p) ? 10 : p;
          }
          if (typeof target.comment === 'string' && target.comment.trim()) {
            payload.comment = target.comment.trim();
          }
          posts.push(payload);
        }
      }

      // Chunk batch operations (<= 200 ops/request) so large rollbacks stay within Cloudflare batch limits
      const BATCH_LIMIT = 200;
      for (let i = 0; i < deletes.length; i += BATCH_LIMIT) {
        await cfFetch(
          `/zones/${zoneId}/dns_records/batch`,
          {
            method: 'POST',
            body: JSON.stringify({ deletes: deletes.slice(i, i + BATCH_LIMIT) }),
          },
          verified.cfToken
        );
      }
      for (let i = 0; i < posts.length; i += BATCH_LIMIT) {
        await cfFetch(
          `/zones/${zoneId}/dns_records/batch`,
          {
            method: 'POST',
            body: JSON.stringify({ posts: posts.slice(i, i + BATCH_LIMIT) }),
          },
          verified.cfToken
        );
      }

      await logDnsAuditEvent({
        orgId,
        actorUid: verified.uid,
        actorEmail: verified.email,
        action: 'DNS_SNAPSHOT_ROLLED_BACK',
        zoneId,
        target: snapshotId,
        metadata: { restoredCount: posts.length, deletedCount: deletes.length },
      });

      return {
        success: true,
        data: {
          restoredCount: posts.length,
          deletedCount: deletes.length,
          snapshotReason: snapData?.reason,
          snapshotDate: snapData?.createdAt
        }
      };
    } finally {
      await orgRef.update({ dnsRollbackLockUntil: FieldValue.delete() }).catch(() => {});
    }
  } catch (error: any) {
    return actionFailure(error, 'Rollback failed.', 'dns-service');
  }
}
