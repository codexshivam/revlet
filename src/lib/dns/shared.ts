import { log } from '@/lib/observability/logger';
import { cfFetch } from './cloudflare-client';
import { adminDb } from '@/firebase/admin';
import { getRetentionDays, isRetentionEnabled } from '@/lib/compliance';
import { resolveOrgPlanTier } from '@/lib/revenuecat-plans';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';

export interface OrgDkimConfig {
  mode: 'byodkim' | 'easydkim';
  selector: string;
  publicKey: string;
  tokens: string[];
}

export async function logDnsAuditEvent(params: {
  orgId: string;
  actorUid: string;
  actorEmail?: string | null;
  action: string;
  zoneId?: string | null;
  target: string;
  metadata?: Record<string, unknown>;
}) {
  try {
    const orgRef = adminDb.collection('organizations').doc(params.orgId);
    const orgSnap = await orgRef.get();
    if (!orgSnap.exists || resolveOrgPlanTier(orgSnap.data()) !== 'pro') {
      return;
    }
    const logData: Record<string, unknown> = {
      actorUid: params.actorUid,
      actorEmail: params.actorEmail || null,
      action: params.action,
      zoneId: params.zoneId || null,
      target: params.target,
      metadata: params.metadata || {},
      createdAt: new Date().toISOString(),
      timestamp: FieldValue.serverTimestamp(),
    };
    if (isRetentionEnabled('mailAuditLogs')) {
      const days = getRetentionDays('mailAuditLogs');
      logData.expireAt = Timestamp.fromMillis(Date.now() + days * 86_400_000);
    }
    await orgRef.collection('dnsAuditLogs').add(logData);
  } catch (err) {
    log('warn', '[DNS Audit] Failed to write audit log:', { action: 'shared', error: err });
  }
}

export async function fetchAllZoneRecords(
  zoneId: string,
  cfToken?: string
): Promise<{ records: any[]; isComplete: boolean }> {
  const allRecords: any[] = [];
  let page = 1;
  let totalPages = 1;
  const MAX_PAGES = 10;
  while (page <= totalPages && page <= MAX_PAGES) {
    const data = await cfFetch(`/zones/${zoneId}/dns_records?per_page=100&page=${page}`, {}, cfToken);
    if (Array.isArray(data.result)) {
      allRecords.push(...data.result);
    }
    totalPages = data.result_info?.total_pages || 1;
    page++;
  }
  return { records: allRecords, isComplete: page > totalPages };
}
