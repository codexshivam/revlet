import { NextRequest, NextResponse } from 'next/server';
import { adminAuth, adminDb } from '@/firebase/admin';
import { verifyUserOrgAccess } from '@/app/actions/auth-helper';
import { callStalwartJmap } from '@/lib/mail-internal';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const authHeader = req.headers.get('authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return NextResponse.json({ ok: false, error: 'Missing bearer token' }, { status: 401 });
    }
    const idToken = authHeader.slice(7);

    const url = new URL(req.url);
    const orgId = url.searchParams.get('orgId');
    if (!orgId) {
      return NextResponse.json({ ok: false, error: 'Missing orgId parameter' }, { status: 400 });
    }

    let auth;
    try {
      auth = await verifyUserOrgAccess(idToken, orgId, undefined, ['Email: Admin', 'Email: Read']);
    } catch (e: any) {
      return NextResponse.json({ ok: false, error: e.message || 'Unauthorized' }, { status: 403 });
    }

    const orgId_ = orgId;
    const orgRef = adminDb.collection('organizations').doc(orgId_);
    const orgSnap = await orgRef.get();

    if (!orgSnap.exists) {
      return NextResponse.json({ ok: false, error: 'Organization not found' }, { status: 404 });
    }

    const orgData = orgSnap.data() || {};
    const domain = (orgData.domain || '').toLowerCase().trim();

    // Get SES metrics from org document
    const currentMonthKey = new Date().toISOString().slice(0, 7);
    const mailBounceCount = orgData.mailBounceCount ?? 0;
    const mailComplaintCount = orgData.mailComplaintCount ?? 0;
    const mailBounceRate = orgData.mailBounceRate ?? 0;
    const mailComplaintRate = orgData.mailComplaintRate ?? 0;
    const mailMonthlySent = orgData.mailMonthlySent ?? 0;
    const mailMonthlyBucket = orgData.mailMonthlyBucket ?? currentMonthKey;
    const mailOutboundPaused = orgData.mailOutboundPaused ?? false;

    // Calculate 7-day rolling metrics from mailMetrics subcollection (if available)
    // For now, use the monthly bucket data
    const sentBaseline = Math.max(20, mailMonthlyBucket === currentMonthKey ? mailMonthlySent : 0);
    const bounceRate7d = sentBaseline > 0 ? Number(((mailBounceCount / sentBaseline) * 100).toFixed(2)) : 0;
    const complaintRate7d = sentBaseline > 0 ? Number(((orgData.mailComplaintCount ?? 0) / sentBaseline) * 100).toFixed(2) : 0;

    // Get Stalwart queue depth via JMAP
    let stalwartQueue = { total: 0, deferred: 0, oldestAgeMs: 0 };
    try {
      if (orgData.cloudflareZoneId) {
        // Query Stalwart admin API via JMAP
        const responses = await callStalwartJmap([
          ['Query', { accountId: 'a', filter: { inMailbox: 'queue' }, sort: [{ property: 'receivedAt', isAscending: true }], limit: 1000 }, 'q'],
          ['Get', { accountId: 'a', '#ids': { resultOf: 'q', name: 'Queue', path: '/receivedAt' }, properties: ['receivedAt'] }, 'g'],
        ]);

        const query = responses.find(([m]) => m === 'Query')?.[1];
        const details = responses.find(([m]) => m === 'Get')?.[1];

        const totalQueued = Array.isArray(query?.ids) ? query.ids.length : 0;
        const deferredCount = Array.isArray(details?.list) ? details.list.filter((m: any) => m?.receivedAt && Date.now() - new Date(m.receivedAt).getTime() > 3600000).length : 0;
        const oldestMessage = Array.isArray(details?.list) && details.list.length > 0
          ? details.list.reduce((oldest: Date | null, m: any) => {
              if (!m?.receivedAt) return oldest;
              const d = new Date(m.receivedAt);
              return oldest === null || d < oldest ? d : oldest;
            }, null as Date | null)
          : null;

        stalwartQueue = {
          total: totalQueued,
          deferred: deferredCount,
          oldestAgeMs: oldestMessage ? Date.now() - oldestMessage.getTime() : 0,
        };
      }
    } catch (e) {
      console.warn('[Queue Health] Stalwart query failed:', e);
    }

    // Determine health status
    let healthStatus: 'healthy' | 'warning' | 'critical' = 'healthy';
    const warnings: string[] = [];
    const critical: string[] = [];

    if (mailOutboundPaused) {
      critical.push('Outbound mail is paused');
    }
    if (mailBounceRate > 5) {
      critical.push(`Bounce rate ${mailBounceRate}% exceeds 5%`);
    } else if (mailBounceRate > 2) {
      warnings.push(`Bounce rate ${mailBounceRate}% exceeds 2%`);
    }
    if (orgData.mailComplaintRate > 0.1) {
      critical.push(`Complaint rate ${orgData.mailComplaintRate}% exceeds 0.1%`);
    } else if (orgData.mailComplaintRate > 0.08) {
      warnings.push(`Complaint rate ${orgData.mailComplaintRate}% exceeds 0.08%`);
    }
    if (orgData.mailOutboundPaused) {
      critical.push('Outbound mail is paused');
    }
    if (stalwartQueue.deferred > 100) {
      warnings.push(`Stalwart has ${stalwartQueue.deferred} deferred messages`);
    } else if (stalwartQueue.deferred > 500) {
      critical.push(`Stalwart has ${stalwartQueue.deferred} deferred messages`);
    }

    if (critical.length > 0) healthStatus = 'critical';
    else if (warnings.length > 0) healthStatus = 'warning';

    return NextResponse.json({
      ok: true,
      data: {
        healthStatus,
        domain: orgData.domain,
        bounceRate: mailBounceRate,
        complaintRate: orgData.mailComplaintRate,
        bounceRate7d,
        complaintRate7d: Number(complaintRate7d),
        mailOutboundPaused,
        monthlySent: mailMonthlySent,
        monthlyBounceCount: orgData.mailBounceCount ?? 0,
        monthlyComplaintCount: orgData.mailComplaintCount ?? 0,
        stalwartQueue: {
          total: stalwartQueue.total,
          deferred: stalwartQueue.deferred,
          oldestAgeMs: stalwartQueue.oldestAgeMs,
        },
        warnings,
        critical,
        lastUpdated: new Date().toISOString(),
      },
    });

  } catch (error: any) {
    console.error('[Queue Health] Error:', error);
    return NextResponse.json({ ok: false, error: error.message || 'Internal error' }, { status: 500 });
  }
}