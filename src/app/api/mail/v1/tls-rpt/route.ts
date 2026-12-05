import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/firebase/admin';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const TLS_RPT_SECRET = (process.env.STALWART_MTA_HOOK_SECRET || '').trim();

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export async function POST(req: NextRequest) {
  try {
    const providedSecret = req.headers.get('x-tls-rpt-secret') || req.headers.get('x-stalwart-mta-hook-secret');
    if (!TLS_RPT_SECRET || providedSecret !== TLS_RPT_SECRET) {
      return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }

    const contentType = req.headers.get('content-type') || '';
    if (!contentType.includes('application/json') && !contentType.includes('application/tlsrpt+json')) {
      return NextResponse.json({ ok: false, error: 'Unsupported content type' }, { status: 415 });
    }

    const payload = await req.json().catch(() => null);
    const metadata = payload?.report_metadata;
    const sender = payload?.['organization-name'] ?? metadata?.organization;
    const start = payload?.['date-range']?.['start-datetime'] ?? metadata?.date_range?.begin;
    const reportId = payload?.['report-id'] ?? metadata?.report_id;
    const reportStart = new Date(typeof start === 'number' ? start * 1000 : Date.parse(start));
    const timestamp = reportStart.getTime();
    const receivedAt = new Date();
    if (typeof sender !== 'string' || !sender.trim() || !Array.isArray(payload?.policies) ||
        !payload.policies.length || (reportId !== undefined && typeof reportId !== 'string') ||
        (!metadata && (!Number.isFinite(timestamp) || !reportId))) {
      return NextResponse.json({ ok: false, error: 'Invalid TLS-RPT format' }, { status: 400 });
    }

    const date = Number.isFinite(timestamp) ? reportStart.toISOString().slice(0, 10) : receivedAt.toISOString().slice(0, 10);
    const grouped = new Map<string, { passed: number; failed: number; policies: unknown[] }>();
    for (const entry of payload.policies) {
      const rawDomain = entry?.policy?.['policy-domain'] ?? entry?.policy?.domain;
      const domain = typeof rawDomain === 'string' ? rawDomain.trim().toLowerCase().replace(/\.$/, '') : '';
      const passed = count(entry?.summary?.['total-successful-session-count'] ?? entry?.summary?.total_successful_sessions);
      const failed = count(entry?.summary?.['total-failure-session-count'] ?? entry?.summary?.total_failure_sessions);
      if (!domain || domain.includes('/') || passed === null || failed === null) {
        return NextResponse.json({ ok: false, error: 'Invalid TLS-RPT policy summary' }, { status: 400 });
      }
      const totals = grouped.get(domain) ?? { passed: 0, failed: 0, policies: [] };
      grouped.set(domain, { passed: totals.passed + passed, failed: totals.failed + failed, policies: [...totals.policies, entry] });
    }

    const identity = reportId || JSON.stringify(payload);
    for (const [domain, totals] of grouped) {
      const orgs = await adminDb.collection('organizations')
        .where('domain', '==', domain).where('mailServiceActive', '==', true).limit(1).get();
      if (orgs.empty) continue;
      const org = orgs.docs[0].ref;
      const key = createHash('sha256').update(JSON.stringify([sender, domain, identity])).digest('hex');
      const report = org.collection('tlsRptReports').doc(key);
      const daily = org.collection('tlsRptDailyStats').doc(date);
      await adminDb.runTransaction(async tx => {
        if ((await tx.get(report)).exists) return;
        tx.create(report, {
          orgId: org.id, domain, date, reportId: reportId ?? null, sender, policies: totals.policies,
          total_successful_sessions: totals.passed,
          total_failure_sessions: totals.failed,
          receivedAt: receivedAt.toISOString(),
          timestamp: Timestamp.fromDate(receivedAt),
        });
        tx.set(daily, {
          domain, date,
          total_successful_sessions: FieldValue.increment(totals.passed),
          total_failure_sessions: FieldValue.increment(totals.failed),
          updatedAt: Timestamp.fromDate(receivedAt),
        }, { merge: true });
      });
    }

    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('[TLS-RPT] Error:', error);
    return NextResponse.json({ ok: false, error: 'Internal server error' }, { status: 500 });
  }
}
